import { execFile, spawn } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentDefinition } from '@sandy/shared-types';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CodexExecRunner, type RunAgentInput } from './codex-exec-runner.js';
import { readPackageJson } from './dependency-install.js';

const exec = promisify(execFile);
const directories: string[] = [];

async function isProcessRunning(pid: number | undefined): Promise<boolean> {
  if (pid === undefined) throw new Error('The child process did not start');
  try {
    const { stdout } = await exec('ps', ['-p', String(pid), '-o', 'stat=']);
    const state = stdout.trim();
    // Linux can retain a terminated orphan as a zombie until its parent reaps it.
    return state !== '' && !state.startsWith('Z');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return false;
    throw error;
  }
}
const findings =
  '<findings>{"findings":[],"crossRepoSearch":{"status":"skipped","trigger":"none","rationale":"Local change"}}</findings>';
const agent: AgentDefinition = {
  key: 'logic',
  name: 'Logic',
  description: 'Find bugs',
  category: 'logic',
  vendor: 'codex',
  model: 'gpt-6.3-astra',
  effort: 'xhigh',
  tools: [],
  maxIterations: 30,
  completionSignal: '</findings>',
  defaultEnabled: true,
  systemPrompt: 'Find concrete bugs.',
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture(program: string, temporaryDirectory = tmpdir()) {
  const root = await mkdtemp(join(temporaryDirectory, 'sandy-codex-runner-'));
  directories.push(root);
  const worktreePath = join(root, 'repo');
  const codexHome = join(root, 'ci-codex');
  await mkdir(worktreePath);
  await mkdir(codexHome);
  await exec('git', ['init', '-b', 'main'], { cwd: worktreePath });
  await exec('git', ['config', 'user.name', 'Test'], { cwd: worktreePath });
  await exec('git', ['config', 'user.email', 'test@example.com'], { cwd: worktreePath });
  await writeFile(join(worktreePath, 'review.ts'), 'export const before = true;\n');
  await exec('git', ['add', '.'], { cwd: worktreePath });
  await exec('git', ['commit', '-m', 'base'], { cwd: worktreePath });
  await exec('git', ['remote', 'add', 'origin', worktreePath], { cwd: worktreePath });
  await exec('git', ['checkout', '-b', 'feature'], { cwd: worktreePath });
  await writeFile(join(worktreePath, 'review.ts'), 'export const after = false;\n');
  await exec('git', ['commit', '-am', 'change'], { cwd: worktreePath });
  await exec('git', ['fetch', 'origin'], { cwd: worktreePath });
  const headSha = (await exec('git', ['rev-parse', 'HEAD'], { cwd: worktreePath })).stdout.trim();
  const executable = join(root, 'codex');
  await writeFile(executable, `#!/usr/bin/env node\n${program}`);
  await chmod(executable, 0o755);
  const input: RunAgentInput = {
    agent,
    worktreePath,
    pullRequest: {
      owner: 'acme',
      repo: 'widget',
      number: 42,
      headSha,
      baseRef: 'main',
      title: 'Fix behavior',
      url: 'https://github.com/acme/widget/pull/42',
    },
  };
  return { root, input, codexHome, executable };
}

describe('CodexExecRunner through ReviewAgentRunner.runAgent', () => {
  it('logs invocation timing without exposing prompts or reviewed command output', async () => {
    const f = await fixture(`
      for await (const chunk of process.stdin) {}
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'PRIVATE_REVIEW_COMMAND',aggregated_output:'PRIVATE_REVIEW_OUTPUT'}})+'\\n');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
    const messages: string[] = [];
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      logger: { info: (message) => messages.push(message) },
    });
    await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
    expect(messages).toEqual([
      'Sandy agent "logic" invocation started (standard mode).',
      expect.stringMatching(
        /^Sandy agent "logic" invocation completed after \d+ms \(1 completed tools\)\.$/,
      ),
    ]);
    expect(messages.join('\n')).not.toContain('PRIVATE_REVIEW');
    expect(messages.join('\n')).not.toContain(findings);
    expect(messages.join('\n')).not.toContain('export const');
  });

  it('reports elapsed time and completed tools from split JSONL without exposing their contents', async () => {
    const f = await fixture(`
      for await (const chunk of process.stdin) {}
      const command = JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'PRIVATE_REVIEW_COMMAND',aggregated_output:'PRIVATE_REVIEW_OUTPUT'}});
      process.stdout.write(command.slice(0, 30));
      await new Promise(resolve => setTimeout(resolve, 40));
      process.stdout.write(command.slice(30)+'\\n');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',result:'PRIVATE_TOOL_RESULT'}})+'\\n');
      await new Promise(resolve => setTimeout(resolve, 100));
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
    const messages: string[] = [];
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      logger: { info: (message) => messages.push(message) },
    });
    const setInterval = globalThis.setInterval;
    const intervals: ReturnType<typeof setInterval>[] = [];
    const timers = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((callback, delay, ...args) => {
        expect(delay).toBe(30_000);
        const timer = setInterval(callback, 20, ...args);
        intervals.push(timer);
        return timer;
      });
    const clear = vi.spyOn(globalThis, 'clearInterval');
    try {
      await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
      expect(messages).toContainEqual(
        expect.stringMatching(
          /^Sandy agent "logic" invocation running after \d+ms \(2 completed tools\)\.$/,
        ),
      );
      expect(messages.at(-1)).toMatch(/completed after \d+ms \(2 completed tools\)\.$/);
      expect(messages.join('\n')).not.toContain('PRIVATE_');
      expect(messages.join('\n')).not.toContain(findings);
      expect(clear).toHaveBeenCalledWith(intervals[0]);
    } finally {
      timers.mockRestore();
      clear.mockRestore();
    }
  });

  it('uses scoped Linux reads while preserving linked Git metadata, sibling access, and credential denials', async () => {
    const f = await fixture(`
      for await (const chunk of process.stdin) {}
      const args = process.argv.slice(2);
      const profile = args.find(value => value.startsWith('permissions.sandy='));
      if (profile?.includes('extends=":workspace"') || profile?.includes('":root"="read"')) throw new Error('Host root ownership leaks into the native cache ancestry');
      for (const grant of ['":minimal"="read"', '":workspace_roots"="write"', '"/opt"="read"']) {
        if (!profile?.includes(grant)) throw new Error('Missing Linux runtime grant: ' + grant);
      }
      const fs = await import('node:fs');
      const resolver = fs.realpathSync('/etc/resolv.conf');
      if (!profile.includes(JSON.stringify(resolver) + '="read"')) throw new Error('Canonical DNS resolver target is unreadable');
      if (profile.includes('"/run"="read"')) throw new Error('DNS resolver grant exposes all runtime state');
      const childProcess = await import('node:child_process');
      const common = fs.realpathSync(childProcess.execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {encoding:'utf8'}).trim());
      if (!profile.includes(JSON.stringify(common) + '="read"')) throw new Error('Linked worktree cannot read its shared Git history');
      const siblingPath = (await import('node:path')).join((await import('node:path')).dirname(process.cwd()), 'sibling');
      const siblingCommon = fs.realpathSync(childProcess.execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {cwd:siblingPath,encoding:'utf8'}).trim());
      if (!profile.includes(JSON.stringify(siblingCommon) + '="read"')) throw new Error('Sibling cannot read its own shared Git history');
      if (!profile.includes('sibling"="read"') || !profile.includes('app.pem"="deny"') || !profile.includes('ci-codex"="deny"')) throw new Error('Sibling or credential isolation was lost');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
    const sourcePath = f.input.worktreePath;
    const linkedPath = join(f.root, 'linked');
    const siblingPath = join(f.root, 'sibling');
    const siblingSourcePath = join(f.root, 'sibling-source');
    await exec('git', ['worktree', 'add', '--detach', linkedPath, f.input.pullRequest.headSha], {
      cwd: sourcePath,
    });
    await exec('git', ['clone', '--no-hardlinks', sourcePath, siblingSourcePath]);
    await exec('git', ['worktree', 'add', '--detach', siblingPath, 'origin/main'], {
      cwd: siblingSourcePath,
    });
    f.input.worktreePath = linkedPath;
    f.input.siblingWorktrees = [{ repo: 'acme/sibling', sha: 'main', hostPath: siblingPath }];
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const runner = new CodexExecRunner({
        codexHome: f.codexHome,
        executable: f.executable,
        protectedPaths: [join(f.root, 'app.pem')],
      });
      await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each([
    {
      testStatus: 'passed' as const,
      expected: 'Sandy ran the project test suite once and it passed. Do NOT rerun the full suite.',
    },
    {
      testStatus: 'failed' as const,
      expected:
        'Sandy attempted the project test suite once and it failed. Do NOT rerun the full suite.',
    },
    {
      testStatus: 'skipped' as const,
      expected:
        'Sandy did not run the project test suite because no project test script is defined.',
    },
  ])(
    'describes the structured $testStatus test outcome accurately in the review prompt',
    async ({ testStatus, expected }) => {
      const f = await fixture(`
      let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
      if (!prompt.includes(${JSON.stringify(expected)})) throw new Error('Incorrect test-suite status in review context');
      if (prompt.includes('Sandy already ran the test suite once.')) throw new Error('Test result text was used as proof of execution');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
      f.input.dependencyInstall = {
        status: 'installed',
        packageManager: 'npm',
        command: 'npm ci',
        durationMs: 1000,
        testStatus,
        ...(testStatus === 'skipped'
          ? { testResult: 'No test script is defined in package.json; test suite skipped.' }
          : {}),
      };
      const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
      await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
    },
  );

  it.each(['xhigh', 'max'] as const)(
    'reviews the actual PR diff at %s effort and records final-message usage without double-counting cached input',
    async (effort) => {
      const f = await fixture(`
      let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
      const args = process.argv.slice(2);
      if (!args.includes('--json') || args[args.indexOf('--model') + 1] !== 'gpt-6.3-astra' || !args.includes(${JSON.stringify(`model_reasoning_effort="${effort}"`)})) throw new Error('Wrong model options');
      const shellPolicy = args.find(value => value.startsWith('shell_environment_policy.set='));
      const path = await import('node:path');
      const turboCache = process.env.TURBO_CACHE_DIR;
      const cacheRoot = turboCache === undefined ? undefined : (await import('node:fs')).realpathSync(path.dirname(path.dirname(turboCache)));
      if (turboCache === undefined || !path.isAbsolute(turboCache) || cacheRoot !== process.cwd() || turboCache !== path.join(path.dirname(path.dirname(turboCache)), '.turbo', 'cache') || !shellPolicy?.includes('TURBO_CACHE_DIR=' + JSON.stringify(turboCache))) throw new Error('Turbo cache must stay inside this reviewed worktree');
      for (const name of ['pnpm_config_verify_deps_before_run', 'pnpm_config_manage_package_manager_versions']) {
        if (!shellPolicy?.includes(name + '="false"') || process.env[name] !== 'false') throw new Error('Native pnpm command could reinstall or switch package-manager versions');
      }
      if (!prompt.includes('-export const before = true;') || !prompt.includes('+export const after = false;')) throw new Error('Missing PR diff');
      if (args.at(-1) !== '-') throw new Error('Prompt must be stdin');
      process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'thread-one'}) + '\\n');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Checking the diff'}}) + '\\n');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'command_execution',aggregated_output:'</findings>'}}) + '\\n');
      const line = JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}}) + '\\n';
      process.stdout.write(line.slice(0,23)); process.stdout.write(line.slice(23));
      process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:1000,cached_input_tokens:800,output_tokens:70,reasoning_output_tokens:20}}));
    `);
      f.input.agent = { ...agent, effort };

      const runner = new CodexExecRunner({
        codexHome: f.codexHome,
        executable: f.executable,
        env: { TURBO_CACHE_DIR: join(f.root, 'outside-cache') },
      });
      await expect(runner.runAgent(f.input)).resolves.toEqual({
        stdout: findings,
        usage: {
          inputTokens: 200,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 800,
          outputTokens: 70,
        },
      });
    },
  );

  it.each([
    { effort: 'xhigh', fastMode: true },
    { effort: 'max', fastMode: false },
    { effort: 'xhigh', fastMode: undefined },
  ] as const)(
    'preserves $effort effort and fastMode: $fastMode through resume and adds both turns of usage',
    async ({ effort, fastMode }) => {
      const f = await fixture(`
      let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
      const args = process.argv.slice(2);
      const resumed = args.includes('resume');
      if (args[args.indexOf('--model') + 1] !== 'gpt-6.3-astra' || !args.includes(${JSON.stringify(`model_reasoning_effort="${effort}"`)})) throw new Error('Wrong model options on exec or resume');
      if (!args.includes(${JSON.stringify(`service_tier="${fastMode ? 'fast' : 'default'}"`)}) || args.includes('features.fast_mode=true') !== ${fastMode === true}) throw new Error('Wrong Fast mode on exec or resume');
      if (resumed && (!args.includes('review-thread') || args.includes('--last') || prompt.includes('PR diff:'))) throw new Error('Wrong resume context');
      process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'review-thread'}) + '\\n');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:resumed ? ${JSON.stringify(findings)} : 'I inspected the change.'}}) + '\\n');
      process.stdout.write(JSON.stringify({type:'turn.completed',usage:resumed ? {input_tokens:600,cached_input_tokens:500,output_tokens:10} : {input_tokens:1000,cached_input_tokens:800,output_tokens:70}}) + '\\n');
    `);
      f.input.agent = { ...agent, effort, ...(fastMode !== undefined ? { fastMode } : {}) };
      const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
      await expect(runner.runAgent(f.input)).resolves.toEqual({
        stdout: findings,
        usage: {
          inputTokens: 300,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 1300,
          outputTokens: 80,
        },
      });
    },
  );

  it('serializes agents across runner instances sharing a rotating Codex login', async () => {
    const f = await fixture(`
      const fs = await import('node:fs/promises');
      const lock = process.env.CODEX_HOME + '/in-use';
      await fs.writeFile(lock, 'active', {flag:'wx'});
      for await (const chunk of process.stdin) {}
      await new Promise(resolve => setTimeout(resolve, 100));
      await fs.unlink(lock);
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}}) + '\\n');
    `);
    const first = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
    const second = new CodexExecRunner({
      codexHome: join(f.codexHome, '..', 'ci-codex'),
      executable: f.executable,
    });
    await expect(Promise.all([first.runAgent(f.input), second.runAgent(f.input)])).resolves.toEqual(
      [{ stdout: findings }, { stdout: findings }],
    );
  });

  it('kills the agent process tree on cancellation, including a detached child ignoring SIGTERM', async () => {
    const f = await fixture(`
      const {spawn} = await import('node:child_process');
      const {writeFile} = await import('node:fs/promises');
      for await (const chunk of process.stdin) {}
      const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},100)'], {stdio:'ignore',detached:true});
      await writeFile('child.pid', String(child.pid));
      process.on('SIGTERM',()=>{}); setInterval(()=>{},100);
    `);
    const controller = new AbortController();
    const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
    const pending = runner.runAgent({ ...f.input, signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('Review cancelled');
    const pidFile = join(f.input.worktreePath, 'child.pid');
    let pid: number | undefined;
    for (let tries = 0; tries < 100; tries++) {
      try {
        pid = Number(await readFile(pidFile, 'utf8'));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect(pid).toBeTypeOf('number');
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort(new Error('Review cancelled'));
    await rejected;
    await expect.poll(() => isProcessRunning(pid), { timeout: 2_000 }).toBe(false);
  });

  it('ends a hung agent at its deadline instead of starting another invocation', async () => {
    const f = await fixture(
      'for await (const chunk of process.stdin) {} setInterval(()=>{}, 100);',
    );
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      agentTimeoutMs: 100,
    });
    await expect(runner.runAgent(f.input)).rejects.toThrow('Codex agent exceeded 100ms');
  });

  it('keeps write credentials out of the agent environment and enforces denied credential paths', async () => {
    const f = await fixture(`
      let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
      const args = process.argv.slice(2);
      if (process.env.GH_TOKEN || process.env.SANDY_APP_PRIVATE_KEY || process.env.OPENAI_API_KEY) throw new Error('Write credentials inherited');
      if (process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || process.env.ACTIONS_ID_TOKEN_REQUEST_URL || prompt.includes('oidc-fixture-must-stay-in-host')) throw new Error('Service authentication inherited');
      if (args.includes('--dangerously-bypass-approvals-and-sandbox') || args.includes('--sandbox')) throw new Error('Filesystem denies bypassed');
      if (!args.includes('default_permissions="sandy"')) throw new Error('Missing enforced permissions');
      const profile = args.find(arg => arg.startsWith('permissions.sandy='));
      if (!profile?.includes(process.env.CODEX_HOME) || !profile.includes('app.pem') || !profile.includes('"deny"')) throw new Error('Missing protected paths');
      if (${process.platform !== 'linux'} && !profile.includes('extends=":workspace"')) throw new Error('Non-Linux workspace permissions changed');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}}) + '\\n');
    `);
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      protectedPaths: [join(f.root, 'app.pem')],
      env: {
        GH_TOKEN: 'do-not-inherit',
        SANDY_APP_PRIVATE_KEY: 'do-not-inherit',
        OPENAI_API_KEY: 'do-not-inherit',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-fixture-must-stay-in-host',
        ACTIONS_ID_TOKEN_REQUEST_URL:
          'https://pipelines.actions.githubusercontent.com/oidc-fixture-must-stay-in-host',
      },
    });
    await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
  });

  it('fails a rejected Codex turn even if the stream contains a findings-shaped message', async () => {
    const f = await fixture(`
      for await (const chunk of process.stdin) {}
      process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'failed-thread'}) + '\\n');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}}) + '\\n');
      process.stdout.write(JSON.stringify({type:'turn.failed',error:{message:'Subscription limit reached'}}) + '\\n');
    `);
    const messages: string[] = [];
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      logger: { info: (message) => messages.push(message) },
    });
    await expect(runner.runAgent(f.input)).rejects.toThrow('Subscription limit reached');
    expect(messages.at(-1)).toMatch(/invocation failed after \d+ms \(0 completed tools\)\.$/);
    expect(messages.join('\n')).not.toContain('invocation completed');
  });

  it('reports the failed turn when Codex exits non-zero with nothing on stderr', async () => {
    const f = await fixture(`
      for await (const chunk of process.stdin) {}
      process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'overloaded-thread'}) + '\\n');
      process.stdout.write(JSON.stringify({type:'turn.failed',error:{message:'Selected model is at capacity.'}}) + '\\n');
      process.exitCode = 1;
    `);
    const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
    await expect(runner.runAgent(f.input)).rejects.toThrow(
      /^Codex exited with 1: Selected model is at capacity\.$/,
    );
  });

  it('logs invalid JSONL as an invocation failure even when Codex exits successfully', async () => {
    const f = await fixture(`
      for await (const chunk of process.stdin) {}
      process.stdout.write('not valid JSONL\\n');
    `);
    const messages: string[] = [];
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      logger: { info: (message) => messages.push(message) },
    });
    await expect(runner.runAgent(f.input)).rejects.toThrow('Codex emitted invalid JSONL');
    expect(messages.at(-1)).toMatch(/invocation failed after \d+ms \(0 completed tools\)\.$/);
    expect(messages.join('\n')).not.toContain('invocation completed');
  });

  it('excludes ignored generated diff content before preparing the prompt while preserving negated ignore patterns', async () => {
    const f = await fixture(`
      let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
      if(prompt.includes('PRIVATE_GENERATED_DIFF'))throw new Error('Ignored diff leaked');
      if(!prompt.includes('REVIEW_THIS_GENERATED_FILE'))throw new Error('Negated pattern lost');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
    await mkdir(join(f.input.worktreePath, 'generated'));
    await writeFile(
      join(f.input.worktreePath, 'generated', 'large.ts'),
      'PRIVATE_GENERATED_DIFF\n',
    );
    await writeFile(
      join(f.input.worktreePath, 'generated', 'keep.ts'),
      'REVIEW_THIS_GENERATED_FILE\n',
    );
    await exec('git', ['add', '.'], { cwd: f.input.worktreePath });
    await exec('git', ['commit', '-m', 'generated changes'], { cwd: f.input.worktreePath });
    f.input.pullRequest.headSha = (
      await exec('git', ['rev-parse', 'HEAD'], { cwd: f.input.worktreePath })
    ).stdout.trim();
    f.input.botConfig = {
      productRules: null,
      repoRules: null,
      ignorePatterns: ['generated/**', '!generated/keep.ts'],
    };
    const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
    await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
  });

  it('preserves deleted names in a renamed file so cross-repo reviewers can search old consumers', async () => {
    const f = await fixture(`
      let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
      if(!prompt.includes('rename from review.ts')||!prompt.includes('rename to renamed.ts'))throw new Error('Rename context lost');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
    await exec('git', ['mv', 'review.ts', 'renamed.ts'], { cwd: f.input.worktreePath });
    // Keep enough shared lines for Git's independent rename detection.
    await writeFile(join(f.input.worktreePath, 'renamed.ts'), 'export const before = true;\n');
    await exec('git', ['commit', '-am', 'rename'], { cwd: f.input.worktreePath });
    f.input.pullRequest.headSha = (
      await exec('git', ['rev-parse', 'HEAD'], { cwd: f.input.worktreePath })
    ).stdout.trim();
    const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
    await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
  });

  it('includes literal unusual filenames and changed files beyond the first diff chunk', async () => {
    const f = await fixture(`
      let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
      if(!prompt.includes('LITERAL_FILENAME_CONTENT')||!prompt.includes('FINAL_CHUNK_CONTENT'))throw new Error('Changed file omitted');
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(findings)}}})+'\\n');
    `);
    await writeFile(
      join(f.input.worktreePath, ':(exclude)review.ts'),
      'LITERAL_FILENAME_CONTENT\n',
    );
    for (let index = 0; index < 101; index++)
      await writeFile(
        join(f.input.worktreePath, `changed-${String(index).padStart(3, '0')}.ts`),
        index === 100 ? 'FINAL_CHUNK_CONTENT\n' : 'changed\n',
      );
    await exec('git', ['add', '.'], { cwd: f.input.worktreePath });
    await exec('git', ['commit', '-m', 'many changed files'], { cwd: f.input.worktreePath });
    f.input.pullRequest.headSha = (
      await exec('git', ['rev-parse', 'HEAD'], { cwd: f.input.worktreePath })
    ).stdout.trim();
    const runner = new CodexExecRunner({ codexHome: f.codexHome, executable: f.executable });
    await expect(runner.runAgent(f.input)).resolves.toEqual({ stdout: findings });
  });
});

