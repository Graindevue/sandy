import type {
  AgentDefinition,
  AgentRunStatus,
  AgentRunUsage,
  ApiSurfaceManifestBuildResult,
  ApiSurfaceRepoInput,
  Confidence,
  CrossRepoSearchRationale,
  Finding,
  FindingsPayload,
  ReviewJobStatus,
  SiblingShas,
} from '@sandy/shared-types';
import { EMPTY_REVIEW_BOT_CONTEXT, type ReviewBotContext } from '../config/review-bot-context.js';
import {
  type AgentReviewOutput,
  synthesizeAgentOutputs,
  synthesizePostableReview,
} from '../synthesizer/synthesizer.js';
import { type AgentSelectionRepo, selectAgentsForReview } from './agent-selector.js';
import type {
  AgentRunResult,
  RunnerPullRequest,
  RunnerSiblingWorktree,
} from './codex-exec-runner.js';
import type { DependencyDownloadCacheMetrics } from './dependency-download-cache.js';
import type { DependencyInstallResult } from './dependency-install.js';
import { parseFindingsPayload, ReviewNotPerformedError } from './findings-parser.js';
import type {
  PostedReviewResult,
  PostedSummaryComment,
  PostReviewResultInput,
  PostScopeDeclinedInput,
  PullRequestTarget,
} from './poster.js';
import { preparationDiagnostic, preparationDiagnosticMarkdown } from './preparation-diagnostics.js';
import type { PullRequestHistory, PullRequestHistorySource } from './pull-request-history.js';
import {
  AgentRunError,
  agentRunFailure,
  isReviewSupersededError,
  ReviewSupersededError,
} from './review-errors.js';
import type {
  ArchetypeAssignedFinding,
  PersistedFinding,
  PostableFinding,
} from './review-findings.js';
import {
  type CompleteReviewStatusCheckRunInput,
  completedReviewStatusCheckOutcome,
  REVIEW_STATUS_CHECK_OUTCOMES,
  type ReviewStatusCheckLogger,
  type ReviewStatusCheckReporter,
  type ReviewStatusCheckRun,
  reviewFailedOutcome,
  startReviewStatusCheck,
} from './review-status-check.js';
import { buildReviewUsageSummary } from './review-usage.js';
import {
  materializeReviewWorkspace,
  type ProductRepoForReview,
  type RepoForWorktree,
  type ReviewCloneManager,
  type ReviewWorktree,
} from './review-workspace.js';

export type {
  ProductRepoForReview,
  RepoForWorktree,
  ReviewCloneManager,
  ReviewWorktree,
  WorktreeRequest,
} from './review-workspace.js';

export interface ReviewJobContext {
  job: {
    id: string;
    pullRequestId: string;
    repoId: string;
    headSha: string;
    agentKeys: string[];
    confidenceScore: Confidence;
    agentRuns: string[];
    checkRunId?: number;
  };
  repo: {
    id: string;
    owner: string;
    name: string;
    defaultBranch: string;
  };
  product: {
    id: string;
    slug: string;
    name: string;
    repos: ProductRepoForReview[];
  };
  pullRequest: {
    id: string;
    number: number;
    headSha: string;
    baseRef: string;
    title: string;
    url: string;
    /** Exact diff base commit; defaults to the fetched `origin/<baseRef>` tip. */
    baseSha?: string;
    /** Local branch reviewed before it has a pull request; `number` and `url` are placeholders. */
    localBranch?: string;
  };
}

export interface RecordSynthesizedReviewInput {
  reviewJobId: string;
  pullRequestId: string;
  /** `null` for an incomplete Review, which is not scored. */
  confidenceScore: Confidence | null;
  findings: readonly Finding[];
}

type FailedAgentRunStatus = Extract<AgentRunStatus, 'failed' | 'timed_out'>;

interface RecordAgentRunBaseInput {
  reviewJobId: string;
  agentKey: string;
  startedAt: number;
  finishedAt: number;
  usage?: AgentRunUsage;
}

export type RecordAgentRunInput =
  | (RecordAgentRunBaseInput & {
      status: 'completed';
      findingCount: number;
      crossRepoSearch: CrossRepoSearchRationale;
      error?: never;
    })
  | (RecordAgentRunBaseInput & {
      status: FailedAgentRunStatus;
      findingCount: 0;
      error: string;
      crossRepoSearch?: never;
    });

export interface ReviewExecutionStore {
  getReviewJobContext(jobId: string): Promise<ReviewJobContext | null>;
  getReviewJobStatus(jobId: string): Promise<ReviewJobStatus | null>;
  recordApiSurfaceManifest(input: {
    productId: string;
    repoShas: { repo: string; sha: string }[];
    markdown: string;
    builtAt: number;
  }): Promise<void>;
  recordSiblingShas(jobId: string, siblingShas: SiblingShas): Promise<void>;
  recordSynthesizedReview(input: RecordSynthesizedReviewInput): Promise<PersistedFinding[]>;
  markFindingPosted(findingId: string, githubCommentId: number): Promise<void>;
  recordAgentRun(input: RecordAgentRunInput): Promise<void>;
  setReviewCheckRunId(jobId: string, checkRunId: number): Promise<void>;
  markCompleted(jobId: string, finishedAt: number): Promise<boolean>;
  markFailed(jobId: string, finishedAt: number, error: string): Promise<boolean>;
}

export interface ReviewDiffInspector {
  changedLineCount(target: PullRequestTarget, ignorePatterns?: readonly string[]): Promise<number>;
  changedPaths?(target: PullRequestTarget): Promise<string[]>;
}

export interface ReviewAgentRunner {
  openReview?(input: {
    worktreePath: string;
    siblingWorktrees?: readonly RunnerSiblingWorktree[];
    privateWorkspacePaths?: readonly string[];
    maxConcurrency: number;
    signal?: AbortSignal;
  }): Promise<ReviewAgentRuntime>;
  runAgent(input: {
    agent: AgentDefinition;
    worktreePath: string;
    pullRequest: RunnerPullRequest;
    apiSurfaceManifest?: string;
    siblingWorktrees?: readonly RunnerSiblingWorktree[];
    botConfig?: ReviewBotContext;
    dependencyInstall?: DependencyInstallResult;
    pullRequestHistory?: PullRequestHistory;
    instructions?: string;
    signal?: AbortSignal;
  }): Promise<AgentRunResult>;
  /**
   * Install the reviewed Repo's dependencies into the PR worktree, once per
   * Review and before the Agent fan-out. Optional: runners without sandbox
   * install support skip the step and Agents see no toolchain context.
   */
  installDependencies?(input: {
    worktreePath: string;
    cacheKey?: string;
    signal?: AbortSignal;
  }): Promise<DependencyInstallResult>;
}

