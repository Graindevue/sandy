import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSurfaceManifestBuildResult, Finding } from '@sandy/shared-types';
import { describe, expect, it } from 'vitest';
import { fixtureGit } from '../../../../test-support/git.js';
import { ReviewSupersededError } from './review-errors.js';
import { ReviewExecutor } from './review-executor.js';
import {
  agentRunUsage,
  deferred,
  FakeArchetypeAssigner,
  FakeCloneManager,
  FakeDiffInspector,
  FakeExecutionStore,
  FakePoster,
  FakeRunner,
  finding,
  findingsOutput,
  fixtureBotConfig,
  fixtureExecutorOptions,
  logicAgent,
  makeContext,
  nextNow,
  runnerOutput,
  securityAgent,
  securityFinding,
  skippedCrossRepoSearch,
  withTimeout,
} from './review-executor.test-support.js';
import type { ReviewStatusCheckReporter } from './review-status-check.js';

describe('ReviewExecutor', () => {
  it.each([true, false])(
    'applies request fastMode: %s to all selected Agents and posts their usage',
    async (fastMode) => {
      const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
      const poster = new FakePoster();
      const runner = new FakeRunner(findingsOutput([]), agentRunUsage);
      const executor = new ReviewExecutor({
        ...fixtureExecutorOptions,
        store,
        poster,
        runner,
        cloneManager: new FakeCloneManager(),
        archetypeAssigner: new FakeArchetypeAssigner(),
        diffInspector: new FakeDiffInspector(42),
        fastMode,
        resolveAgent: (_repo, key) => ({
          ...(key === 'logic' ? logicAgent : securityAgent),
          vendor: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'xhigh',
        }),
      });
      await executor.executeClaimedJob('job-1');
      expect(
        runner.calls.map(({ agent }) => ({
          key: agent.key,
          fastMode: agent.fastMode,
          model: agent.model,
          effort: agent.effort,
        })),
      ).toEqual([
        { key: 'logic', fastMode, model: 'gpt-6.3-astra', effort: 'xhigh' },
        { key: 'security', fastMode, model: 'gpt-6.3-astra', effort: 'xhigh' },
      ]);
      const summary = poster.results[0]?.summary;
      expect(summary).toContain(
        `| logic | gpt-6.3-astra | ${fastMode ? 'Fast' : 'Standard'} | 33 | 33 | 44 |`,
      );
      expect(summary).toContain(
        `| security | gpt-6.3-astra | ${fastMode ? 'Fast' : 'Standard'} | 33 | 33 | 44 |`,
      );
      expect(summary).toContain('Estimated purchased-credit total');
    },
  );

  it('passes requester focus and a local branch base to every Agent', async () => {
    const context = makeContext({ agentKeys: ['logic', 'security'] });
    const runner = new FakeRunner(findingsOutput([]));
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store: new FakeExecutionStore({
        ...context,
        pullRequest: { ...context.pullRequest, baseSha: 'b'.repeat(40), localBranch: 'feature/x' },
      }),
      poster: new FakePoster(),
      runner,
      cloneManager: new FakeCloneManager(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      instructions: '  Check the retry path.  ',
      resolveAgent: (_repo, key) => (key === 'logic' ? logicAgent : securityAgent),
    });

    await executor.executeClaimedJob('job-1');

    expect(runner.calls.map(({ instructions }) => instructions)).toEqual([
      'Check the retry path.',
      'Check the retry path.',
    ]);
    expect(runner.calls[0]?.pullRequest).toMatchObject({
      baseRef: 'main',
      baseSha: 'b'.repeat(40),
      localBranch: 'feature/x',
    });
  });

  it.each([undefined, '   '])('omits blank requester focus (%j)', async (instructions) => {
    const runner = new FakeRunner(findingsOutput([]));
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store: new FakeExecutionStore(makeContext()),
      poster: new FakePoster(),
      runner,
      cloneManager: new FakeCloneManager(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      ...(instructions === undefined ? {} : { instructions }),
      resolveAgent: () => logicAgent,
    });

    await executor.executeClaimedJob('job-1');

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).not.toHaveProperty('instructions');
    expect(runner.calls[0]?.pullRequest).not.toHaveProperty('baseSha');
    expect(runner.calls[0]?.pullRequest).not.toHaveProperty('localBranch');
  });

  it('posts cache outcomes and sanitized preparation diagnostics with execution mode', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic'] }));
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      poster,
      cloneManager: new FakeCloneManager(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      runner: {
        installDependencies: async () => ({
          status: 'installed',
          packageManager: 'pnpm',
          command: 'pnpm install',
          durationMs: 1000,
          testStatus: 'deferred',
          cache: {
            restore: 'miss',
            restoreMs: 1,
            fetch: 'unavailable',
            fetchMs: 2,
            save: 'skipped',
            saveMs: 0,
            coldRetry: false,
            diagnostics: { fetch: 'Unknown option: frozen-lockfile; Bearer private-cache-token' },
          },
        }),
        runAgent: async () => runnerOutput(findingsOutput([])),
      },
      resolveAgent: () => logicAgent,
    });
    await executor.executeClaimedJob('job-1');
    const summary = poster.results[0]?.summary;
    expect(summary).toContain('restore miss (1ms); fetch unavailable (2ms); save skipped (0ms)');
    expect(summary).toContain('Unknown option: frozen-lockfile');
    expect(summary).not.toContain('private-cache-token');
    expect(summary).toContain('requested serial');
    expect(summary).toContain('effective serial');
  });

  it.each([
    { name: 'no repo context', repos: undefined, expected: ['logic'] },
    { name: 'empty repo context', repos: [], expected: ['logic'] },
    {
      name: 'unrelated repo context',
      repos: [{ repo: { fullName: 'acme/other' }, agentsYaml: null }],
      expected: ['logic'],
    },
    {
      name: 'captured absence',
      repos: [{ repo: { fullName: 'ACME/Widget' }, agentsYaml: null }],
      expected: ['logic', 'security'],
    },
    {
      name: 'captured overrides',
      repos: [{ repo: { fullName: 'ACME/Widget' }, agentsYaml: 'disable: [logic]\n' }],
      expected: ['security'],
    },
  ])('selects Agents from pinned config with $name', async ({ repos, expected }) => {
    const root = await mkdtemp(join(tmpdir(), 'sandy-executor-config-'));
    try {
      await mkdir(join(root, '.bot'));
      await writeFile(join(root, '.bot', 'agents.yaml'), 'disable: [security]\n');
      await fixtureGit(['init', '-q', root]);
      await fixtureGit(['-C', root, 'add', '.']);
      await fixtureGit(['-C', root, 'commit', '-q', '-m', 'Pinned overrides']);
      const { stdout } = await fixtureGit(['-C', root, 'rev-parse', 'HEAD']);
      const sha = stdout.trim();
      await writeFile(join(root, '.bot', 'agents.yaml'), 'disable: [logic]\n');
      await fixtureGit(['-C', root, 'add', '.']);
      await fixtureGit(['-C', root, 'commit', '-q', '-m', 'Later overrides']);

      const context = makeContext({ agentKeys: ['logic', 'security'] });
      context.job.headSha = sha;
      context.pullRequest.headSha = sha;
      const store = new FakeExecutionStore(context);
      const cloneManager = new FakeCloneManager();
      cloneManager.createWorktree = async (repo, request) => ({
        repo,
        reviewJobId: request.reviewJobId,
        path: root,
        sha: request.sha,
      });
      const runner = new FakeRunner(findingsOutput([]));
      const executor = new ReviewExecutor({
        store,
        cloneManager,
        poster: new FakePoster(),
        archetypeAssigner: new FakeArchetypeAssigner(),
        diffInspector: new FakeDiffInspector(42),
        runner,
        resolveAgent: (_repo, key) => (key === 'logic' ? logicAgent : securityAgent),
        resolveReviewBotConfig: async () => ({
          repoRules: null,
          productRules: null,
          ignorePatterns: [],
          ...(repos === undefined ? {} : { repos }),
        }),
      });

      await executor.executeClaimedJob('job-1');

      expect(store.failed).toEqual([]);
      expect(store.completed).toHaveLength(1);
      expect(runner.calls.map((call) => call.agent.key)).toEqual(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs the Agent, persists findings, posts comments, and completes the job', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const diffInspector = new FakeDiffInspector(42);
    const runner = new FakeRunner(findingsOutput([finding], 'One issue.'), agentRunUsage);
    const botConfig = {
      ...fixtureBotConfig,
      repoRules: '- Keep cache keys tenant-scoped.',
      productRules: '- API errors expose stable codes.',
      ignorePatterns: ['generated/**'],
    };
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector,
      runner,
      resolveAgent: () => logicAgent,
      resolveReviewBotConfig: async () => botConfig,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(cloneManager.ensured).toEqual([
      { owner: 'acme', name: 'widget', defaultBranch: 'main' },
    ]);
    expect(cloneManager.created).toEqual([
      {
        repo: { owner: 'acme', name: 'widget', defaultBranch: 'main' },
        request: { reviewJobId: 'job-1', sha: 'abc123' },
      },
    ]);
    expect(store.recordedFindings).toEqual([
      expect.objectContaining({ reviewJobId: 'job-1', pullRequestId: 'pr-1', finding }),
    ]);
    expect(diffInspector.calls[0]?.ignorePatterns).toEqual(['generated/**']);
    expect(runner.calls[0]?.botConfig).toEqual(botConfig);
    expect(poster.results[0]?.findings).toEqual([
      { id: 'finding-1', archetypeId: 'archetype-1', finding },
    ]);
    expect(poster.results[0]?.siblingShas).toEqual({});
    expect(poster.results[0]?.summary).toContain('Confidence score: 3/5');
    expect(poster.results[0]?.summary).toContain(
      'Cross-repo search:\n- logic: skipped (none) - No cross-repo contract risk was detected.',
    );
    expect(store.confidenceScores).toEqual([{ jobId: 'job-1', confidenceScore: 3 }]);
    expect(store.postedFindings).toEqual([{ findingId: 'finding-1', githubCommentId: 900 }]);
    expect(store.agentRuns).toEqual([
      {
        reviewJobId: 'job-1',
        agentKey: 'logic',
        status: 'completed',
        startedAt: 100,
        finishedAt: 200,
        findingCount: 1,
        usage: agentRunUsage,
        crossRepoSearch: skippedCrossRepoSearch,
      },
    ]);
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 300 }]);
    expect(store.failed).toEqual([]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });

  it('installs dependencies once per Review and threads the result into every Agent run', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const installResult = {
      status: 'installed' as const,
      packageManager: 'pnpm' as const,
      command: 'CI=true LEFTHOOK=0 HUSKY=0 pnpm install --frozen-lockfile --prefer-offline',
      durationMs: 12_000,
      testStatus: 'passed' as const,
      testResult: 'pnpm test exited 0.',
    };
    const installCalls: { worktreePath: string; cacheKey?: string }[] = [];
    const agentInstalls: unknown[] = [];
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster: new FakePoster(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      runner: {
        runAgent: async ({ dependencyInstall }) => {
          agentInstalls.push(dependencyInstall);
          return runnerOutput(findingsOutput([]));
        },
        installDependencies: async ({ worktreePath, cacheKey }) => {
          installCalls.push({ worktreePath, cacheKey });
          return installResult;
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(installCalls).toEqual([
      { worktreePath: '/tmp/worktree/acme/widget/job-1', cacheKey: 'acme/widget' },
    ]);
    expect(agentInstalls).toEqual([installResult, installResult]);
    expect(store.completed).toHaveLength(1);
  });

  it('captures manifest, rules, and Agent selection before reviewed dependency scripts begin', async () => {
    const events: string[] = [];
    const capturedRules = { ...fixtureBotConfig, repoRules: 'Pinned PR rules' };
    let scriptsStarted = false;
    const store = new FakeExecutionStore(makeContext());
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster: new FakePoster(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      resolveAgent: () => logicAgent,
      resolveAgents: () => {
        expect(scriptsStarted).toBe(false);
        events.push('selection');
        return [logicAgent];
      },
      resolveReviewBotConfig: async ({ worktreePath }) => {
        expect(scriptsStarted).toBe(false);
        if (worktreePath !== undefined) events.push('rules');
        return { ...capturedRules };
      },
      manifestBuilder: {
        buildManifest: async () => {
          expect(scriptsStarted).toBe(false);
          events.push('manifest');
          return {
            markdown: 'Pinned manifest',
            structured: { productId: 'product-1', builtAt: 0, repoShas: [], repos: [] },
          };
        },
      },
      runner: {
        installDependencies: async () => {
          scriptsStarted = true;
          events.push('install');
          capturedRules.repoRules = 'Poisoned mutable rules';
          return { status: 'skipped', reason: 'No dependencies' };
        },
        runAgent: async ({ botConfig, apiSurfaceManifest }) => {
          events.push('agent');
          expect(botConfig?.repoRules).toBe('Pinned PR rules');
          expect(apiSurfaceManifest).toBe('Pinned manifest');
          return runnerOutput(findingsOutput([]));
        },
      },
    });

    await executor.executeClaimedJob('job-1');

    expect(events).toEqual(['manifest', 'rules', 'selection', 'install', 'agent']);
    expect(store.completed).toHaveLength(1);
    expect(store.failed).toEqual([]);
  });

  it.each(['manifest', 'rules'])(
    'does not start reviewed scripts when %s capture fails',
    async (phase) => {
      let installCalls = 0;
      const store = new FakeExecutionStore(makeContext());
      const executor = new ReviewExecutor({
        ...fixtureExecutorOptions,
        store,
        cloneManager: new FakeCloneManager(),
        poster: new FakePoster(),
        archetypeAssigner: new FakeArchetypeAssigner(),
        diffInspector: new FakeDiffInspector(42),
        resolveAgent: () => logicAgent,
        resolveReviewBotConfig: async ({ worktreePath }) => {
          if (phase === 'rules' && worktreePath !== undefined) throw new Error('Invalid rules');
          return fixtureBotConfig;
        },
        manifestBuilder: {
          buildManifest: async () => {
            if (phase === 'manifest') throw new Error('Invalid manifest');
            return {
              markdown: 'Manifest',
              structured: { productId: 'product-1', builtAt: 0, repoShas: [], repos: [] },
            };
          },
        },
        runner: {
          installDependencies: async () => {
            installCalls += 1;
            return { status: 'skipped', reason: 'No dependencies' };
          },
          runAgent: async () => runnerOutput(findingsOutput([])),
        },
      });

      await executor.executeClaimedJob('job-1');

      expect(installCalls).toBe(0);
      expect(store.failed).toHaveLength(1);
    },
  );

  it('logs bounded failed-test diagnostics without posting reviewed output to GitHub', async () => {
    const statusLines: string[] = [];
    const poster = new FakePoster();
    const diagnostics = `pnpm test exited 1.\nFIRST ERROR\n${'untrusted output\n'.repeat(1000)}LAST ERROR`;
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store: new FakeExecutionStore(makeContext()),
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      runner: {
        runAgent: async () => runnerOutput(findingsOutput([])),
        installDependencies: async () => ({
          status: 'installed',
          packageManager: 'pnpm',
          command: 'pnpm install --frozen-lockfile',
          durationMs: 100,
          testStatus: 'failed',
          testResult: diagnostics,
        }),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
      logger: { warn: () => {}, info: (message) => statusLines.push(message) },
    });
    await executor.executeClaimedJob('job-1');
    expect(statusLines).toContain('Tests failed: the project test suite did not pass.');
    const loggedDiagnostics = statusLines.find((line) =>
      line.startsWith('Project test diagnostics:'),
    );
    expect(loggedDiagnostics).toContain('FIRST ERROR');
    expect(loggedDiagnostics).toContain('LAST ERROR');
    expect(loggedDiagnostics?.length).toBeLessThan(4100);
    expect(poster.results[0]?.summary).not.toContain('FIRST ERROR');
    expect(poster.results[0]?.summary).not.toContain('LAST ERROR');
  });

  it('logs preparation and serial Agent outcomes without exposing reviewed output or errors', async () => {
    const logs: string[] = [];
    const manifest = deferred<ApiSurfaceManifestBuildResult>();
    const install = deferred<{
      status: 'installed';
      packageManager: 'pnpm';
      command: string;
      durationMs: number;
      testStatus: 'deferred';
      testResult: string;
    }>();
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      manifestBuilder: { buildManifest: () => manifest.promise },
      runner: {
        installDependencies: () => install.promise,
        runAgent: async ({ agent }) => {
          if (agent.key === 'security') throw new Error('untrusted failure detail');
          return runnerOutput(findingsOutput([finding], 'untrusted review summary'));
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 200, 300, 350, 400]),
      logger: { warn: () => {}, info: (message) => logs.push(message) },
    });

    const reviewing = executor.executeClaimedJob('job-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logs).toContain('Sandy ReviewJob job-1: API surface manifest started.');
    expect(logs).not.toContain('Sandy ReviewJob job-1: Dependency preparation started.');
    expect(logs.join('\n')).not.toContain('Agent "logic" started.');

    manifest.resolve({
      markdown: 'untrusted manifest',
      structured: { productId: 'product-1', builtAt: 0, repoShas: [], repos: [] },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logs).toContain('Sandy ReviewJob job-1: Dependency preparation started.');

    install.resolve({
      status: 'installed',
      packageManager: 'pnpm',
      command: 'untrusted install command',
      durationMs: 100,
      testStatus: 'deferred',
      testResult: 'untrusted test result',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logs).toContainEqual(
      expect.stringMatching(/^Sandy ReviewJob job-1: Dependency preparation finished in \d+ms\.$/),
    );

    await reviewing;

    expect(logs).toEqual([
      'Sandy ReviewJob job-1: Workspace preparation started.',
      expect.stringMatching(/^Sandy ReviewJob job-1: Workspace preparation finished in \d+ms\.$/),
      'Sandy ReviewJob job-1: API surface manifest started.',
      expect.stringMatching(/^Sandy ReviewJob job-1: API surface manifest finished in \d+ms\.$/),
      'Sandy ReviewJob job-1: Dependency preparation started.',
      expect.stringMatching(/^Sandy ReviewJob job-1: Dependency preparation finished in \d+ms\.$/),
      'Full project test suite deferred to CI; reviewers may run focused verification.',
      'Sandy ReviewJob job-1: Selected Agent order: "logic" -> "security".',
      'Sandy ReviewJob job-1: Execution mode: serial (maximum 1 Agents).',
      'Sandy ReviewJob job-1: Agent "logic" started.',
      'Sandy ReviewJob job-1: Agent "logic" completed in 100ms (1 finding).',
      'Sandy ReviewJob job-1: Agent "security" started.',
      'Sandy ReviewJob job-1: Agent "security" failed in 50ms (runtime/unknown; error recorded on the AgentRun).',
      'Review execution: requested serial (maximum 1 Agent); effective serial (maximum 1 Agent).',
      'Sandy ReviewJob job-1: Synthesis and posting started.',
      expect.stringMatching(/^Sandy ReviewJob job-1: Synthesis and posting finished in \d+ms\.$/),
    ]);
    expect(logs.join('\n')).not.toContain('untrusted');
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 400 }]);
    expect(poster.results[0]?.summary).toContain(
      'Full project test suite deferred to CI; reviewers may run focused verification.',
    );
  });

  it('qualifies a clean static review and uses a neutral check when dependency installation fails', async () => {
    const store = new FakeExecutionStore(makeContext());
    const poster = new FakePoster();
    const warnings: string[] = [];
    const statusLines: string[] = [];
    const completedChecks: Array<Parameters<ReviewStatusCheckReporter['complete']>[0]> = [];
    const agentInstalls: unknown[] = [];
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      statusChecks: {
        createInProgress: async () => ({ id: 1200 }),
        complete: async (input) => {
          completedChecks.push(input);
        },
      },
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: new FakeDiffInspector(42),
      runner: {
        runAgent: async ({ dependencyInstall }) => {
          agentInstalls.push(dependencyInstall);
          return runnerOutput(findingsOutput([]));
        },
        installDependencies: async () => {
          throw new Error('container failed to start');
        },
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
      logger: {
        warn: (message) => warnings.push(message),
        info: (message) => statusLines.push(message),
      },
    });

    await executor.executeClaimedJob('job-1');

    expect(agentInstalls).toEqual([{ status: 'failed', error: 'container failed to start' }]);
    expect(store.completed).toHaveLength(1);
    expect(store.failed).toEqual([]);
    expect(warnings.join('\n')).toContain('container failed to start');
    const testSummary =
      'Tests unavailable: dependency installation failed. Review used static analysis.';
    expect(poster.results[0]?.summary).toMatch(
      /^Tests unavailable: dependency installation failed\. Review used static analysis\./,
    );
    expect(poster.results[0]?.summary).toContain(
      'Dependency preparation failed: container failed to start',
    );
    expect(statusLines).toContain(testSummary);
    expect(completedChecks[0]).toMatchObject({
      conclusion: 'neutral',
      verdict: `Sandy completed review. ${testSummary.slice(0, -1)}`,
    });
  });

  it('runs selected Agents serially and records each Agent result', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    let activeAgents = 0;
    let peakAgents = 0;
    const runnerCalls: string[] = [];
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async ({ agent }) => {
          runnerCalls.push(agent.key);
          activeAgents += 1;
          peakAgents = Math.max(peakAgents, activeAgents);
          await new Promise((resolve) => setTimeout(resolve, 2));
          activeAgents -= 1;
          return runnerOutput(findingsOutput([agent.key === 'logic' ? finding : securityFinding]));
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await expect(withTimeout(executor.executeClaimedJob('job-1'), 250)).resolves.toEqual({
      failedAgentCount: 0,
    });

    expect(runnerCalls).toEqual(['logic', 'security']);
    expect(peakAgents).toBe(1);
    expect(store.recordedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reviewJobId: 'job-1',
          pullRequestId: 'pr-1',
          finding,
        }),
        expect.objectContaining({
          reviewJobId: 'job-1',
          pullRequestId: 'pr-1',
          finding: securityFinding,
        }),
      ]),
    );
    expect(store.agentRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agentKey: 'logic', status: 'completed', findingCount: 1 }),
        expect.objectContaining({ agentKey: 'security', status: 'completed', findingCount: 1 }),
      ]),
    );
    expect(poster.results).toHaveLength(1);
    expect(poster.results[0]?.findings).toEqual([
      { id: 'finding-1', archetypeId: 'archetype-1', finding },
      { id: 'finding-2', archetypeId: 'archetype-2', finding: securityFinding },
    ]);
    expect(poster.results[0]?.summary).toContain('Sandy review posted 2 findings.');
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 300 }]);
    expect(store.failed).toEqual([]);
  });

  it('dedupes cross-Agent Findings before persisting and posts one synthesized summary', async () => {
    const duplicateSecurityFinding: Finding = {
      ...finding,
      severity: 'P0',
      confidence: 5,
      agentKey: 'security',
      summary: 'Cache key ignores tenant id.',
      evidence: 'The security Agent found tenant-scoped input dropped from the key.',
      category: 'security',
    };
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async ({ agent }) => {
          if (agent.key === 'logic') {
            return runnerOutput(findingsOutput([finding], 'Logic saw the cache issue.'));
          }
          return runnerOutput(
            findingsOutput([duplicateSecurityFinding], 'Security saw the cache issue.'),
          );
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(store.recordedFindings).toEqual([
      expect.objectContaining({
        reviewJobId: 'job-1',
        pullRequestId: 'pr-1',
        finding: { ...duplicateSecurityFinding, alsoReportedBy: ['logic'] },
      }),
    ]);
    expect(store.confidenceScores).toEqual([{ jobId: 'job-1', confidenceScore: 0 }]);
    expect(poster.results).toHaveLength(1);
    expect(poster.results[0]?.findings).toEqual([
      {
        id: 'finding-1',
        archetypeId: 'archetype-1',
        finding: { ...duplicateSecurityFinding, alsoReportedBy: ['logic'] },
      },
    ]);
    expect(poster.results[0]?.summary).toContain(
      'Synthesized 2 raw findings into 1 posted finding.',
    );
  });

  it('persists suppressed Archetype Findings but filters them before posting', async () => {
    const unsuppressedFinding: Finding = {
      ...finding,
      anchor: { ...finding.anchor, lineStart: 13, lineEnd: 13 },
      summary: 'The endpoint accepts an untrusted redirect target.',
      category: 'security',
    };
    const store = new FakeExecutionStore(makeContext());
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner([0.7, 0.69]),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => runnerOutput(findingsOutput([finding, unsuppressedFinding])),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(store.recordedFindings).toEqual([
      expect.objectContaining({ finding }),
      expect.objectContaining({ finding: unsuppressedFinding }),
    ]);
    expect(poster.results).toHaveLength(1);
    expect(poster.results[0]?.findings).toEqual([
      { id: 'finding-2', archetypeId: 'archetype-2', finding: unsuppressedFinding },
    ]);
    expect(poster.results[0]?.summary).toContain('Sandy review posted 1 finding.');
    expect(poster.results[0]?.summary).toContain(unsuppressedFinding.summary);
    expect(poster.results[0]?.summary).not.toContain(finding.summary);
    expect(store.postedFindings).toEqual([{ findingId: 'finding-2', githubCommentId: 900 }]);
  });

  it('records a failed Agent run without blocking other Agents from posting findings', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster: new FakePoster(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async ({ agent }) => {
          if (agent.key === 'logic') {
            throw new Error('container exited with status 1');
          }
          return runnerOutput(findingsOutput([securityFinding]));
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(store.agentRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentKey: 'logic',
          status: 'failed',
          findingCount: 0,
          error: 'container exited with status 1',
        }),
        expect.objectContaining({
          agentKey: 'security',
          status: 'completed',
          findingCount: 1,
        }),
      ]),
    );
    expect(store.recordedFindings).toEqual([expect.objectContaining({ finding: securityFinding })]);
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 300 }]);
    expect(store.failed).toEqual([]);
  });

  it('gives every Agent the PR history and still reviews when history cannot load', async () => {
    const history = {
      body: 'Closes #12.',
      linkedIssues: [{ number: 12, title: 'Webhook deliveries are dropped on timeout' }],
      priorFindings: [],
    };
    const targets: unknown[] = [];
    const run = async (loadPullRequestHistory: () => Promise<typeof history>) => {
      const runner = new FakeRunner(findingsOutput([]));
      const poster = new FakePoster();
      const warnings: string[] = [];
      const executor = new ReviewExecutor({
        ...fixtureExecutorOptions,
        store: new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] })),
        cloneManager: new FakeCloneManager(),
        poster,
        archetypeAssigner: new FakeArchetypeAssigner(),
        diffInspector: new FakeDiffInspector(42),
        runner,
        resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
        resolveAgents: () => [logicAgent, securityAgent],
        pullRequestHistory: {
          loadPullRequestHistory: async (target) => {
            targets.push(target);
            return loadPullRequestHistory();
          },
        },
        logger: { info: () => {}, warn: (message: string) => warnings.push(message) },
      });
      await executor.executeClaimedJob('job-1');
      return { runner, poster, warnings };
    };

    const loaded = await run(async () => history);
    expect(loaded.runner.calls.map((call) => call.pullRequestHistory)).toEqual([history, history]);
    expect(targets).toHaveLength(1);

    const failed = await run(async () => {
      throw new Error('GitHub API 502');
    });
    expect(failed.runner.calls.map((call) => call.pullRequestHistory)).toEqual([
      undefined,
      undefined,
    ]);
    expect(failed.poster.results).toHaveLength(1);
    expect(failed.warnings).toContain(
      'PR history could not be loaded; Agents will review without earlier findings or the PR description.',
    );
  });

  it('posts an unscored, incomplete summary when a selected Agent fails', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async ({ agent }) => {
          if (agent.key === 'logic') {
            throw new Error('container exited with status 1');
          }
          return runnerOutput(findingsOutput([], 'Nothing to flag.'));
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await executor.executeClaimedJob('job-1');

    const summary = poster.results[0]?.summary ?? '';
    expect(summary).toContain('Confidence score: not scored (review incomplete)');
    expect(summary).toContain(
      'Review incomplete: 1 of 2 Agents failed (logic). Findings below come only from security.',
    );
    expect(summary).not.toContain('5/5');
    expect(summary).not.toContain('found no issues');
    expect(store.confidenceScores).toEqual([{ jobId: 'job-1', confidenceScore: null }]);
  });

  it('still posts a summary when every selected Agent fails', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => {
          throw new Error('container exited with status 1');
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(poster.results).toHaveLength(1);
    expect(poster.results[0]?.summary).toContain(
      'Review incomplete: 2 of 2 Agents failed (logic, security).',
    );
    expect(poster.results[0]?.findings).toEqual([]);
  });

  it('records timed_out when one Agent exceeds its execution cap', async () => {
    const store = new FakeExecutionStore(makeContext({ agentKeys: ['logic', 'security'] }));
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster: new FakePoster(),
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async ({ agent }) => {
          if (agent.key === 'logic') {
            return await new Promise<never>(() => {});
          }
          return runnerOutput(findingsOutput([]));
        },
      },
      resolveAgent: (_repo, agentKey) => (agentKey === 'logic' ? logicAgent : securityAgent),
      resolveAgents: () => [logicAgent, securityAgent],
      agentTimeoutMs: 5,
      now: nextNow([100, 110, 200, 210, 300]),
    });

    await expect(withTimeout(executor.executeClaimedJob('job-1'), 250)).resolves.toEqual({
      failedAgentCount: 1,
    });

    expect(store.agentRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentKey: 'logic',
          status: 'timed_out',
          findingCount: 0,
        }),
        expect.objectContaining({ agentKey: 'security', status: 'completed' }),
      ]),
    );
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 300 }]);
    expect(store.failed).toEqual([]);
  });

  it('builds, records, and injects the ApiSurfaceManifest for every Product Repo', async () => {
    const context = makeContext({
      productRepos: [
        {
          id: 'repo-1',
          owner: 'acme',
          name: 'widget',
          fullName: 'acme/widget',
          defaultBranch: 'main',
        },
        {
          id: 'repo-2',
          owner: 'acme',
          name: 'desktop',
          fullName: 'acme/desktop',
          defaultBranch: 'main',
        },
      ],
    });
    const store = new FakeExecutionStore(context);
    const cloneManager = new FakeCloneManager();
    cloneManager.defaultBranchShas.set('acme/desktop', 'def456');
    const poster = new FakePoster();
    let runnerInput: unknown;
    const manifestBuilds: unknown[] = [];
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async (input) => {
          runnerInput = input;
          return runnerOutput(findingsOutput([]));
        },
      },
      manifestBuilder: {
        buildManifest: async (productId, repoShas) => {
          manifestBuilds.push({ productId, repoShas });
          return {
            markdown: '# API Surface Manifest\n\n## acme/widget\n',
            structured: {
              productId,
              builtAt: 1234,
              repoShas: repoShas.map((repo) => ({ repo: repo.fullName, sha: repo.sha })),
              repos: [],
            },
          };
        },
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(cloneManager.ensured).toEqual([
      { owner: 'acme', name: 'widget', defaultBranch: 'main' },
      { owner: 'acme', name: 'desktop', defaultBranch: 'main' },
    ]);
    expect(cloneManager.defaultBranchResolutions).toEqual([
      { owner: 'acme', name: 'desktop', defaultBranch: 'main' },
    ]);
    expect(manifestBuilds).toEqual([
      {
        productId: 'product-1',
        repoShas: [
          expect.objectContaining({
            fullName: 'acme/widget',
            sha: 'abc123',
            worktreePath: '/tmp/worktree/acme/widget/job-1',
          }),
          expect.objectContaining({
            fullName: 'acme/desktop',
            sha: 'def456',
            worktreePath: '/tmp/worktree/acme/desktop/job-1',
          }),
        ],
      },
    ]);
    expect(store.recordedManifests).toEqual([
      {
        productId: 'product-1',
        repoShas: [
          { repo: 'acme/widget', sha: 'abc123' },
          { repo: 'acme/desktop', sha: 'def456' },
        ],
        markdown: '# API Surface Manifest\n\n## acme/widget\n',
        builtAt: 1234,
      },
    ]);
    expect(store.recordedSiblingShas).toEqual([
      {
        jobId: 'job-1',
        siblingShas: { 'acme/desktop': 'def456' },
      },
    ]);
    expect(runnerInput).toMatchObject({
      worktreePath: '/tmp/worktree/acme/widget/job-1',
      apiSurfaceManifest: '# API Surface Manifest\n\n## acme/widget\n',
      siblingWorktrees: [
        {
          repo: 'acme/desktop',
          sha: 'def456',
          hostPath: '/tmp/worktree/acme/desktop/job-1',
        },
      ],
    });
    expect(poster.results.map((result) => result.siblingShas)).toEqual([
      { 'acme/desktop': 'def456' },
    ]);
    expect(cloneManager.removed).toEqual(['acme/desktop@job-1', 'acme/widget@job-1']);
  });

  it('records a failed Agent run when Agent output is malformed', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => runnerOutput('<findings>[]</findings>', agentRunUsage),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(poster.results).toEqual([
      expect.objectContaining({
        findings: [],
        summary: expect.stringContaining('Review incomplete: 1 of 1 Agents failed (logic).'),
      }),
    ]);
    expect(store.agentRuns[0]).toMatchObject({
      reviewJobId: 'job-1',
      agentKey: 'logic',
      status: 'failed',
      startedAt: 100,
      finishedAt: 200,
      findingCount: 0,
    });
    expect(store.agentRuns[0]).toMatchObject({
      error: expect.stringContaining('FindingsPayload must be an object'),
      usage: agentRunUsage,
    });
    expect(poster.results[0]?.summary).toContain(
      '| logic | opus | Standard | 33 | 33 | 44 | unavailable |',
    );
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 300 }]);
    expect(store.failed).toEqual([]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });

  it('leaves the Review incomplete when an Agent declines to review the diff', async () => {
    const store = new FakeExecutionStore(makeContext());
    const poster = new FakePoster();
    const declined = {
      reviewed: false,
      summary: 'I cannot perform this review.',
      crossRepoSearch: { status: 'skipped', trigger: 'none', rationale: 'Not searched.' },
      findings: [],
    };
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager: new FakeCloneManager(),
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () =>
          runnerOutput(`<findings>${JSON.stringify(declined)}</findings>`, agentRunUsage),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(poster.results[0]?.summary).toContain(
      'Review incomplete: 1 of 1 Agents failed (logic).',
    );
    expect(poster.results[0]?.summary).toContain('not scored (review incomplete)');
    expect(store.agentRuns[0]).toMatchObject({
      agentKey: 'logic',
      status: 'failed',
      error: expect.stringContaining('did not review the diff: I cannot perform this review.'),
      usage: agentRunUsage,
    });
  });

  it('marks the job failed when persistence fails after a successful Agent run', async () => {
    const store = new FakeExecutionStore(makeContext());
    store.recordSynthesizedReview = async () => {
      throw new Error('Convex write failed');
    };
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => runnerOutput(findingsOutput([finding], 'One issue.')),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(store.agentRuns).toEqual([
      {
        reviewJobId: 'job-1',
        agentKey: 'logic',
        status: 'completed',
        startedAt: 100,
        finishedAt: 200,
        findingCount: 1,
        crossRepoSearch: skippedCrossRepoSearch,
      },
    ]);
    expect(poster.results).toEqual([]);
    expect(store.completed).toEqual([]);
    expect(store.failed).toEqual([
      { jobId: 'job-1', finishedAt: 300, error: 'Convex write failed' },
    ]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });

  it('declines oversized diffs without creating a worktree or running an Agent', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 5001 },
      runner: {
        runAgent: async () => {
          throw new Error('should not run');
        },
      },
      resolveAgent: () => logicAgent,
      maxChangedLines: 5000,
      now: nextNow([100]),
    });

    await executor.executeClaimedJob('job-1');

    expect(cloneManager.created).toEqual([]);
    expect(poster.scopeDeclines).toEqual([{ changedLines: 5001, maxChangedLines: 5000 }]);
    expect(store.agentRuns).toEqual([]);
    expect(store.completed).toEqual([{ jobId: 'job-1', finishedAt: 100 }]);
    expect(store.failed).toEqual([]);
  });

  it('aborts a superseded in-flight Agent, removes the worktree, and posts nothing', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const cancellations = new AbortController();
    const runnerStarted = deferred<void>();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      signal: cancellations.signal,
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async ({ signal }) =>
          new Promise<never>((_resolve, reject) => {
            runnerStarted.resolve();
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    const execution = executor.executeClaimedJob('job-1');
    await runnerStarted.promise;
    cancellations.abort(new ReviewSupersededError('job-1'));
    await execution;

    expect(poster.results).toEqual([]);
    expect(poster.scopeDeclines).toEqual([]);
    expect(store.recordedFindings).toEqual([]);
    expect(store.agentRuns).toEqual([]);
    expect(store.completed).toEqual([]);
    expect(store.failed).toEqual([]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });

  it('checks job status before posting so stale findings are not commented', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => {
          store.status = 'superseded';
          return runnerOutput(findingsOutput([finding], 'One issue.'));
        },
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(store.recordedFindings).toEqual([]);
    expect(poster.results).toEqual([]);
    expect(store.completed).toEqual([]);
    expect(store.failed).toEqual([]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });

  it('honors cancellation that arrives during the final stale-result check before posting', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const cancellations = new AbortController();
    let statusChecks = 0;
    store.getReviewJobStatus = async () => {
      statusChecks += 1;
      if (statusChecks === 4) {
        cancellations.abort(new ReviewSupersededError('job-1'));
      }
      return store.status;
    };
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      signal: cancellations.signal,
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => runnerOutput(findingsOutput([finding], 'One issue.')),
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(poster.results).toEqual([]);
    expect(store.postedFindings).toEqual([]);
    expect(store.completed).toEqual([]);
    expect(store.failed).toEqual([]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });

  it('does not start an Agent when superseded after creating the worktree', async () => {
    const store = new FakeExecutionStore(makeContext());
    const cloneManager = new FakeCloneManager();
    const poster = new FakePoster();
    const cancellations = new AbortController();
    const originalCreateWorktree = cloneManager.createWorktree.bind(cloneManager);
    cloneManager.createWorktree = async (repo, request) => {
      const worktree = await originalCreateWorktree(repo, request);
      cancellations.abort(new ReviewSupersededError('job-1'));
      return worktree;
    };
    let runnerCalls = 0;
    const executor = new ReviewExecutor({
      ...fixtureExecutorOptions,
      store,
      cloneManager,
      poster,
      archetypeAssigner: new FakeArchetypeAssigner(),
      signal: cancellations.signal,
      diffInspector: { changedLineCount: async () => 42 },
      runner: {
        runAgent: async () => {
          runnerCalls += 1;
          return runnerOutput(findingsOutput([]));
        },
      },
      resolveAgent: () => logicAgent,
      now: nextNow([100, 200, 300]),
    });

    await executor.executeClaimedJob('job-1');

    expect(runnerCalls).toBe(0);
    expect(poster.results).toEqual([]);
    expect(store.recordedFindings).toEqual([]);
    expect(store.completed).toEqual([]);
    expect(store.failed).toEqual([]);
    expect(cloneManager.removed).toEqual(['acme/widget@job-1']);
  });
});