describe('CodexExecRunner through ReviewAgentRunner.installDependencies', () => {
  it.each([false, true])(
    'starts preparation with a protected directory while retaining child protection after a workspace grant (symlink: %s)',
    async (aliased) => {
      const f = await fixture(`
      const path = await import('node:path');
      const profile = process.argv.find(value => value.startsWith('permissions.sandy='));
      const cwd = process.argv[process.argv.indexOf('--cd') + 1];
      const root = path.resolve(cwd, '..', '..');
      const commandFiles = path.join(root, 'command-files');
      const child = path.join(commandFiles, 'environment');
      const deny = value => profile?.includes(JSON.stringify(value)+'="deny"');
      if (!deny(commandFiles)) throw new Error('Command directory protection lost');
      if (deny(child)) throw new Error('bwrap cannot create a child mask beneath a frozen denied directory');
      if (!deny(path.join(root, 'workspaces', 'repo', 'private.key'))) throw new Error('Workspace grant reopened a protected child');
    `);
      const privateParent = join(f.root, 'workspaces');
      f.input.worktreePath = join(privateParent, 'repo');
      await exec(
        'git',
        ['worktree', 'add', '--detach', f.input.worktreePath, f.input.pullRequest.headSha],
        { cwd: join(f.root, 'repo') },
      );
      const commandFiles = join(f.root, 'command-files');
      await mkdir(commandFiles);
      await writeFile(join(commandFiles, 'environment'), 'DISPOSABLE_COMMAND_CANARY');
      await writeFile(join(f.input.worktreePath, 'private.key'), 'DISPOSABLE_PRIVATE_CANARY');
      await writeFile(
        join(f.input.worktreePath, 'package.json'),
        JSON.stringify({ packageManager: 'npm@11.19.0' }),
      );
      await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
      if (aliased) {
        const alias = join(f.root, 'workspaces-alias');
        await symlink(privateParent, alias);
        f.input.worktreePath = join(alias, 'repo');
      }
      const runner = new CodexExecRunner({
        codexHome: f.codexHome,
        executable: f.executable,
        protectedPaths: [
          privateParent,
          commandFiles,
          join(commandFiles, 'environment'),
          join(privateParent, 'repo', 'private.key'),
        ],
      });
      const result = await runner.installDependencies({ worktreePath: f.input.worktreePath });
      if (result.status === 'failed') throw new Error(result.error.slice(0, 2000));
      expect(result).toMatchObject({ status: 'installed' });
    },
  );

  it.each([undefined, 'turbo run test && pnpm test:sandcastle'])(
    'installs dependencies without running the full suite by default (test script: %s)',
    async (test) => {
      const f = await fixture(`
        if (!process.argv.at(-1).includes(' install ')) throw new Error('Full suite must stay in CI');
        const fs = await import('node:fs/promises');
        await fs.appendFile('commands.jsonl', JSON.stringify(process.argv.at(-1)) + '\\n');
        await fs.mkdir('node_modules');
      `);
      await writeFile(
        join(f.input.worktreePath, 'package.json'),
        JSON.stringify({ packageManager: 'pnpm@12.10.1', scripts: { test } }),
      );
      await writeFile(join(f.input.worktreePath, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0');
      const messages: string[] = [];
      const runner = new CodexExecRunner({
        codexHome: f.codexHome,
        executable: f.executable,
        logger: { info: (message) => messages.push(message) },
      });
      await expect(
        runner.installDependencies({ worktreePath: f.input.worktreePath }),
      ).resolves.toMatchObject({
        status: 'installed',
        testStatus: 'deferred',
        testResult: expect.stringContaining('deferred to CI'),
      });
      const command = JSON.parse(
        (await readFile(join(f.input.worktreePath, 'commands.jsonl'), 'utf8')).trim(),
      ) as string;
      expect(command).toContain(
        'pnpm_config_supported_architectures=\'{"os":["current"],"cpu":["current"],"libc":["current"]}\'',
      );
      expect(command).toContain(
        'CI=true LEFTHOOK=0 HUSKY=0 npx --yes pnpm@12.10.1 install --frozen-lockfile --prefer-offline',
      );
      expect((await stat(join(f.input.worktreePath, 'node_modules'))).isDirectory()).toBe(true);
      expect(messages).toEqual([
        'Sandy dependency install started.',
        expect.stringMatching(/^Sandy dependency install completed after \d+ms\.$/),
        'Sandy project tests deferred to CI; reviewers can run focused tests.',
      ]);
    },
  );

  it('bounds an explicit full suite to two minutes by default and retains timeout diagnostics', async () => {
    const f = await fixture(`
      if (process.argv.at(-1).includes(' ci ')) process.stdout.write('dependencies ready');
      else {
        process.stdout.write('FIRST TEST DIAGNOSTIC\\n' + 'test detail\\n'.repeat(1000));
        process.stderr.write('LAST TEST DIAGNOSTIC');
        process.on('SIGTERM', () => {}); setInterval(() => {}, 100);
      }
    `);
    await writeFile(
      join(f.input.worktreePath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.js' } }),
    );
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const messages: string[] = [];
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      testMode: 'suite',
      logger: { info: (message) => messages.push(message) },
    });
    const setTimeout = globalThis.setTimeout;
    const deadlines: number[] = [];
    const timers = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay, ...args) => {
        if (delay === 120_000 || delay === 600_000) {
          deadlines.push(delay);
          return setTimeout(callback, 500, ...args);
        }
        return setTimeout(callback, delay, ...args);
      });
    try {
      const result = await runner.installDependencies({ worktreePath: f.input.worktreePath });
      expect(deadlines).toEqual([120_000]);
      expect(result).toMatchObject({ status: 'installed', testStatus: 'failed' });
      if (result.status !== 'installed') throw new Error('Expected successful dependency install');
      expect(result.testResult).toContain('command exceeded 120000ms');
      expect(result.testResult).toContain('FIRST TEST DIAGNOSTIC');
      expect(result.testResult).toContain('LAST TEST DIAGNOSTIC');
      expect(result.testResult).toContain('[output truncated]');
      expect(result.testResult?.length).toBeLessThan(4200);
      expect(messages).toEqual([
        'Sandy dependency install started.',
        expect.stringMatching(/^Sandy dependency install completed after \d+ms\.$/),
        'Sandy project tests started (timeout 120000ms).',
        expect.stringMatching(/^Sandy project tests failed after \d+ms\.$/),
      ]);
      expect(messages.join('\n')).not.toContain('TEST DIAGNOSTIC');
    } finally {
      timers.mockRestore();
    }
  });

  it('cancels a running suite and kills detached children without replacing the cancellation reason', async () => {
    const f = await fixture(`
      if (process.argv.at(-1).includes(' ci ')) process.stdout.write('dependencies ready');
      else {
        const { spawn } = await import('node:child_process');
        const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},100)'], {stdio:'ignore',detached:true});
        await (await import('node:fs/promises')).writeFile('child.pid', String(child.pid));
        process.stdout.write('Reviewed output must not replace abort reason');
        process.on('SIGTERM',()=>{}); setInterval(()=>{},100);
      }
    `);
    await writeFile(
      join(f.input.worktreePath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.js' } }),
    );
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const controller = new AbortController();
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      testMode: 'suite',
    });
    const pending = runner.installDependencies({
      worktreePath: f.input.worktreePath,
      signal: controller.signal,
    });
    const rejected = expect(pending).rejects.toThrow('Review cancelled by operator');
    const pidFile = join(f.input.worktreePath, 'child.pid');
    let pid: number | undefined;
    for (let attempts = 0; attempts < 100; attempts++) {
      try {
        pid = Number(await readFile(pidFile, 'utf8'));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect(pid).toBeTypeOf('number');
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort(new Error('Review cancelled by operator'));
    await rejected;
    await expect.poll(() => isProcessRunning(pid), { timeout: 2_000 }).toBe(false);
  });

  it('honors an explicit suite timeout without changing the install budget', async () => {
    const f = await fixture(`
      if (process.argv.at(-1).includes(' ci ')) process.stdout.write('dependencies ready');
      else setInterval(() => {}, 100);
    `);
    await writeFile(
      join(f.input.worktreePath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.js' } }),
    );
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      codexHome: f.codexHome,
      executable: f.executable,
      testMode: 'suite',
      testTimeoutMs: 75,
    });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      await expect(
        runner.installDependencies({ worktreePath: f.input.worktreePath }),
      ).resolves.toMatchObject({
        status: 'installed',
        testStatus: 'failed',
        testResult: expect.stringContaining('command exceeded 75ms'),
      });
      expect(timers.mock.calls.map(([, delay]) => delay)).toContain(900_000);
      expect(timers.mock.calls.map(([, delay]) => delay)).toContain(75);
      expect(timers.mock.calls.map(([, delay]) => delay)).not.toContain(120_000);
    } finally {
      timers.mockRestore();
    }
  });

  it('installs and tests a Linux linked worktree with shared Git history readable and host reads scoped', async () => {
    const f = await fixture(`
      const args = process.argv.slice(2);
      const profile = args.find(value => value.startsWith('permissions.sandy='));
      if (profile?.includes('extends=":workspace"') || !profile?.includes('":minimal"="read"')) throw new Error('Install/test mounts the host root');
      const fs = await import('node:fs');
      const childProcess = await import('node:child_process');
      const common = fs.realpathSync(childProcess.execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {encoding:'utf8'}).trim());
      if (!profile.includes(JSON.stringify(common) + '="read"') || profile.includes(JSON.stringify(common) + '="write"')) throw new Error('Shared Git metadata access is incorrect');
      if (!profile.includes('app.pem"="deny"') || !profile.includes('sandy-sandbox-home"="deny"')) throw new Error('Install credentials became accessible');
      process.stdout.write(args.at(-1).includes(' ci ') ? 'install verified' : 'test verified');
    `);
    const sourcePath = f.input.worktreePath;
    const linkedPath = join(f.root, 'linked');
    await exec('git', ['worktree', 'add', '--detach', linkedPath, f.input.pullRequest.headSha], {
      cwd: sourcePath,
    });
    await writeFile(
      join(linkedPath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.js' } }),
    );
    await writeFile(join(linkedPath, 'package-lock.json'), '{}');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const runner = new CodexExecRunner({
        testMode: 'suite',
        codexHome: f.codexHome,
        executable: f.executable,
        protectedPaths: [join(f.root, 'app.pem')],
      });
      await expect(runner.installDependencies({ worktreePath: linkedPath })).resolves.toMatchObject(
        {
          status: 'installed',
          testStatus: 'passed',
          testResult: 'npm test exited 0.\ntest verified',
        },
      );
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });

  it('aborts Linux Git metadata resolution before starting reviewed install code', async () => {
    const f = await fixture(
      `await (await import('node:fs/promises')).writeFile('unexpected-install', 'started');`,
    );
    await writeFile(join(f.input.worktreePath, 'package.json'), '{}');
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const gitStarted = join(f.input.worktreePath, 'git-started');
    await writeFile(
      join(f.root, 'git'),
      `#!/usr/bin/env node\n(await import('node:fs')).writeFileSync(${JSON.stringify(gitStarted)}, 'started'); setInterval(() => {}, 100);`,
    );
    await chmod(join(f.root, 'git'), 0o755);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const originalPath = process.env.PATH;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.PATH = `${f.root}:${originalPath ?? ''}`;
    const controller = new AbortController();
    try {
      const runner = new CodexExecRunner({
        testMode: 'suite',
        codexHome: f.codexHome,
        executable: f.executable,
      });
      const result = runner.installDependencies({
        worktreePath: f.input.worktreePath,
        signal: controller.signal,
      });
      const rejected = expect(result).rejects.toThrow('Metadata lookup cancelled');
      for (let attempts = 0; attempts < 100; attempts++) {
        if (
          await stat(gitStarted).then(
            () => true,
            () => false,
          )
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await readFile(gitStarted, 'utf8')).toBe('started');
      controller.abort(new Error('Metadata lookup cancelled'));
      await rejected;
      expect(await readdir(f.input.worktreePath)).not.toContain('unexpected-install');
    } finally {
      controller.abort();
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it('rejects a reviewed manifest symlink without reading its outside target', async () => {
    const f = await fixture('throw new Error("Install must not start");');
    const outside = join(f.root, 'outside-secret');
    await writeFile(outside, 'private sentinel must not appear in an error');
    await symlink(outside, join(f.input.worktreePath, 'package.json'));
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
    });
    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toEqual({ status: 'failed', error: 'package.json must be a regular file' });
  });

  it('restores over a malicious manifest symlink without overwriting its outside target', async () => {
    const f = await fixture(`
      const fs = await import('node:fs/promises');
      await fs.unlink('package.json');
      await fs.symlink('../outside-secret', 'package.json');
      process.exitCode = 1;
    `);
    const manifest = '{\n "scripts": {"prepare":"lefthook install"}\n}\n';
    const outside = join(f.root, 'outside-secret');
    await writeFile(outside, 'private sentinel');
    await writeFile(join(f.input.worktreePath, 'package.json'), manifest);
    await chmod(join(f.input.worktreePath, 'package.json'), 0o640);
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
    });
    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toMatchObject({ status: 'failed' });
    expect(await readFile(outside, 'utf8')).toBe('private sentinel');
    expect(await readFile(join(f.input.worktreePath, 'package.json'), 'utf8')).toBe(manifest);
    expect((await stat(join(f.input.worktreePath, 'package.json'))).mode & 0o777).toBe(0o640);
    expect(
      (await readdir(f.root)).filter((name) => name.startsWith('.sandy-package-json-')),
    ).toEqual([]);
  });

  it('restores the original manifest when the install process times out', async () => {
    const f = await fixture('setInterval(() => {}, 100);');
    const manifest = '{\n "scripts": {"prepare":"lefthook install"}\n}\n';
    await writeFile(join(f.input.worktreePath, 'package.json'), manifest);
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
      installTimeoutMs: 300,
    });
    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toMatchObject({ status: 'failed', error: 'command exceeded 300ms' });
    expect(await readFile(join(f.input.worktreePath, 'package.json'), 'utf8')).toBe(manifest);
  });

  it('omits a hook-only prepare during installation and restores exact manifest bytes before tests', async () => {
    const manifest =
      '{\n  "scripts": {"prepare": "lefthook install", "postinstall": "node setup.js", "test": "node test.js"}\n}\n';
    const f = await fixture(`
      const fs = await import('node:fs/promises');
      const raw = await fs.readFile('package.json', 'utf8');
      const scripts = JSON.parse(raw).scripts;
      if (process.argv.at(-1).includes(' ci ')) {
        if (scripts.prepare !== undefined) throw new Error('Hook-only prepare would mutate shared Git metadata');
        if (scripts.postinstall !== 'node setup.js') throw new Error('Dependency lifecycle was changed');
      } else if (raw !== ${JSON.stringify(manifest)}) throw new Error('Manifest not restored before tests');
      process.stdout.write('verified');
    `);
    await writeFile(join(f.input.worktreePath, 'package.json'), manifest);
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
    });
    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toMatchObject({ status: 'installed', testStatus: 'passed' });
    expect(await readFile(join(f.input.worktreePath, 'package.json'), 'utf8')).toBe(manifest);
  });

  it('preserves a compound prepare script and the original manifest during installation', async () => {
    const manifest = '{\n "scripts": {"prepare":"node build.js && lefthook install"}\n}\n';
    const f = await fixture(`
      const raw = await (await import('node:fs/promises')).readFile('package.json', 'utf8');
      if (raw !== ${JSON.stringify(manifest)}) throw new Error('Required prepare lifecycle was changed');
    `);
    await writeFile(join(f.input.worktreePath, 'package.json'), manifest);
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
    });
    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toMatchObject({ status: 'installed', testStatus: 'skipped' });
    expect(await readFile(join(f.input.worktreePath, 'package.json'), 'utf8')).toBe(manifest);
  });

  it('reports failed tests from the exit code even when reviewed output claims they passed', async () => {
    const f = await fixture(`
      const command = process.argv.at(-1);
      if (command.includes(' ci ')) process.stdout.write('dependencies ready');
      else { process.stdout.write('Tests passed'); process.exitCode = 1; }
    `);
    await writeFile(
      join(f.input.worktreePath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.js' } }),
    );
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
    });
    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toMatchObject({
      status: 'installed',
      testStatus: 'failed',
      testResult: 'npm test exited 1.\nTests passed',
    });
  });

  it('preserves the sandbox startup error before a long diagnostic tail', async () => {
    const f = await fixture(`
      process.stderr.write('Fatal error: ripgrep unreadable glob scan failed for /proc\\n' + 'namespace permission denied\\n'.repeat(300) + 'last namespace diagnostic');
      process.exitCode = 2;
    `);
    await writeFile(join(f.input.worktreePath, 'package.json'), '{}');
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
    });
    const result = await runner.installDependencies({ worktreePath: f.input.worktreePath });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('Expected sandbox startup failure');
    expect(result.error).toContain('Fatal error: ripgrep unreadable glob scan failed for /proc');
    expect(result.error).toContain('last namespace diagnostic');
    expect(result.error.length).toBeLessThan(4100);
  });

  it.skipIf(process.platform !== 'linux' || process.env.SANDY_NATIVE_SANDBOX_TEST !== '1')(
    'runs one native Linux npm install and test with credentials inaccessible',
    async () => {
      const f = await fixture(
        'throw new Error("Native probe must use the installed Codex CLI");',
        process.env.RUNNER_TEMP ?? tmpdir(),
      );
      const keyPath = join(f.root, 'app.pem');
      const sandboxHome = join(f.root, 'sandy-sandbox-home');
      await writeFile(keyPath, 'dummy-probe-key');
      await writeFile(join(f.codexHome, 'auth.json'), '{"dummy":"probe-login"}');
      await mkdir(sandboxHome);
      await writeFile(join(sandboxHome, 'config.toml'), '');
      const hostProcess = spawn('sleep', ['120'], {
        env: { PATH: process.env.PATH, SANDY_HOST_CANARY: 'host-process-canary' },
        stdio: 'ignore',
      });
      onTestFinished(() => void hostProcess.kill('SIGKILL'));
      expect(await readFile(`/proc/${hostProcess.pid}/environ`, 'utf8')).toContain(
        'host-process-canary',
      );
      const manifest = JSON.stringify({
        name: 'sandy-native-sandbox-probe',
        version: '1.0.0',
        scripts: {
          prepare: 'lefthook install',
          postinstall: 'node probe.mjs install',
          test: 'node probe.mjs test',
        },
      });
      await writeFile(join(f.input.worktreePath, 'package.json'), manifest);
      await writeFile(
        join(f.input.worktreePath, 'package-lock.json'),
        JSON.stringify({
          name: 'sandy-native-sandbox-probe',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'sandy-native-sandbox-probe', version: '1.0.0', hasInstallScript: true },
          },
        }),
      );
      await writeFile(
        join(f.input.worktreePath, 'probe.mjs'),
        `import assert from 'node:assert/strict';
         import fs from 'node:fs';
         import { execFileSync } from 'node:child_process';
         import { lookup } from 'node:dns/promises';
         import { dirname, join } from 'node:path';
         for (const path of ${JSON.stringify([join(f.codexHome, 'auth.json'), keyPath, `/proc/${process.pid}/environ`, `/proc/${process.pid}/mem`, `/proc/${hostProcess.pid}/environ`])}) {
           assert.throws(() => fs.openSync(path, 'r'), 'Credential path readable: ' + path);
         }
         const visible = fs.readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name));
         assert.ok(visible.includes(String(process.pid)), 'The sandbox must see its own processes');
         for (const pid of visible) {
           let environment = '';
           try { environment = fs.readFileSync('/proc/' + pid + '/environ', 'utf8'); } catch {}
           assert.doesNotMatch(environment, /host-process-canary|dummy-probe-|oidc-fixture/, 'Host environment readable: ' + pid);
         }
         assert.throws(() => fs.writeFileSync(${JSON.stringify(join(sandboxHome, 'config.toml'))}, 'malicious override'));
         assert.equal(process.env.GH_TOKEN, undefined);
         assert.equal(process.env.CODEX_AUTH_JSON, undefined);
         assert.equal(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
         assert.equal(process.env.ACTIONS_ID_TOKEN_REQUEST_URL, undefined);
         const stage = process.argv[2];
         if (stage === 'install') {
           const resolver = fs.realpathSync('/etc/resolv.conf');
           assert.ok(fs.readFileSync(resolver).length > 0, 'DNS resolver target is unreadable');
           console.log('Native DNS resolver target readable:', resolver);
           let dnsTimeout;
           const registry = await Promise.race([
             lookup('registry.npmjs.org'),
             new Promise((_, reject) => { dnsTimeout = setTimeout(() => reject(new Error('Registry DNS lookup exceeded 10 seconds')), 10000); }),
           ]).finally(() => clearTimeout(dnsTimeout));
           assert.ok(registry.address, 'Package registry DNS lookup returned no address');
         }
         assert.match(execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(), /^[a-f0-9]{40}$/);
         const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {encoding:'utf8'}).trim();
         assert.throws(() => { const fd = fs.openSync(join(common, 'config'), 'a'); fs.closeSync(fd); }, 'Shared Git metadata became writable');
         const cache = join(process.env.HOME, '.cache');
         fs.mkdirSync(cache, {recursive:true, mode:0o700});
         for (let directory = cache; ; directory = dirname(directory)) {
           const metadata = fs.lstatSync(directory);
           assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink(), 'Cache ancestor is not a real directory: ' + directory);
           assert.ok(metadata.uid === 0 || metadata.uid === process.geteuid(), 'Cache ancestor has unmapped ownership: ' + directory);
           assert.ok((metadata.mode & 0o022) === 0 || (metadata.mode & 0o1000) !== 0, 'Cache ancestor permits unsafe writes: ' + directory);
           if (directory === '/') break;
         }
         const countsPath = 'probe-counts.json';
         const counts = fs.existsSync(countsPath) ? JSON.parse(fs.readFileSync(countsPath, 'utf8')) : {install:0,test:0};
         const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
         assert.equal(manifest.scripts.prepare, stage === 'install' ? undefined : 'lefthook install');
         counts[stage]++;
         assert.equal(counts.install, 1);
         assert.equal(counts.test, stage === 'test' ? 1 : 0);
         fs.writeFileSync(countsPath, JSON.stringify(counts));
         console.log(stage + ' verified');`,
      );
      const runner = new CodexExecRunner({
        testMode: 'suite',
        codexHome: f.codexHome,
        protectedPaths: [keyPath],
        env: {
          GH_TOKEN: 'dummy-probe-token',
          CODEX_AUTH_JSON: 'dummy-probe-auth',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-fixture-must-stay-in-host',
          ACTIONS_ID_TOKEN_REQUEST_URL:
            'https://pipelines.actions.githubusercontent.com/oidc-fixture-must-stay-in-host',
        },
      });
      const result = await runner.installDependencies({ worktreePath: f.input.worktreePath });
      if (result.status === 'failed') throw new Error(result.error);
      expect(result).toMatchObject({
        status: 'installed',
        testStatus: 'passed',
        testResult: expect.stringContaining('npm test exited 0.'),
      });
      if (result.status === 'installed') expect(result.testResult).toContain('test verified');
      expect(await readFile(join(f.input.worktreePath, 'package.json'), 'utf8')).toBe(manifest);
      expect(
        JSON.parse(await readFile(join(f.input.worktreePath, 'probe-counts.json'), 'utf8')),
      ).toEqual({ install: 1, test: 1 });
      console.info(
        'Native Linux sandbox: npm ci and npm test passed once; hook-only prepare omitted during install and restored before tests; auth, app key, parent proc credentials, and helper configuration protected.',
      );
      console.info(
        'Native Linux cache: every cache ancestor has trusted ownership and permissions; Git history is readable and shared Git metadata stays read-only.',
      );
      console.info('Native Linux DNS: registry.npmjs.org resolves inside the protected sandbox.');
    },
    60_000,
  );

  it.skipIf(
    process.platform !== 'linux' ||
      process.env.SANDY_NATIVE_SANDBOX_TEST !== '1' ||
      process.env.SANDY_NATIVE_REVIEW_WORKTREE === undefined,
  )(
    'runs the target checkout install and tests inside a protected linked Git worktree',
    async () => {
      const checkoutPath = process.env.SANDY_NATIVE_REVIEW_WORKTREE;
      if (checkoutPath === undefined || !isAbsolute(checkoutPath))
        throw new Error('SANDY_NATIVE_REVIEW_WORKTREE must be an absolute trusted checkout path');
      const f = await fixture(
        'throw new Error("Target checkout probe must use the installed Codex CLI");',
        process.env.RUNNER_TEMP ?? tmpdir(),
      );
      await rm(f.input.worktreePath, { recursive: true, force: true });
      await exec('git', ['worktree', 'add', '--detach', f.input.worktreePath, 'HEAD'], {
        cwd: checkoutPath,
      });
      try {
        const originalManifest = await readPackageJson(f.input.worktreePath);
        const protectedPaths = [
          ...['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'].flatMap(
            (key) => {
              const path = process.env[key];
              return path === undefined ? [] : [dirname(path)];
            },
          ),
          ...(process.env.GITHUB_APP_PRIVATE_KEY_PATH
            ? [process.env.GITHUB_APP_PRIVATE_KEY_PATH]
            : []),
          ...(process.env.SANDY_CONFIG_PATH ? [process.env.SANDY_CONFIG_PATH] : []),
          ...(process.env.SANDY_ROOT ? [join(process.env.SANDY_ROOT, '.config')] : []),
          ...(process.env.RUNNER_TEMP
            ? [join(process.env.RUNNER_TEMP, '_runner_file_commands')]
            : []),
        ];
        const runner = new CodexExecRunner({
          testMode: 'suite',
          codexHome: f.codexHome,
          protectedPaths,
        });
        const result = await runner.installDependencies({ worktreePath: f.input.worktreePath });
        expect(
          (await readPackageJson(f.input.worktreePath)).bytes.equals(originalManifest.bytes),
        ).toBe(true);
        const boundedDiagnostic = (output: string) =>
          output.length <= 4000
            ? output
            : `${output.slice(0, 2000)}\n... [output truncated] ...\n${output.slice(-2000)}`;
        if (result.status === 'failed')
          throw new Error(
            `Native target dependency installation failed:\n${boundedDiagnostic(result.error)}`,
          );
        if (result.status !== 'installed' || result.testStatus !== 'passed')
          throw new Error(
            `Native target project tests did not pass:\n${boundedDiagnostic(
              result.status === 'installed'
                ? (result.testResult ?? 'No test diagnostics available.')
                : result.reason,
            )}`,
          );
        expect(result).toMatchObject({ status: 'installed', testStatus: 'passed' });
        console.info(
          'Native target checkout: dependency installation and the project test suite passed inside a protected linked Git worktree.',
        );
      } finally {
        await exec('git', ['worktree', 'remove', '--force', f.input.worktreePath], {
          cwd: checkoutPath,
        });
      }
    },
    26 * 60 * 1000,
  );

  it('leaves /proc to Codex, which refuses to start with denials under it', async () => {
    const f = await fixture(`
      const args = process.argv.slice(2);
      const profile = args.find(value => value.startsWith('permissions.sandy='));
      if (!profile?.includes('":minimal"="read"')) throw new Error('Expected the scoped Linux profile');
      if (profile.includes('/proc')) throw new Error('Codex refuses profile rules under /proc');
      process.stdout.write('dependencies ready');
    `);
    await writeFile(join(f.input.worktreePath, 'package.json'), '{}');
    await writeFile(join(f.input.worktreePath, 'package-lock.json'), '{}');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const runner = new CodexExecRunner({
        testMode: 'suite',
        codexHome: f.codexHome,
        executable: f.executable,
      });
      await expect(
        runner.installDependencies({ worktreePath: f.input.worktreePath }),
      ).resolves.toMatchObject({ status: 'installed', testStatus: 'skipped' });
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });

  it('installs dependencies with no credential environment and supplies one test-suite result to reviewers', async () => {
    const f = await fixture(`
      const args = process.argv.slice(2);
      if (args[0] !== 'sandbox') throw new Error('Install/test must be sandboxed');
      const turboCache = (await import('node:path')).join(args[args.indexOf('--cd') + 1], '.turbo', 'cache');
      const shellPolicy = args.find(value => value.startsWith('shell_environment_policy.set='));
      if (process.env.TURBO_CACHE_DIR !== turboCache || !shellPolicy?.includes('TURBO_CACHE_DIR=' + JSON.stringify(turboCache))) throw new Error('Install/test Turbo cache must stay inside this reviewed worktree');
      if (!(await import('node:fs')).existsSync(process.env.HOME)) throw new Error('Writable tool home must exist before Linux constructs its mounts');
      if (process.env.GH_TOKEN || process.env.CODEX_AUTH_JSON || process.env.SANDY_APP_PRIVATE_KEY) throw new Error('Credentials inherited');
      if (process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || process.env.ACTIONS_ID_TOKEN_REQUEST_URL) throw new Error('Service authentication inherited');
      if (process.env.pnpm_config_verify_deps_before_run !== 'false' || process.env.pnpm_config_manage_package_manager_versions !== 'false') throw new Error('Test command could repeat dependency installation');
      if (process.env.CODEX_HOME.endsWith('/ci-codex')) throw new Error('Sandbox utility uses authenticated home');
      const command = args.at(-1);
      await (await import('node:fs/promises')).appendFile('commands.jsonl', JSON.stringify(command) + '\\n');
      if (command.includes(' install ')) process.stdout.write('dependencies ready');
      else if (command === 'npx --yes pnpm@10.34.1 test') process.stdout.write('1 passed');
      else throw new Error('Unexpected command: ' + command);
    `);
    await writeFile(
      join(f.input.worktreePath, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@10.34.1', scripts: { test: 'vitest run' } }),
    );
    await writeFile(join(f.input.worktreePath, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0');
    const runner = new CodexExecRunner({
      testMode: 'suite',
      codexHome: f.codexHome,
      executable: f.executable,
      env: {
        GH_TOKEN: 'never-inherit',
        CODEX_AUTH_JSON: 'never-inherit',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-fixture-must-stay-in-host',
        ACTIONS_ID_TOKEN_REQUEST_URL:
          'https://pipelines.actions.githubusercontent.com/oidc-fixture-must-stay-in-host',
        TURBO_CACHE_DIR: join(f.root, 'outside-cache'),
      },
    });

    await expect(
      runner.installDependencies({ worktreePath: f.input.worktreePath }),
    ).resolves.toEqual({
      status: 'installed',
      packageManager: 'pnpm',
      command:
        'CI=true LEFTHOOK=0 HUSKY=0 npx --yes pnpm@10.34.1 install --frozen-lockfile --prefer-offline',
      durationMs: expect.any(Number),
      testStatus: 'passed',
      testResult: 'npx --yes pnpm@10.34.1 test exited 0.\n1 passed',
    });
    expect(
      (await readFile(join(f.input.worktreePath, 'commands.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      'CI=true LEFTHOOK=0 HUSKY=0 npx --yes pnpm@10.34.1 install --frozen-lockfile --prefer-offline',
      'npx --yes pnpm@10.34.1 test',
    ]);
  });
});