export interface ReviewAgentRuntime {
  mode: 'serial' | 'parallel';
  maxConcurrency: number;
  runAgent(input: Parameters<ReviewAgentRunner['runAgent']>[0]): Promise<AgentRunResult>;
  /** Request native managed-auth refresh before any Agent admission; callers verify rotation. */
  refreshAuthentication?(): Promise<void>;
  /** Aborted only for a fatal runtime failure; completed results remain usable. */
  failureSignal?: AbortSignal;
  /** Stop all child activity and drain final events before resolving. */
  close(): Promise<void>;
}

type ReviewAgentRunInput = Parameters<ReviewAgentRunner['runAgent']>[0];
type AgentExecutionOutcome =
  | {
      status: 'completed';
      startedAt: number;
      finishedAt: number;
      payload: FindingsPayload;
      usage?: AgentRunUsage;
    }
  | {
      status: FailedAgentRunStatus;
      startedAt: number;
      finishedAt: number;
      error: string;
      /** Log-safe failure class: protocol enums only, never reviewed output. */
      failureClass: string;
      usage?: AgentRunUsage;
    };

type SelectedAgentReviewResult = (
  | { status: 'completed'; output: AgentReviewOutput }
  | { status: 'failed'; agentKey: string }
) & { usage?: AgentRunUsage };

interface SelectedAgentReviewResults {
  outputs: AgentReviewOutput[];
  failedAgentCount: number;
  failedAgentKeys: string[];
  selectedAgentCount: number;
  executionSummary: string;
  usageSummary: string;
  workspaceReleaseError?: string;
  teardownError?: unknown;
}

function agentRunRecordInput(
  reviewJobId: string,
  agentKey: string,
  outcome: AgentExecutionOutcome,
): RecordAgentRunInput {
  const base = {
    reviewJobId,
    agentKey,
    startedAt: outcome.startedAt,
    finishedAt: outcome.finishedAt,
    ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
  };
  if (outcome.status !== 'completed') {
    return {
      ...base,
      status: outcome.status,
      findingCount: 0,
      error: outcome.error,
    };
  }
  return {
    ...base,
    status: 'completed',
    findingCount: outcome.payload.findings.length,
    crossRepoSearch: outcome.payload.crossRepoSearch,
  };
}

interface AgentWorkspace {
  prWorktree: ReviewWorktree;
  siblingWorktrees: readonly RunnerSiblingWorktree[];
  siblingShas: SiblingShas;
}

interface AgentExecutionInput {
  context: ReviewJobContext;
  agent: AgentDefinition;
  workspace: AgentWorkspace;
  manifest: ApiSurfaceManifestBuildResult | undefined;
  reviewBotConfig: ReviewBotContext;
  dependencyInstall: DependencyInstallResult | undefined;
  pullRequestHistory: PullRequestHistory | undefined;
  cancellationSignal: AbortSignal | undefined;
  runtime?: ReviewAgentRuntime;
}

export interface ReviewPoster {
  postReviewResult(input: PostReviewResultInput): Promise<PostedReviewResult>;
  postScopeDeclined(input: PostScopeDeclinedInput): Promise<PostedSummaryComment>;
}

export interface ReviewArchetypeAssigner {
  assignArchetypes(findings: readonly PersistedFinding[]): Promise<ArchetypeAssignedFinding[]>;
}

export interface ReviewManifestBuilder {
  buildManifest(
    productId: string,
    repoShas: readonly ApiSurfaceRepoInput[],
  ): Promise<ApiSurfaceManifestBuildResult>;
}

export interface ResolveReviewBotConfigInput {
  context: ReviewJobContext;
  repo: RepoForWorktree;
  worktreePath?: string;
  repoSources?: readonly ApiSurfaceRepoInput[];
}

export interface ReviewExecutorOptions {
  store: ReviewExecutionStore;
  cloneManager: ReviewCloneManager;
  diffInspector: ReviewDiffInspector;
  runner: ReviewAgentRunner;
  poster: ReviewPoster;
  statusChecks?: ReviewStatusCheckReporter;
  pullRequestHistory?: PullRequestHistorySource;
  archetypeAssigner: ReviewArchetypeAssigner;
  resolveAgent(repo: RepoForWorktree, agentKey: string): AgentDefinition | null;
  resolveAgents?: (repo: RepoForWorktree) => readonly AgentDefinition[];
  manifestBuilder?: ReviewManifestBuilder;
  resolveReviewBotConfig?: (input: ResolveReviewBotConfigInput) => Promise<ReviewBotContext>;
  signal?: AbortSignal;
  maxChangedLines?: number;
  agentTimeoutMs?: number;
  maxAgentConcurrency?: number;
  fastMode?: boolean;
  /** Requester focus passed to every Agent; it cannot override the review contracts. */
  instructions?: string;
  now?: () => number;
  logger?: ReviewStatusCheckLogger;
  /** Defaults to a PR Review's: its ReviewJob, and a final phase that posts on the PR. */
  progressLabels?: ReviewProgressLabels;
}

export interface ReviewProgressLabels {
  /** Precedes the id in progress logs, as in `Sandy ReviewJob <id>: Agent "logic" started.` */
  run: string;
  /** Names the phase that synthesizes the Agents' Findings and records the result. */
  synthesis: string;
}

const PR_REVIEW_PROGRESS_LABELS: ReviewProgressLabels = {
  run: 'Sandy ReviewJob',
  synthesis: 'Synthesis and posting',
};

const DEFAULT_MAX_CHANGED_LINES = 5000;
// 10 minutes: now that the sandbox has node_modules, Agents execute real
// test suites and type-checks; the heaviest Agent (logic) ran 4 scoped
// vitest suites + a cross-package type-check and could not fit 5 minutes.
// Reviews are manual-only (ADR 0017), so wall-clock is worth a complete run
// — a timeout discards the Agent's entire work product.
const DEFAULT_AGENT_TIMEOUT_MS = 10 * 60 * 1000;

export class ReviewExecutor {
  readonly #store: ReviewExecutionStore;
  readonly #cloneManager: ReviewCloneManager;
  readonly #diffInspector: ReviewDiffInspector;
  readonly #runner: ReviewAgentRunner;
  readonly #poster: ReviewPoster;
  readonly #statusChecks: ReviewStatusCheckReporter | null;
  readonly #pullRequestHistory: PullRequestHistorySource | null;
  readonly #archetypeAssigner: ReviewArchetypeAssigner;
  readonly #resolveAgent: (repo: RepoForWorktree, agentKey: string) => AgentDefinition | null;
  readonly #resolveAgents: ((repo: RepoForWorktree) => readonly AgentDefinition[]) | null;
  readonly #manifestBuilder: ReviewManifestBuilder | null;
  readonly #resolveReviewBotConfig: (
    input: ResolveReviewBotConfigInput,
  ) => Promise<ReviewBotContext>;
  readonly #signal: AbortSignal | undefined;
  readonly #maxChangedLines: number;
  readonly #agentTimeoutMs: number;
  readonly #maxAgentConcurrency: number;
  readonly #fastMode: boolean;
  readonly #instructions: string | undefined;
  readonly #now: () => number;
  readonly #logger: ReviewStatusCheckLogger;
  readonly #progressLabels: ReviewProgressLabels;

  constructor(options: ReviewExecutorOptions) {
    this.#store = options.store;
    this.#cloneManager = options.cloneManager;
    this.#diffInspector = options.diffInspector;
    this.#runner = options.runner;
    this.#poster = options.poster;
    this.#statusChecks = options.statusChecks ?? null;
    this.#pullRequestHistory = options.pullRequestHistory ?? null;
    this.#archetypeAssigner = options.archetypeAssigner;
    this.#resolveAgent = options.resolveAgent;
    this.#resolveAgents = options.resolveAgents ?? null;
    this.#manifestBuilder = options.manifestBuilder ?? null;
    this.#resolveReviewBotConfig = options.resolveReviewBotConfig ?? resolveEmptyReviewBotContext;
    this.#signal = options.signal;
    this.#maxChangedLines = options.maxChangedLines ?? DEFAULT_MAX_CHANGED_LINES;
    this.#agentTimeoutMs = options.agentTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
    this.#maxAgentConcurrency = options.maxAgentConcurrency ?? 1;
    this.#fastMode = options.fastMode ?? false;
    this.#instructions = options.instructions?.trim() || undefined;
    if (!Number.isSafeInteger(this.#maxAgentConcurrency) || this.#maxAgentConcurrency < 1) {
      throw new Error('Maximum Agent concurrency must be a positive safe integer');
    }
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger ?? console;
    this.#progressLabels = options.progressLabels ?? PR_REVIEW_PROGRESS_LABELS;
  }

  async executeClaimedJob(jobId: string): Promise<{ failedAgentCount: number }> {
    let failedAgentCount = 0;
    let statusCheck: ReviewStatusCheckRun | null = null;
    const worktrees: ReviewWorktree[] = [];
    const cancellationSignal = this.#signal;

    try {
      cancellationSignal?.throwIfAborted();
      const context = await this.#requiredContext(jobId);
      const repo = repoForWorktree(context);
      const target = pullRequestTarget(context);
      statusCheck = await startReviewStatusCheck({
        context,
        reporter: this.#statusChecks,
        store: this.#store,
        now: this.#now,
        logger: this.#logger,
      });
      const preflightBotConfig = await this.#resolveReviewBotConfig({ context, repo });
      const changedLines = await this.#diffInspector.changedLineCount(
        target,
        preflightBotConfig.ignorePatterns,
      );
      await this.#throwIfCancelledOrSuperseded(jobId, cancellationSignal);

      if (changedLines > this.#maxChangedLines) {
        await this.#throwIfCancelledOrSuperseded(jobId, cancellationSignal);
        const summaryComment = await this.#completeScopeDecline(
          jobId,
          target,
          changedLines,
          cancellationSignal,
        );
        await statusCheck.complete({
          outcome: REVIEW_STATUS_CHECK_OUTCOMES.scopeDeclined,
          summaryComment,
        });
        return { failedAgentCount };
      }

      const workspace = await this.#runPhase(jobId, 'Workspace preparation', () =>
        materializeReviewWorkspace(this.#cloneManager, context),
      );
      worktrees.push(...workspace.worktrees);
      await this.#store.recordSiblingShas(jobId, workspace.siblingShas);
      await this.#throwIfCancelledOrSuperseded(jobId, cancellationSignal);
      // Capture all host-side context and Agent selection before running any
      // reviewed scripts. Scripts may replace the checkout's files/directories;
      // the context must remain tied to the pinned source, never those writes.
      const pullRequestHistoryLoad = this.#loadPullRequestHistory(context);
      const [manifestSettled, botConfigSettled] = await Promise.allSettled([
        this.#manifestBuilder === null
          ? Promise.resolve(undefined)
          : this.#runPhase(jobId, 'API surface manifest', () =>
              this.#buildAndRecordManifest(context, workspace.manifestRepos),
            ),
        this.#resolveReviewBotConfig({
          context,
          repo,
          worktreePath: workspace.prWorktree.path,
          repoSources: workspace.manifestRepos,
        }),
      ]);
      if (manifestSettled.status === 'rejected') {
        throw manifestSettled.reason;
      }
      if (botConfigSettled.status === 'rejected') {
        throw botConfigSettled.reason;
      }
      const manifest = manifestSettled.value;
      const reviewBotConfig = botConfigSettled.value;
      const agents = await this.#selectAgents(
        context,
        repo,
        workspace.manifestRepos,
        reviewBotConfig,
      );
      await this.#throwIfCancelledOrSuperseded(jobId, cancellationSignal);
      const dependencyInstall =
        this.#runner.installDependencies === undefined
          ? undefined
          : await this.#runPhase(jobId, 'Dependency preparation', () =>
              this.#installWorkspaceDependencies(
                workspace.prWorktree.path,
                `${context.repo.owner}/${context.repo.name}`,
                cancellationSignal,
              ),
            );
      const testSummary = reviewTestSummary(dependencyInstall);
      this.#logger.info?.(testSummary);
      if (
        dependencyInstall?.status === 'installed' &&
        dependencyInstall.testStatus === 'failed' &&
        dependencyInstall.testResult !== undefined
      ) {
        const diagnostics = dependencyInstall.testResult;
        this.#logger.info?.(
          `Project test diagnostics:\n${
            diagnostics.length <= 4000
              ? diagnostics
              : `${diagnostics.slice(0, 2000)}\n... [output truncated] ...\n${diagnostics.slice(-2000)}`
          }`,
        );
      }
      await this.#throwIfCancelledOrSuperseded(jobId, cancellationSignal);
      this.#logProgress(
        jobId,
        `Selected Agent order: ${agents.map((agent) => JSON.stringify(agent.key)).join(' -> ') || 'none'}.`,
      );
      const agentResults = await this.#runSelectedAgents({
        context,
        agents,
        workspace,
        manifest,
        reviewBotConfig,
        dependencyInstall,
        pullRequestHistory: await pullRequestHistoryLoad,
        cancellationSignal,
        worktrees,
      });
      failedAgentCount = agentResults.failedAgentCount;
      const preparationSummary = `${testSummary}\n\n${reviewDependencySummary(dependencyInstall)}\n\n${agentResults.executionSummary}\n\n${agentResults.usageSummary}`;
      this.#logger.info?.(agentResults.executionSummary);
      const reliabilityWarnings: string[] = [];
      if (agentResults.teardownError !== undefined)
        reliabilityWarnings.push(
          'Review runtime shutdown failed. Successful findings are retained; this Review did not finish reliably.',
        );
      if (agentResults.workspaceReleaseError !== undefined)
        reliabilityWarnings.push(
          `Review workspace cleanup failed: ${preparationDiagnosticMarkdown(agentResults.workspaceReleaseError)}. Successful findings are retained; this Review did not finish reliably.`,
        );
      let postedReview: PostedReviewResult | null = null;
      // Post whenever an Agent was selected, so a failed run is still answered on the PR.
      if (agentResults.outputs.length > 0 || agentResults.failedAgentKeys.length > 0) {
        postedReview = await this.#runPhase(jobId, this.#progressLabels.synthesis, () =>
          this.#synthesizePersistAndPostReview({
            context,
            target,
            agentOutputs: agentResults.outputs,
            failedAgentKeys: agentResults.failedAgentKeys,
            changedLineCount: changedLines,
            siblingShas: workspace.siblingShas,
            cancellationSignal,
            testSummary: [...reliabilityWarnings, preparationSummary].join('\n\n'),
            checkRunUrl: statusCheck?.url ?? null,
          }),
        );
      }

      await this.#throwIfCancelledOrSuperseded(jobId, cancellationSignal);
      if (agentResults.teardownError !== undefined) {
        throw new Error(
          `Review runtime shutdown failed: ${describeError(agentResults.teardownError)}`,
        );
      }
      if (agentResults.workspaceReleaseError !== undefined)
        throw new Error(`Review workspace cleanup failed: ${agentResults.workspaceReleaseError}`);
      await this.#markCompletedOrThrowIfSuperseded(jobId, cancellationSignal);
      const outcome = completedReviewStatusCheckOutcome({
        selectedAgentCount: agentResults.selectedAgentCount,
        failedAgentCount: agentResults.failedAgentCount,
        postedFindingCount: postedReview?.postedFindings.length ?? 0,
      });
      // A deferred full suite is the normal focused-review path, not a degraded run;
      // only a failed or missing test run keeps a clean Review short of success.
      if (
        outcome.conclusion === 'success' &&
        !(
          dependencyInstall?.status === 'installed' &&
          (dependencyInstall.testStatus === 'passed' || dependencyInstall.testStatus === 'deferred')
        )
      ) {
        outcome.conclusion = 'neutral';
        outcome.verdict = 'Sandy completed review';
      }
      outcome.verdict += `. ${testSummary.replace(/\.$/, '')}`;
      const statusCheckCompletion: CompleteReviewStatusCheckRunInput = { outcome };
      if (postedReview !== null) {
        statusCheckCompletion.summaryComment = postedReview.summaryComment;
      }
      await statusCheck.complete(statusCheckCompletion);
    } catch (error) {
      if (isReviewSupersededError(error)) {
        await statusCheck?.complete({ outcome: REVIEW_STATUS_CHECK_OUTCOMES.superseded });
        return { failedAgentCount };
      }
      const message = describeError(error);
      const markedFailed = await this.#store.markFailed(jobId, this.#now(), message);
      if (!markedFailed && (await this.#reviewWasSuperseded(jobId, cancellationSignal))) {
        await statusCheck?.complete({ outcome: REVIEW_STATUS_CHECK_OUTCOMES.superseded });
        return { failedAgentCount };
      }
      await statusCheck?.complete({ outcome: reviewFailedOutcome(error) });
    } finally {
      for (const worktree of worktrees.reverse()) {
        await this.#cloneManager.removeWorktree(worktree);
      }
    }
    return { failedAgentCount };
  }

  #logProgress(jobId: string, message: string): void {
    this.#logger.info?.(`${this.#progressLabels.run} ${jobId}: ${message}`);
  }

  async #runPhase<T>(jobId: string, phase: string, run: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    this.#logProgress(jobId, `${phase} started.`);
    try {
      const result = await run();
      this.#logProgress(
        jobId,
        `${phase} finished in ${Math.round(performance.now() - startedAt)}ms.`,
      );
      return result;
    } catch (error) {
      this.#logProgress(
        jobId,
        `${phase} failed after ${Math.round(performance.now() - startedAt)}ms.`,
      );
      throw error;
    }
  }

  async #selectAgents(
    context: ReviewJobContext,
    repo: RepoForWorktree,
    manifestRepos: readonly ApiSurfaceRepoInput[],
    reviewBotConfig: ReviewBotContext,
  ): Promise<AgentDefinition[]> {
    const candidates =
      this.#resolveAgents === null
        ? context.job.agentKeys.map((agentKey) => this.#requiredAgent(repo, agentKey))
        : this.#resolveAgents(repo);

    return await selectAgentsForReview({
      agents: candidates.map((agent) => ({ ...agent, fastMode: this.#fastMode })),
      reviewRepoFullName: `${context.repo.owner}/${context.repo.name}`,
      ...(this.#diffInspector.changedPaths === undefined
        ? {}
        : {
            changedPaths: await this.#diffInspector.changedPaths(pullRequestTarget(context)),
          }),
      productRepos: manifestRepos.map((manifestRepo) =>
        agentSelectionRepo(manifestRepo, reviewBotConfig),
      ),
    });
  }

  /**
   * Run the once-per-Review dependency install when the runner supports it.
   * Install failures degrade the Review to static analysis — loudly, via the
   * warn log here and the toolchain banner in every Agent prompt — instead of
   * failing it. Only abort/supersede propagates as a throw.
   */
  async #installWorkspaceDependencies(
    worktreePath: string,
    cacheKey: string,
    signal: AbortSignal | undefined,
  ): Promise<DependencyInstallResult | undefined> {
    const install = this.#runner.installDependencies;
    if (install === undefined) {
      return undefined;
    }

    let result: DependencyInstallResult;
    try {
      result = await install.call(this.#runner, {
        worktreePath,
        cacheKey,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      if (isReviewSupersededError(error) || signal?.aborted === true) {
        throw error;
      }
      result = { status: 'failed', error: describeError(error) };
    }
    if (result.status === 'failed') {
      this.#logger.warn(
        `Review dependency install failed; Agents will review statically: ${result.error}`,
      );
    }
    return result;
  }

  async #runSelectedAgents(input: {
    context: ReviewJobContext;
    agents: readonly AgentDefinition[];
    workspace: AgentWorkspace;
    manifest: ApiSurfaceManifestBuildResult | undefined;
    reviewBotConfig: ReviewBotContext;
    dependencyInstall: DependencyInstallResult | undefined;
    pullRequestHistory: PullRequestHistory | undefined;
    cancellationSignal: AbortSignal | undefined;
    worktrees: ReviewWorktree[];
  }): Promise<SelectedAgentReviewResults> {
    const cancellation = new AbortController();
    const signal =
      input.cancellationSignal === undefined
        ? cancellation.signal
        : AbortSignal.any([input.cancellationSignal, cancellation.signal]);
    const results: SelectedAgentReviewResult[] = [];
    const privateWorkspaces = new Map<number, ReviewWorktree>();
    const stagedWorkspaces =
      this.#cloneManager.reserveAgentWorkspace !== undefined &&
      this.#cloneManager.populateAgentWorkspace !== undefined &&
      this.#cloneManager.releaseAgentWorkspace !== undefined;
    const populated = new Set<number>();
    let workspaceReleaseError: string | undefined;
    const releaseWorkspace = async (
      index: number,
      agent: AgentDefinition,
      worktree: ReviewWorktree,
    ) => {
      try {
        await this.#cloneManager.releaseAgentWorkspace?.(worktree);
        populated.delete(index);
        return true;
      } catch (error) {
        const diagnostic = `Agent ${JSON.stringify(agent.key)} workspace release failed: ${preparationDiagnostic(error)}`;
        workspaceReleaseError ??= diagnostic;
        this.#logger.warn(`${this.#progressLabels.run} ${input.context.job.id}: ${diagnostic}`);
        return false;
      }
    };
    let maxConcurrency = this.#maxAgentConcurrency;
    let fallbackReason: string | undefined;
    let storageSummary = '';
    if (
      maxConcurrency > 1 &&
      this.#runner.openReview !== undefined &&
      this.#cloneManager.materializeAgentWorkspace !== undefined &&
      this.#cloneManager.checkAgentWorkspaceCapacity !== undefined
    ) {
      try {
        const capacity = await this.#cloneManager.checkAgentWorkspaceCapacity(
          input.workspace.prWorktree,
          Math.max(
            1,
            stagedWorkspaces ? Math.min(maxConcurrency, input.agents.length) : input.agents.length,
          ),
        );
        const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(2);
        const resident = stagedWorkspaces
          ? Math.min(maxConcurrency, input.agents.length)
          : input.agents.length;
        storageSummary = `Requested private workspace storage budget: ${capacity.layered ? `${resident} overlay layers over the read-only seed` : `${resident} resident copies of ${gib(capacity.seedBytes)} GiB`}; ${gib(capacity.requiredBytes)} GiB required including ${gib(capacity.reserveBytes)} GiB build reserve; ${gib(capacity.availableBytes)} GiB available.`;
        this.#logProgress(input.context.job.id, storageSummary);
        if (!capacity.fits) {
          const affordable = Math.floor(capacity.availableBytes / (capacity.seedBytes + 1024 ** 3));
          maxConcurrency =
            stagedWorkspaces && affordable >= 2 ? Math.min(maxConcurrency, affordable) : 1;
          fallbackReason =
            maxConcurrency === 1
              ? 'insufficient disk capacity for private workspaces and build reserve'
              : `disk capacity reduced parallel concurrency to ${maxConcurrency}; ${((maxConcurrency * (capacity.seedBytes + 1024 ** 3)) / 1024 ** 3).toFixed(2)} GiB required including build reserve`;
        }
      } catch (error) {
        await this.#throwIfCancelledOrSuperseded(input.context.job.id, signal);
        maxConcurrency = 1;
        fallbackReason = `storage preflight unavailable: ${preparationDiagnostic(error)}`;
      }
    }
    const failBeforeStart = async (index: number, agent: AgentDefinition, error: string) => {
      const timestamp = this.#now();
      await this.#store.recordAgentRun({
        reviewJobId: input.context.job.id,
        agentKey: agent.key,
        status: 'failed',
        findingCount: 0,
        startedAt: timestamp,
        finishedAt: timestamp,
        error,
      });
      results[index] = { status: 'failed', agentKey: agent.key };
    };
    // The runtime needs every peer root before it can construct safe deny rules.
    // Snapshot from the quiescent seed; investigation budgets start later.
    if (
      this.#runner.openReview !== undefined &&
      this.#cloneManager.materializeAgentWorkspace !== undefined &&
      maxConcurrency > 1
    ) {
      for (const [index, agent] of input.agents.entries()) {
        await this.#throwIfCancelledOrSuperseded(input.context.job.id, signal);
        const startedAt = Date.now();
        try {
          const worktree =
            stagedWorkspaces && this.#cloneManager.reserveAgentWorkspace
              ? await this.#cloneManager.reserveAgentWorkspace(
                  input.workspace.prWorktree,
                  agent.key,
                )
              : await this.#cloneManager.materializeAgentWorkspace(
                  input.workspace.prWorktree,
                  agent.key,
                );
          input.worktrees.push(worktree);
          privateWorkspaces.set(index, worktree);
          if (stagedWorkspaces && this.#cloneManager.populateAgentWorkspace) {
            if (populated.size < maxConcurrency) {
              populated.add(index);
              await this.#cloneManager.populateAgentWorkspace(input.workspace.prWorktree, worktree);
            }
          } else populated.add(index);
          this.#logProgress(
            input.context.job.id,
            `Agent ${JSON.stringify(agent.key)} workspace ${populated.has(index) ? 'materialized' : 'reserved'} in ${Date.now() - startedAt}ms.`,
          );
        } catch (error) {
          await this.#throwIfCancelledOrSuperseded(input.context.job.id, signal);
          const capacityError = workspaceCapacityErrorCode(error);
          if (capacityError !== undefined) {
            // No Agent has started yet. Release the copies before opening the
            // serial runtime so the prepared seed can serve the complete roster.
            this.#logProgress(
              input.context.job.id,
              `Private Agent workspace storage exhausted (${capacityError}); removing prepared copies and using serial mode.`,
            );
            for (const worktree of privateWorkspaces.values()) {
              await this.#cloneManager.removeWorktree(worktree);
              input.worktrees.splice(input.worktrees.indexOf(worktree), 1);
            }
            privateWorkspaces.clear();
            populated.clear();
            maxConcurrency = 1;
            fallbackReason = `private workspace storage exhausted (${capacityError})`;
            break;
          }
          await failBeforeStart(
            index,
            agent,
            `Agent workspace could not be prepared: ${preparationDiagnostic(error)}`,
          );
          const worktree = privateWorkspaces.get(index);
          if (
            stagedWorkspaces &&
            worktree !== undefined &&
            !(await releaseWorkspace(index, agent, worktree))
          )
            throw new Error(
              `Review workspace cleanup failed before admission: ${workspaceReleaseError}`,
            );
        }
      }
    }
    const runtime = await this.#runner.openReview?.({
      worktreePath: input.workspace.prWorktree.path,
      siblingWorktrees: input.workspace.siblingWorktrees,
      privateWorkspacePaths: [...privateWorkspaces.values()].map((worktree) => worktree.path),
      maxConcurrency,
      signal,
    });
    const cap = runtime === undefined ? 1 : Math.min(maxConcurrency, runtime.maxConcurrency);
    if (cap < maxConcurrency) {
      const runtimeReason =
        cap === 1
          ? 'the runtime did not enable parallel execution'
          : `the runtime limited concurrency to ${cap}`;
      fallbackReason =
        fallbackReason === undefined ? runtimeReason : `${fallbackReason}; ${runtimeReason}`;
    }
    const executionSummary = `Review execution: requested ${this.#maxAgentConcurrency === 1 ? 'serial' : 'parallel'} (maximum ${this.#maxAgentConcurrency} ${this.#maxAgentConcurrency === 1 ? 'Agent' : 'Agents'}); effective ${cap === 1 ? 'serial' : 'parallel'} (maximum ${cap} ${cap === 1 ? 'Agent' : 'Agents'}).${fallbackReason === undefined ? '' : ` Fallback: ${preparationDiagnosticMarkdown(fallbackReason)}.`}${storageSummary ? ` ${storageSummary}` : ''}`;
    let next = 0;
    let teardownError: unknown;
    let checking: Promise<void> | undefined;
    const monitor =
      runtime === undefined
        ? undefined
        : setInterval(() => {
            if (checking !== undefined || signal.aborted) return;
            checking = this.#throwIfCancelledOrSuperseded(input.context.job.id, signal)
              .catch((error: unknown) => {
                if (isReviewSupersededError(error)) cancellation.abort(error);
                else if (!signal.aborted)
                  this.#logger.warn(
                    `${this.#progressLabels.run} ${input.context.job.id}: Status check failed; retrying on the next interval.`,
                  );
              })
              .finally(() => {
                checking = undefined;
              });
          }, 1000);
    try {
      if (!Number.isSafeInteger(cap) || cap < 1)
        throw new Error('Runtime returned an invalid concurrency cap');
      if (cap > 1 && this.#cloneManager.materializeAgentWorkspace === undefined) {
        throw new Error('Concurrent Agents require private writable workspaces');
      }
      this.#logProgress(
        input.context.job.id,
        `Execution mode: ${cap === 1 ? 'serial' : 'parallel'} (maximum ${cap} Agents).`,
      );
      const consume = async () => {
        try {
          while (next < input.agents.length) {
            const index = next++;
            const agent = input.agents[index];
            if (agent === undefined) return;
            if (results[index] !== undefined) continue;
            await this.#throwIfCancelledOrSuperseded(input.context.job.id, signal);
            if (runtime?.failureSignal?.aborted) {
              await failBeforeStart(
                index,
                agent,
                `Agent was not started because the Review runtime failed: ${describeError(runtime.failureSignal.reason)}`,
              );
              continue;
            }
            if (workspaceReleaseError !== undefined) {
              await failBeforeStart(
                index,
                agent,
                `Agent was not started because private workspace storage could not be reclaimed: ${workspaceReleaseError}`,
              );
              continue;
            }
            const privateWorktree = privateWorkspaces.get(index);
            if (stagedWorkspaces && privateWorktree !== undefined && !populated.has(index)) {
              const startedAt = Date.now();
              try {
                populated.add(index);
                await this.#cloneManager.populateAgentWorkspace?.(
                  input.workspace.prWorktree,
                  privateWorktree,
                );
                this.#logProgress(
                  input.context.job.id,
                  `Agent ${JSON.stringify(agent.key)} workspace materialized in ${Date.now() - startedAt}ms.`,
                );
              } catch (error) {
                await this.#throwIfCancelledOrSuperseded(input.context.job.id, signal);
                await failBeforeStart(
                  index,
                  agent,
                  `Agent workspace could not be prepared: ${preparationDiagnostic(error)}`,
                );
                await releaseWorkspace(index, agent, privateWorktree);
                continue;
              }
            }
            const workspace = {
              ...input.workspace,
              prWorktree: privateWorkspaces.get(index) ?? input.workspace.prWorktree,
            };
            results[index] = await this.#runSelectedAgent({
              ...input,
              cancellationSignal: signal,
              agent,
              workspace,
              ...(runtime === undefined ? {} : { runtime }),
            });
            if (stagedWorkspaces && privateWorktree !== undefined) {
              await releaseWorkspace(index, agent, privateWorktree);
            }
          }
        } catch (error) {
          cancellation.abort(error);
          throw error;
        }
      };
      const settled = await Promise.allSettled(
        Array.from({ length: Math.min(cap, input.agents.length) }, consume),
      );
      for (const result of settled) if (result.status === 'rejected') throw result.reason;
    } finally {
      if (monitor !== undefined) clearInterval(monitor);
      await checking;
      cancellation.abort();
      try {
        await runtime?.close();
      } catch (error) {
        teardownError = error;
      }
    }
    return {
      outputs: results.flatMap((result) => (result.status === 'completed' ? [result.output] : [])),
      failedAgentCount: results.filter((result) => result.status === 'failed').length,
      failedAgentKeys: results.flatMap((result) =>
        result.status === 'failed' ? [result.agentKey] : [],
      ),
      selectedAgentCount: input.agents.length,
      executionSummary,
      usageSummary: buildReviewUsageSummary(
        input.agents.map((agent, index) => ({
          agent,
          usage: results[index]?.usage,
        })),
      ),
      ...(workspaceReleaseError === undefined ? {} : { workspaceReleaseError }),
      ...(teardownError === undefined ? {} : { teardownError }),
    };
  }

  /**
   * PR history is context, not a precondition: a GitHub error here costs the
   * Agents their memory of earlier rounds, never the Review itself.
   */
  async #loadPullRequestHistory(
    context: ReviewJobContext,
  ): Promise<PullRequestHistory | undefined> {
    if (this.#pullRequestHistory === null) {
      return undefined;
    }
    try {
      return await this.#pullRequestHistory.loadPullRequestHistory(pullRequestTarget(context));
    } catch {
      this.#logger.warn(
        'PR history could not be loaded; Agents will review without earlier findings or the PR description.',
      );
      return undefined;
    }
  }

  async #runSelectedAgent(input: AgentExecutionInput): Promise<SelectedAgentReviewResult> {
    const { context, agent } = input;
    this.#logProgress(context.job.id, `Agent ${JSON.stringify(agent.key)} started.`);
    const outcome = await this.#executeAgent(input);
    await this.#store.recordAgentRun(agentRunRecordInput(context.job.id, agent.key, outcome));
    const detail =
      outcome.status === 'completed'
        ? ` (${outcome.payload.findings.length} ${outcome.payload.findings.length === 1 ? 'finding' : 'findings'})`
        : ` (${outcome.failureClass}; error recorded on the AgentRun)`;
    this.#logProgress(
      context.job.id,
      `Agent ${JSON.stringify(agent.key)} ${outcome.status} in ${outcome.finishedAt - outcome.startedAt}ms${detail}.`,
    );
    if (outcome.status !== 'completed') {
      return {
        status: 'failed',
        agentKey: agent.key,
        ...(outcome.usage ? { usage: outcome.usage } : {}),
      };
    }

    return {
      status: 'completed',
      output: { agentKey: agent.key, payload: outcome.payload },
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
  }

  async #executeAgent(input: AgentExecutionInput): Promise<AgentExecutionOutcome> {
    const { context, agent, cancellationSignal } = input;
    const startedAt = this.#now();
    const runInput = agentRunInput(input);
    if (this.#instructions !== undefined) runInput.instructions = this.#instructions;
    let usage: AgentRunUsage | undefined;
    let parsingOutput = false;

    try {
      const result = await this.#runAgentWithTimeout(
        runInput,
        agent.key,
        cancellationSignal,
        input.runtime,
      );
      usage = result.usage;
      await this.#throwIfCancelledOrSuperseded(context.job.id, cancellationSignal);
      parsingOutput = true;
      const payload = parseFindingsPayload(result.stdout);
      return {
        status: 'completed',
        startedAt,
        finishedAt: this.#now(),
        payload,
        ...(usage !== undefined ? { usage } : {}),
      };
    } catch (error) {
      if (error instanceof AgentRunError) usage = error.usage;
      if (isReviewSupersededError(error)) {
        throw error;
      }
      if (isReviewSupersededError(cancellationSignal?.reason)) {
        throw cancellationSignal.reason;
      }

      await this.#throwIfCancelledOrSuperseded(context.job.id, cancellationSignal);
      return {
        status: isAgentTimedOutError(error) ? 'timed_out' : 'failed',
        startedAt,
        finishedAt: this.#now(),
        error: describeError(error),
        failureClass: parsingOutput
          ? error instanceof ReviewNotPerformedError
            ? 'review not performed'
            : 'malformed findings output'
          : agentFailureClass(error),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
  }

  async #runAgentWithTimeout(
    input: ReviewAgentRunInput,
    agentKey: string,
    parentSignal: AbortSignal | undefined,
    runtime?: ReviewAgentRuntime,
  ): Promise<AgentRunResult> {
    if (runtime?.failureSignal !== undefined) {
      parentSignal =
        parentSignal === undefined
          ? runtime.failureSignal
          : AbortSignal.any([parentSignal, runtime.failureSignal]);
    }
    parentSignal?.throwIfAborted();

    const controller = new AbortController();
    let timeoutError: AgentTimedOutError | null = null;
    let onParentAbort: (() => void) | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      const timeout = setTimeout(() => {
        timeoutError = new AgentTimedOutError(agentKey, this.#agentTimeoutMs);
        controller.abort(timeoutError);
        reject(timeoutError);
      }, this.#agentTimeoutMs);

      const clear = () => clearTimeout(timeout);
      controller.signal.addEventListener('abort', clear, { once: true });
    });
    const parentAbortPromise = new Promise<never>((_resolve, reject) => {
      if (parentSignal === undefined) {
        return;
      }
      onParentAbort = () => {
        const reason = parentSignal.reason ?? new Error('Review execution was aborted');
        controller.abort(reason);
        reject(reason);
      };
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    });

    let terminalFailure: unknown;
    const running = Promise.resolve()
      .then(() => (runtime ?? this.#runner).runAgent({ ...input, signal: controller.signal }))
      .catch((error: unknown) => {
        terminalFailure = error;
        throw error;
      });
    try {
      return await Promise.race([running, timeoutPromise, parentAbortPromise]);
    } catch (error) {
      if (runtime !== undefined) {
        controller.abort(error);
        await running.catch(() => {});
      }
      if (timeoutError !== null) {
        throw new AgentTimedOutError(
          agentKey,
          this.#agentTimeoutMs,
          terminalFailure instanceof AgentRunError ? terminalFailure.usage : undefined,
        );
      }
      throw error;
    } finally {
      controller.abort();
      // A managed adapter resolves only after its interrupted turn is terminal.
      // Keep the slot and workspace alive while child tools drain.
      if (runtime !== undefined) await running.catch(() => {});
      if (parentSignal !== undefined && onParentAbort !== undefined) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  async #requiredContext(jobId: string): Promise<ReviewJobContext> {
    const context = await this.#store.getReviewJobContext(jobId);
    if (context === null) {
      throw new Error(`ReviewJob ${jobId} no longer exists`);
    }
    return context;
  }

  #requiredAgent(repo: RepoForWorktree, agentKey: string): AgentDefinition {
    const agent = this.#resolveAgent(repo, agentKey);
    if (agent === null) {
      throw new Error(
        `Agent ${JSON.stringify(agentKey)} is not configured for ${repo.owner}/${repo.name}`,
      );
    }
    return agent;
  }

  async #completeScopeDecline(
    jobId: string,
    target: PullRequestTarget,
    changedLines: number,
    cancellationSignal: AbortSignal | undefined,
  ): Promise<PostedSummaryComment> {
    const summaryComment = await this.#poster.postScopeDeclined({
      target,
      changedLines,
      maxChangedLines: this.#maxChangedLines,
    });
    await this.#markCompletedOrThrowIfSuperseded(jobId, cancellationSignal);
    return summaryComment;
  }

  async #buildAndRecordManifest(
    context: ReviewJobContext,
    manifestRepos: readonly ApiSurfaceRepoInput[],
  ): Promise<ApiSurfaceManifestBuildResult | undefined> {
    if (this.#manifestBuilder === null) {
      return undefined;
    }
    const manifest = await this.#manifestBuilder.buildManifest(context.product.id, manifestRepos);
    await this.#store.recordApiSurfaceManifest({
      productId: context.product.id,
      repoShas: manifest.structured.repoShas,
      markdown: manifest.markdown,
      builtAt: manifest.structured.builtAt,
    });
    return manifest;
  }

  async #synthesizePersistAndPostReview(input: {
    context: ReviewJobContext;
    target: PullRequestTarget;
    agentOutputs: readonly AgentReviewOutput[];
    failedAgentKeys: readonly string[];
    changedLineCount: number;
    siblingShas: SiblingShas;
    cancellationSignal: AbortSignal | undefined;
    testSummary: string;
    checkRunUrl: string | null;
  }): Promise<PostedReviewResult> {
    const synthesized = synthesizeAgentOutputs({
      agentOutputs: input.agentOutputs,
      failedAgentKeys: input.failedAgentKeys,
      changedLineCount: input.changedLineCount,
    });
    await this.#throwIfCancelledOrSuperseded(input.context.job.id, input.cancellationSignal);
    const persistedFindings = await this.#store.recordSynthesizedReview({
      reviewJobId: input.context.job.id,
      pullRequestId: input.context.pullRequest.id,
      confidenceScore: synthesized.confidenceScore,
      findings: synthesized.findings,
    });
    await this.#throwIfCancelledOrSuperseded(input.context.job.id, input.cancellationSignal);
    const archetypeAssignedFindings =
      await this.#archetypeAssigner.assignArchetypes(persistedFindings);
    await this.#throwIfCancelledOrSuperseded(input.context.job.id, input.cancellationSignal);
    const postable = synthesizePostableReview({
      archetypeAssignedFindings,
      agentOutputs: input.agentOutputs,
      failedAgentKeys: input.failedAgentKeys,
      changedLineCount: input.changedLineCount,
      rawFindingCount: synthesized.rawFindingCount,
    });
    return await this.#postReviewResult(
      input.target,
      postable.findings,
      input.siblingShas,
      [
        input.testSummary,
        postable.summary,
        ...(input.checkRunUrl === null ? [] : [`Sandy check run: ${input.checkRunUrl}`]),
      ].join('\n\n'),
    );
  }

  async #postReviewResult(
    target: PullRequestTarget,
    findings: PostableFinding[],
    siblingShas: SiblingShas,
    summary: string,
  ): Promise<PostedReviewResult> {
    const result = await this.#poster.postReviewResult({ target, findings, siblingShas, summary });
    for (const postedFinding of result.postedFindings) {
      await this.#store.markFindingPosted(postedFinding.findingId, postedFinding.commentId);
    }
    return result;
  }

  async #throwIfCancelledOrSuperseded(jobId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const status = await this.#store.getReviewJobStatus(jobId);
    signal?.throwIfAborted();
    if (status === 'superseded') {
      throw new ReviewSupersededError(jobId);
    }
  }

  async #markCompletedOrThrowIfSuperseded(
    jobId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const markedCompleted = await this.#store.markCompleted(jobId, this.#now());
    if (markedCompleted) {
      return;
    }
    if (await this.#reviewWasSuperseded(jobId, signal)) {
      throw new ReviewSupersededError(jobId);
    }
    throw new Error(`ReviewJob ${jobId} was not running when completion was recorded`);
  }

  async #reviewWasSuperseded(jobId: string, signal: AbortSignal | undefined): Promise<boolean> {
    if (isReviewSupersededError(signal?.reason)) {
      return true;
    }
    const status = await this.#store.getReviewJobStatus(jobId);
    return status === 'superseded' || isReviewSupersededError(signal?.reason);
  }
}

function repoForWorktree(context: ReviewJobContext): RepoForWorktree {
  return {
    owner: context.repo.owner,
    name: context.repo.name,
    defaultBranch: context.repo.defaultBranch,
  };
}

function pullRequestTarget(context: ReviewJobContext): PullRequestTarget {
  return {
    owner: context.repo.owner,
    repo: context.repo.name,
    pullNumber: context.pullRequest.number,
    headSha: context.job.headSha,
  };
}

function runnerPullRequest(context: ReviewJobContext): RunnerPullRequest {
  const { baseSha, localBranch } = context.pullRequest;
  return {
    owner: context.repo.owner,
    repo: context.repo.name,
    number: context.pullRequest.number,
    headSha: context.job.headSha,
    baseRef: context.pullRequest.baseRef,
    title: context.pullRequest.title,
    url: context.pullRequest.url,
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(localBranch !== undefined ? { localBranch } : {}),
  };
}

function agentRunInput(input: AgentExecutionInput): ReviewAgentRunInput {
  const runInput: ReviewAgentRunInput = {
    agent: input.agent,
    worktreePath: input.workspace.prWorktree.path,
    pullRequest: runnerPullRequest(input.context),
    botConfig: input.reviewBotConfig,
  };
  if (input.manifest !== undefined) {
    runInput.apiSurfaceManifest = input.manifest.markdown;
  }
  if (input.workspace.siblingWorktrees.length > 0) {
    runInput.siblingWorktrees = input.workspace.siblingWorktrees;
  }
  if (input.dependencyInstall !== undefined) {
    runInput.dependencyInstall = input.dependencyInstall;
  }
  if (input.pullRequestHistory !== undefined) {
    runInput.pullRequestHistory = input.pullRequestHistory;
  }
  return runInput;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function workspaceCapacityErrorCode(error: unknown): 'ENOSPC' | 'EDQUOT' | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return error.code === 'ENOSPC' || error.code === 'EDQUOT' ? error.code : undefined;
}

function reviewDependencySummary(result: DependencyInstallResult | undefined): string {
  if (result?.status === 'failed')
    return `Dependency preparation failed: ${preparationDiagnosticMarkdown(result.error)}${result.cache === undefined ? '' : ` ${reviewCacheSummary(result.cache)}`}`;
  if (result?.status !== 'installed') return 'Dependency preparation: no installation recorded.';
  const parts = [
    `Dependencies installed in ${Math.round(result.durationMs / 1000)}s${result.preparationDurationMs === undefined ? '' : `; preparation ${Math.round(result.preparationDurationMs / 1000)}s`}.`,
    ...(result.platformPolicy === undefined ? [] : [result.platformPolicy.description]),
  ];
  parts.push(reviewCacheSummary(result.cache));
  return parts.join(' ');
}

function reviewCacheSummary(cache: DependencyDownloadCacheMetrics | undefined): string {
  const parts: string[] = [];
  if (cache === undefined) parts.push('Dependency download cache: disabled.');
  else {
    parts.push(
      `Dependency download cache: restore ${cache.restore} (${cache.restoreMs}ms); fetch ${cache.fetch ?? 'not attempted'} (${cache.fetchMs}ms); save ${cache.save} (${cache.saveMs}ms); cold retry ${cache.coldRetry ? 'yes' : 'no'}.`,
    );
    for (const [phase, error] of Object.entries(cache.diagnostics ?? {}))
      if (error) parts.push(`${phase} diagnostic: ${preparationDiagnosticMarkdown(error)}`);
  }
  return parts.join(' ');
}

function reviewTestSummary(result: DependencyInstallResult | undefined): string {
  if (result?.status === 'failed') {
    return 'Tests unavailable: dependency installation failed. Review used static analysis.';
  }
  if (result?.status === 'skipped') {
    return 'Tests not run: no supported project test setup.';
  }
  if (result?.status === 'installed') {
    if (result.testStatus === 'deferred') {
      return 'Full project test suite deferred to CI; reviewers may run focused verification.';
    }
    if (result.testStatus === 'passed') return 'Tests passed: the project test suite ran once.';
    if (result.testStatus === 'failed') return 'Tests failed: the project test suite did not pass.';
    if (result.testStatus === 'skipped') return 'Tests not run: no project test script is defined.';
  }
  return 'Tests unavailable: no test-suite result was recorded.';
}

async function resolveEmptyReviewBotContext(): Promise<ReviewBotContext> {
  return EMPTY_REVIEW_BOT_CONTEXT;
}

function agentSelectionRepo(
  manifestRepo: ApiSurfaceRepoInput,
  reviewBotConfig: ReviewBotContext,
): AgentSelectionRepo {
  const repo: AgentSelectionRepo = {
    fullName: manifestRepo.fullName,
    worktreePath: manifestRepo.worktreePath,
    sha: manifestRepo.sha,
  };
  const agentsYaml = repoAgentsYaml(reviewBotConfig, manifestRepo.fullName);
  if (agentsYaml !== undefined) {
    repo.agentsYaml = agentsYaml;
  }
  return repo;
}

function repoAgentsYaml(config: ReviewBotContext, fullName: string): string | null | undefined {
  const repoConfig = config.repos?.find(
    (entry) => entry.repo.fullName.toLowerCase() === fullName.toLowerCase(),
  );
  return repoConfig?.agentsYaml;
}

function agentFailureClass(error: unknown): string {
  if (isAgentTimedOutError(error)) {
    return 'timed out';
  }
  const failure = agentRunFailure(error);
  return `${failure.stage}/${failure.code}`;
}

class AgentTimedOutError extends AgentRunError {
  constructor(agentKey: string, timeoutMs: number, usage?: AgentRunUsage) {
    super(`Agent ${JSON.stringify(agentKey)} exceeded ${timeoutMs}ms execution timeout`, usage);
    this.name = 'AgentTimedOutError';
  }
}

function isAgentTimedOutError(error: unknown): error is AgentTimedOutError {
  return error instanceof AgentTimedOutError;
}
