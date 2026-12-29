import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Approval,
  closed,
  type Deconflict,
  type FactoryConfig,
  type FactoryRun,
  type FactoryRunAction,
  type FactoryRunStatus,
  type FactorySnapshot,
  type FactoryStage,
  factoryRunActionInput,
  type Issue,
  modelSelection,
  type ProviderHealth,
  priorities,
  projectKey,
  type ReviewPlan,
  type Session,
  type StopResult,
  type StopTarget,
  stopTarget,
  type Workspace,
} from "../shared/model";
import { summarize, type UsageLimit } from "../shared/usage";
import { git, repoRoot } from "./git";
import { ProviderPool, splitModelSelection } from "./provider-pool";
import {
  checkSnapshot,
  command,
  commitChanges,
  inspectChanges,
  pushBranch,
  type Snapshot,
} from "./review-git";
import { Reviews } from "./reviews";
import { stopIssues } from "./stop";
import { type Database, transaction } from "./storage";
import { launch, session } from "./t3";
import { normalizeT3Status, readT3ThreadStates } from "./t3-state";
import { type FactoryRunPatch, Problem, Tracker } from "./tracker";
import { runVerifyCommand, type VerifyResult } from "./verify-runner";

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const VERIFY_LEASE_MS = 12 * 60 * 1000;
const INTEGRATE_LEASE_MS = 5 * 60 * 1000;
const USAGE_REFRESH_INTERVAL_MS = 60_000;
const INTEGRATE_WAIT_RETRY_MS = 30_000;
const RETRY_BASE_BACKOFF_MS = 15_000;
const RETRY_MAX_BACKOFF_MS = 15 * 60 * 1000;
const FALLBACK_COOLDOWN_MS = 30_000;
const MISSING_THREAD_GRACE_MS = 120_000;
const MAX_FAILURE_TAIL_CHARS = 4000;
const IMPORTED_GUARD_MESSAGE = "Imported GitHub issues require human review before merge";
const SUPERVISED_GUARD_MESSAGE = "Supervised mode requires human review before publishing or merging";
const ACTIVE_SESSION_STATUSES = new Set([
  "running",
  "starting",
  "preparing",
  "queued",
  "waiting for input",
]);

export interface FactoryTickStats {
  reconciled: number;
  advanced: number;
  dispatched: number;
  integrated: number;
  errors: string[];
}

export interface FactoryStopAllResult {
  stopped: number;
  authorize?: string;
  failures: { key: string; message: string }[];
}

export interface FactoryEngineDeps {
  now?: () => number;
  pollThreads?: typeof readT3ThreadStates;
  launchImplement?: (
    tracker: Tracker,
    run: FactoryRun,
    selection: string,
    retryFeedback: string | null,
  ) => Promise<{
    threadId: string;
    branch: string;
    worktreePath: string | null;
    link: string | null;
  }>;
  launchReview?: (
    tracker: Tracker,
    run: FactoryRun,
    selection: string,
    snapshot?: Snapshot | null,
  ) => Promise<{
    ok: boolean;
    summary: string;
    threadId?: string | null;
    costUsd?: number | null;
    escalate?: boolean;
  }>;
  runVerify?: typeof runVerifyCommand;
  inspectWorktree?: (root: string, issue: Issue, session: Session) => Promise<Snapshot>;
  integratePr?: (
    tracker: Tracker,
    run: FactoryRun,
    config: FactoryConfig,
  ) => Promise<{
    status: "merged" | "waiting" | "dirty" | "needs_human";
    message: string;
    headSha?: string | null;
    treeSha?: string | null;
  }>;
  deconflictPr?: (tracker: Tracker, run: FactoryRun) => Promise<{ threadId: string; branch: string }>;
  stopSessions?: (tracker: Tracker, targets: StopTarget[]) => Promise<StopResult>;
  readUsageLimits?: (workspace: Workspace) => Promise<{ spendTodayUsd: number; limits: UsageLimit[] }>;
  runDueCrons?: () => Promise<void>;
  onChange?: (workspace: Workspace | "all") => void;
  perProviderLimit?: number;
  syncStages?: boolean;
}

interface ScopedRunRow {
  workspace: Workspace;
  project: string;
  run: FactoryRun;
}

interface QueueCandidate {
  run: FactoryRun;
  issue: Issue;
  config: FactoryConfig;
}

interface WorkspaceState {
  defaultConfig: FactoryConfig;
  workspaceCap: number;
  activeRows: ScopedRunRow[];
  activeWorkspaceCount: number;
  activeByProject: Map<string, number>;
  activeIssueKeys: Set<string>;
  busyIntegrateProjects: Set<string>;
  configFor: (project: string) => FactoryConfig;
  issuesByKey: Map<string, Issue>;
}

type PipelineNext =
  | { kind: "stage"; stage: FactoryStage }
  | { kind: "imported_guard"; reason: string }
  | { kind: "supervised_gate"; reason: string };

interface ActiveVerifyMeta {
  workspace: Workspace;
  project: string;
  issueKey: string;
}

const SELECT_SCOPED_RUN = `SELECT r.id,r.issueKey,r.stage,r.attempt,r.maxAttempts,r.status,r.provider,r.model,
  r.threadId,r.branch,r.worktreePath,r.baseSha,r.headSha,r.treeSha,r.leaseUntil,r.nextRetryAt,r.costUsd,
  r.summary,r.error,r.createdAt,r.startedAt,r.finishedAt,p.workspace AS _workspace,i.project AS _project
  FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
  WHERE p.archived=0`;

function scopedRunFromRow(row: Record<string, unknown>): ScopedRunRow {
  const strOrNull = (value: unknown) => (value === null ? null : String(value));
  return {
    workspace: String(row._workspace),
    project: String(row._project),
    run: {
      id: Number(row.id),
      issueKey: String(row.issueKey),
      stage: row.stage as FactoryStage,
      attempt: Number(row.attempt),
      maxAttempts: Number(row.maxAttempts),
      status: row.status as FactoryRunStatus,
      provider: strOrNull(row.provider),
      model: strOrNull(row.model),
      threadId: strOrNull(row.threadId),
      branch: strOrNull(row.branch),
      worktreePath: strOrNull(row.worktreePath),
      baseSha: strOrNull(row.baseSha),
      headSha: strOrNull(row.headSha),
      treeSha: strOrNull(row.treeSha),
      leaseUntil: Number(row.leaseUntil),
      nextRetryAt: strOrNull(row.nextRetryAt),
      costUsd: row.costUsd === null ? null : Number(row.costUsd),
      summary: strOrNull(row.summary),
      error: strOrNull(row.error),
      createdAt: String(row.createdAt),
      startedAt: strOrNull(row.startedAt),
      finishedAt: strOrNull(row.finishedAt),
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Problem || error instanceof Error ? error.message : String(error);
}

function retryBackoffMs(attempt: number): number {
  return Math.min(
    RETRY_MAX_BACKOFF_MS,
    RETRY_BASE_BACKOFF_MS * 2 ** Math.max(0, Math.min(attempt - 1, 10)),
  );
}

function trimFailureTail(output: string, fallback: string): string {
  const trimmed = output.trim();
  if (!trimmed) return fallback;
  return trimmed.length <= MAX_FAILURE_TAIL_CHARS
    ? trimmed
    : trimmed.slice(-MAX_FAILURE_TAIL_CHARS).trimStart();
}

function formatVerifySummary(result: VerifyResult): string {
  const base = `Verified in ${result.durationMs}ms`;
  const tail = result.outputTail.trim();
  return tail ? `${base}: ${trimFailureTail(tail, base)}` : base;
}

function gateOrIntegrate(issue: Issue, config: FactoryConfig, supervisedReason: string): PipelineNext {
  if (config.autonomy === "supervised") {
    return { kind: "supervised_gate", reason: supervisedReason };
  }
  if (issue.source && !config.allowImportedAutoMerge) {
    return { kind: "imported_guard", reason: IMPORTED_GUARD_MESSAGE };
  }
  return { kind: "stage", stage: "integrate" };
}

function nextPipelineStep(stage: FactoryStage, issue: Issue, config: FactoryConfig): PipelineNext {
  const hasVerify = config.verifyCommand.trim().length > 0;
  if (stage === "implement" || stage === "deconflict") {
    if (hasVerify) return { kind: "stage", stage: "verify" };
    if (config.reviewModel) return { kind: "stage", stage: "review" };
    return gateOrIntegrate(
      issue,
      config,
      stage === "deconflict"
        ? "Conflicts resolved and ready for human review"
        : "Ready for human review",
    );
  }
  if (stage === "verify") {
    if (config.reviewModel) return { kind: "stage", stage: "review" };
    return gateOrIntegrate(issue, config, "Verified and ready for human review");
  }
  return gateOrIntegrate(issue, config, "Reviewed and ready for human review");
}

function providerFamily(provider: string): string {
  const base = provider
    .trim()
    .toLowerCase()
    .replace(/[_-]\d+$/, "");
  if (base === "claudeagent" || base === "claude") return "claude";
  return base;
}

function compareQueueCandidates(a: QueueCandidate, b: QueueCandidate): number {
  return (
    priorities.indexOf(a.issue.priority) - priorities.indexOf(b.issue.priority) ||
    (a.issue.due ?? "9999-99-99").localeCompare(b.issue.due ?? "9999-99-99") ||
    a.run.id - b.run.id
  );
}

function workspaceConcurrencyCap(
  persisted: readonly FactoryConfig[],
  defaultConfig: FactoryConfig,
): number {
  const runningProjects = persisted.filter((c) => c.project !== null && c.mode === "running");
  return defaultConfig.mode === "running" || runningProjects.length === 0
    ? defaultConfig.maxConcurrency
    : runningProjects.reduce((sum, c) => sum + c.maxConcurrency, 0);
}

function isDue(run: FactoryRun, nowMs: number): boolean {
  if (run.nextRetryAt === null) return true;
  const retryAtMs = Date.parse(run.nextRetryAt);
  return !Number.isFinite(retryAtMs) || retryAtMs <= nowMs;
}

function mapPrStatusOutcome(
  issue: Issue,
  headSha: string | null,
  treeSha: string | null,
): {
  status: "merged" | "waiting" | "dirty" | "needs_human";
  message: string;
  headSha: string | null;
  treeSha: string | null;
} {
  if (issue.prStatus === "Merged") {
    return { status: "merged", message: issue.prMessage ?? "PR merged into main.", headSha, treeSha };
  }
  if (issue.prStatus === "Waiting") {
    return {
      status: "waiting",
      message: issue.prMessage ?? "Waiting for GitHub checks.",
      headSha,
      treeSha,
    };
  }
  const message = issue.prMessage ?? "PR requires human attention.";
  return {
    status: /merge conflict|update the issue branch|dirty/i.test(message) ? "dirty" : "needs_human",
    message,
    headSha,
    treeSha,
  };
}

export async function readWorkspaceUsageLimits(
  db: Database,
  workspace: Workspace,
): Promise<{ spendTodayUsd: number; limits: UsageLimit[] }> {
  const report = await new Tracker(db, workspace).usage({ days: 1 });
  return { spendTodayUsd: summarize(report.records).costUsd ?? 0, limits: report.limits };
}

async function defaultLaunchImplement(
  tracker: Tracker,
  run: FactoryRun,
  selection: string,
  retryFeedback: string | null,
) {
  const validatedModel = modelSelection.parse(selection);
  const issue = transaction(tracker.db, () => {
    const fresh = tracker.get(run.issueKey);
    if (closed(fresh) || fresh.archived || fresh.example) {
      throw new Problem("Choose an open, non-example issue.", 409);
    }
    if (fresh.resolvingKey) {
      throw new Problem(`Wait for conflict resolution on ${fresh.resolvingKey} to finish.`, 409);
    }
    if (
      fresh.prStatus === "Publishing" ||
      fresh.prStatus === "Waiting" ||
      fresh.prStatus === "Resolving"
    ) {
      throw new Problem("Finish or pause the pending merge before launching a new session.", 409);
    }
    if (
      tracker.db
        .prepare("SELECT 1 FROM pull_requests WHERE key=? AND lease>?")
        .get(fresh.key, Date.now())
    ) {
      throw new Problem("Wait for the T3 request to finish before editing this issue.", 409);
    }
    const existing = session(tracker, fresh.key);
    if (existing && ACTIVE_SESSION_STATUSES.has(existing.status.trim().toLowerCase())) {
      throw new Problem(
        `Issue ${fresh.key} already has an active T3 session (${existing.status}).`,
        409,
      );
    }
    let touched = false;
    if (fresh.modelOverride !== validatedModel) {
      const now = new Date().toISOString();
      tracker.db
        .prepare("UPDATE issues SET modelOverride=?,version=version+1,updated=? WHERE key=?")
        .run(validatedModel, now, fresh.key);
      tracker.db
        .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Factory','changed',?,?)")
        .run(fresh.key, `Changed AI model to ${validatedModel}`, now);
      touched = true;
    }
    if (existing) {
      tracker.db.prepare("DELETE FROM resolution_sessions WHERE key=?").run(fresh.key);
      touched = true;
    }
    if (touched) tracker.touch();
    return tracker.get(fresh.key);
  });
  if (retryFeedback) {
    tracker.comment({
      key: run.issueKey,
      body: `Factory retry feedback (attempt ${run.attempt}):\n\n${retryFeedback}`,
    });
  }
  const latest = tracker.get(issue.key);
  const started = await launch(tracker, latest.key, latest.version);
  if (!started?.thread) throw new Problem(`T3 did not return a thread ID for ${latest.key}.`);
  const project = tracker.project(latest.project);
  let worktreePath: string | null = null;
  if (project.path) {
    try {
      const root = await repoRoot(project.path);
      worktreePath =
        (
          await git(root, "for-each-ref", "--format=%(worktreepath)", `refs/heads/${started.branch}`)
        ).trim() || null;
    } catch {
      worktreePath = null;
    }
  }
  return { threadId: started.thread, branch: started.branch, worktreePath, link: started.link };
}

async function defaultLaunchReview(
  _tracker: Tracker,
  _run: FactoryRun,
  selection: string,
  _snapshot?: Snapshot | null,
) {
  return {
    ok: false,
    escalate: true,
    summary: `Automated model review (${selection}) requires a configured review runner or manual human review.`,
    threadId: null,
    costUsd: null,
  };
}

interface AutoPrPull {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  isDraft: boolean;
}

const AUTO_PR_FIELDS = "number,state,headRefName,headRefOid,baseRefName,isCrossRepository,isDraft";

async function publishAutoPr(
  db: Database,
  tracker: Tracker,
  latest: Issue,
  plan: ReviewPlan,
  approvalPayload: Approval,
): Promise<{
  status: "merged" | "waiting" | "dirty" | "needs_human";
  message: string;
  headSha: string | null;
  treeSha: string | null;
}> {
  const current = session(tracker, latest.key);
  const root = tracker.project(latest.project).path;
  if (!current?.thread || current.status !== "completed" || !root) {
    throw new Problem("Review a completed T3 session with a connected repository and a human reviewer.");
  }
  const inspected = await inspectChanges(root, latest, current);
  const snapshot: Snapshot = { ...inspected, repo: plan.repo };
  checkSnapshot(snapshot, approvalPayload);

  transaction(db, () => {
    const fresh = tracker.get(latest.key);
    if (
      fresh.version !== latest.version ||
      fresh.status !== "In review" ||
      fresh.archived ||
      fresh.example ||
      fresh.assignee !== "AI" ||
      (fresh.prStatus && fresh.prStatus !== "Needs attention") ||
      db.prepare("SELECT 1 FROM pull_requests WHERE key=? AND lease>?").get(fresh.key, Date.now())
    ) {
      throw new Problem("This review changed. Refresh the issue before continuing.", 409);
    }
    if (tracker.project(fresh.project).path !== root || (fresh.prNumber && fresh.prRepo !== plan.repo)) {
      throw new Problem("The repository changed. Check the project first.");
    }
    db.prepare(
      `INSERT INTO pull_requests(key,repo,branch,sha,status,message,lease,draft)
       VALUES(?,?,?,'','Publishing','Publishing PR in Auto PR mode…',?,?)
       ON CONFLICT(key) DO UPDATE SET repo=excluded.repo,branch=excluded.branch,status=excluded.status,
         message=excluded.message,lease=excluded.lease,draft=excluded.draft,sha=''`,
    ).run(
      latest.key,
      plan.repo,
      plan.branch,
      Date.now() + INTEGRATE_LEASE_MS,
      JSON.stringify(approvalPayload),
    );
    tracker.touch();
  });

  try {
    const sha = await commitChanges(snapshot, approvalPayload);
    db.prepare("UPDATE pull_requests SET sha=? WHERE key=?").run(sha, latest.key);
    const prior = latest.prNumber
      ? (JSON.parse(
          await command("gh", [
            "pr",
            "view",
            String(latest.prNumber),
            "--repo",
            plan.repo,
            "--json",
            AUTO_PR_FIELDS,
          ]),
        ) as AutoPrPull)
      : (
          JSON.parse(
            await command("gh", [
              "pr",
              "list",
              "--repo",
              plan.repo,
              "--state",
              "all",
              "--head",
              plan.branch,
              "--base",
              "main",
              "--json",
              AUTO_PR_FIELDS,
            ]),
          ) as AutoPrPull[]
        ).find((p) => p.isCrossRepository === false && p.headRefName === plan.branch);

    if (
      prior &&
      (prior.baseRefName !== "main" ||
        prior.isCrossRepository !== false ||
        prior.headRefName !== plan.branch ||
        prior.state === "CLOSED" ||
        prior.isDraft)
    ) {
      throw new Problem(
        "The previous pull request is closed, a draft, or has a different destination. Check it on GitHub.",
      );
    }

    if (prior?.state === "MERGED") {
      const mergedMessage = `PR #${prior.number} merged into main.`;
      transaction(db, () => {
        db.prepare(
          "UPDATE pull_requests SET number=?,status='Merged',message=?,lease=0,draft=NULL,checkAfter=0 WHERE key=?",
        ).run(prior.number, mergedMessage, latest.key);
        tracker.touch();
      });
      return { status: "merged", message: mergedMessage, headSha: sha, treeSha: plan.tree };
    }

    if (prior?.headRefOid !== sha) {
      await pushBranch(snapshot.root, snapshot.originRepo, plan.branch, sha);
    }

    let number = prior?.number;
    if (!number) {
      const created = JSON.parse(
        await command(
          "gh",
          ["api", "--method", "POST", `repos/${plan.repo}/pulls`, "--input", "-"],
          undefined,
          JSON.stringify({
            title: approvalPayload.title,
            body: approvalPayload.body,
            head: approvalPayload.branch,
            base: "main",
          }),
        ),
      ) as { number?: unknown };
      if (
        typeof created.number !== "number" ||
        !Number.isSafeInteger(created.number) ||
        created.number < 1
      ) {
        throw new Problem("GitHub did not confirm a PR number. Retry to reconnect.");
      }
      number = created.number;
    }

    const prMessage = "PR opened in Auto PR mode; awaiting human merge";
    transaction(db, () => {
      db.prepare(
        "UPDATE pull_requests SET number=?,status='Needs attention',message=?,lease=0,draft=NULL,checkAfter=0 WHERE key=?",
      ).run(number, prMessage, latest.key);
      db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(latest.key);
      db.prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Factory','git',?,?)").run(
        latest.key,
        `Opened https://github.com/${plan.repo}/pull/${number} (${sha.slice(0, 10)}) in Auto PR mode; awaiting human merge.`,
        new Date().toISOString(),
      );
      tracker.touch();
    });

    return {
      status: "needs_human",
      message: "PR opened; awaiting human merge",
      headSha: sha,
      treeSha: plan.tree,
    };
  } catch (error) {
    const message = errorMessage(error);
    transaction(db, () => {
      db.prepare("UPDATE pull_requests SET status='Needs attention',message=?,lease=0 WHERE key=?").run(
        message,
        latest.key,
      );
      tracker.touch();
    });
    return { status: "needs_human", message, headSha: plan.head, treeSha: plan.tree };
  }
}

function defaultIntegratePr(db: Database): NonNullable<FactoryEngineDeps["integratePr"]> {
  const reviews = new Reviews(db);
  return async (tracker, run, config) => {
    const issue = tracker.get(run.issueKey);
    if (config.autonomy === "supervised") {
      return { status: "needs_human", message: SUPERVISED_GUARD_MESSAGE };
    }
    if (issue.source && !config.allowImportedAutoMerge) {
      return { status: "needs_human", message: IMPORTED_GUARD_MESSAGE };
    }
    if (issue.prStatus === "Merged") {
      return mapPrStatusOutcome(issue, run.headSha, run.treeSha);
    }
    if (issue.status !== "In review") {
      transaction(tracker.db, () => {
        const fresh = tracker.get(issue.key);
        if (fresh.status === "In progress" || fresh.status === "Todo") {
          const reviewer = fresh.reviewer || tracker.settings().name || "You";
          tracker.db
            .prepare(
              "UPDATE issues SET status='In review',reviewer=?,version=version+1,updated=? WHERE key=?",
            )
            .run(reviewer, new Date().toISOString(), fresh.key);
          tracker.touch();
        }
      });
    }
    const afterTransition = tracker.get(issue.key);
    if (afterTransition.prStatus === "Waiting") {
      if (config.autonomy !== "auto_merge") {
        reviews.pause(tracker, afterTransition.key);
        return {
          status: "needs_human",
          message: "PR opened; awaiting human merge",
          headSha: run.headSha,
          treeSha: run.treeSha,
        };
      }
      await reviews.poll();
      return mapPrStatusOutcome(tracker.get(issue.key), run.headSha, run.treeSha);
    }
    const latest = tracker.get(issue.key);
    const plan = await reviews.preview(tracker, latest.key, latest.version);
    if (plan.conflict) {
      return {
        status: "dirty",
        message: "Pull request has merge conflicts with main.",
        headSha: plan.head,
        treeSha: plan.tree,
      };
    }
    const approvalPayload: Approval = {
      key: latest.key,
      version: latest.version,
      repo: plan.repo,
      branch: plan.branch,
      head: plan.head,
      tree: plan.tree,
      base: plan.base,
      title: plan.title,
      body: plan.body,
    };
    if (config.autonomy === "auto_pr") {
      return publishAutoPr(db, tracker, latest, plan, approvalPayload);
    }
    const after = await reviews.approve(tracker, approvalPayload);
    return mapPrStatusOutcome(after, plan.head, plan.tree);
  };
}

function defaultDeconflictPr(db: Database): NonNullable<FactoryEngineDeps["deconflictPr"]> {
  const reviews = new Reviews(db);
  return async (tracker, run) => {
    const issue = tracker.get(run.issueKey);
    const current = session(tracker, issue.key);
    if (!current?.thread) throw new Problem(`No linked T3 session found for ${issue.key}.`);
    const plan = await reviews.preview(tracker, issue.key, issue.version);
    if (!plan.conflict || !issue.prNumber) {
      throw new Problem(`No merge conflict metadata found for ${issue.key}.`);
    }
    const input: Deconflict = {
      key: issue.key,
      version: issue.version,
      repo: plan.repo,
      branch: plan.branch,
      head: plan.head,
      tree: plan.tree,
      base: plan.base,
      number: issue.prNumber,
      main: plan.conflict.main,
      peers: plan.conflict.peers,
    };
    await reviews.deconflict(tracker, input);
    return { threadId: current.thread, branch: current.branch };
  };
}

async function defaultStopSessions(tracker: Tracker, targets: StopTarget[]): Promise<StopResult> {
  const localTargets = targets.filter((t) => t.target !== "session");
  const sessionTargets = targets.filter((t) => t.target === "session");
  const failures: { key: string; message: string }[] = [];
  if (localTargets.length > 0) {
    const localResult = await stopIssues(tracker, localTargets, async () => {
      throw new Problem("Local stop should not connect to T3.");
    });
    if ("failures" in localResult) failures.push(...localResult.failures);
  }
  for (const target of sessionTargets) {
    failures.push({
      key: target.key,
      message: "Connect T3 authorization to interrupt active T3 sessions.",
    });
  }
  return { failures };
}

export class FactoryEngine {
  readonly pool = new ProviderPool();
  private readonly activeVerifies = new Map<number, AbortController>();
  private readonly activeVerifyMeta = new Map<number, ActiveVerifyMeta>();
  private readonly backgroundTasks = new Map<number, Promise<void>>();
  private readonly lastUsageRefreshByWorkspace = new Map<Workspace, number>();
  private readonly spendTodayByWorkspace = new Map<Workspace, number>();
  private tickPromise: Promise<FactoryTickStats> | null = null;
  private retickRequested = false;
  private readonly syncStages: boolean;
  private readonly pollThreadsFn: typeof readT3ThreadStates;
  private readonly launchImplementFn: NonNullable<FactoryEngineDeps["launchImplement"]>;
  private readonly launchReviewFn: NonNullable<FactoryEngineDeps["launchReview"]>;
  private readonly runVerifyFn: typeof runVerifyCommand;
  private readonly inspectWorktreeFn: NonNullable<FactoryEngineDeps["inspectWorktree"]>;
  private readonly integratePrFn: NonNullable<FactoryEngineDeps["integratePr"]>;
  private readonly deconflictPrFn: NonNullable<FactoryEngineDeps["deconflictPr"]>;
  private readonly stopSessionsFn: NonNullable<FactoryEngineDeps["stopSessions"]>;

  constructor(
    private readonly db: Database,
    private readonly deps: FactoryEngineDeps = {},
  ) {
    this.syncStages = deps.syncStages ?? false;
    this.pollThreadsFn = deps.pollThreads ?? readT3ThreadStates;
    this.launchImplementFn = deps.launchImplement ?? defaultLaunchImplement;
    this.launchReviewFn = deps.launchReview ?? defaultLaunchReview;
    this.runVerifyFn = deps.runVerify ?? runVerifyCommand;
    this.inspectWorktreeFn = deps.inspectWorktree ?? inspectChanges;
    this.integratePrFn = deps.integratePr ?? defaultIntegratePr(db);
    this.deconflictPrFn = deps.deconflictPr ?? defaultDeconflictPr(db);
    this.stopSessionsFn = deps.stopSessions ?? defaultStopSessions;
  }

  async waitForIdle(): Promise<void> {
    while (this.tickPromise || this.backgroundTasks.size > 0) {
      const pending: Promise<unknown>[] = [];
      if (this.tickPromise) pending.push(this.tickPromise.catch(() => {}));
      for (const task of this.backgroundTasks.values()) pending.push(task.catch(() => {}));
      await Promise.allSettled(pending);
    }
  }

  shutdown(): void {
    for (const controller of this.activeVerifies.values()) {
      controller.abort();
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private listWorkspaces(): Workspace[] {
    return (this.db.prepare("SELECT id FROM workspaces ORDER BY rowid").all() as { id: unknown }[]).map(
      (row) => String(row.id),
    );
  }

  private countActiveByProvider(workspace?: Workspace): Map<string, number> {
    const whereWorkspace = workspace === undefined ? "" : "p.workspace=? AND ";
    const sql = `SELECT r.provider,count(*) AS cnt
      FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
      WHERE ${whereWorkspace}p.archived=0 AND r.status IN ('leased','running') AND r.provider IS NOT NULL
      GROUP BY r.provider`;
    const rows = (
      workspace === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(workspace)
    ) as { provider: unknown; cnt: unknown }[];
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(String(row.provider), Number(row.cnt));
    return counts;
  }

  private effectiveSpendToday(workspace: Workspace): number {
    const todayUtcStart = `${this.nowIso().slice(0, 10)}T00:00:00.000Z`;
    const row = this.db
      .prepare(
        `SELECT coalesce(sum(coalesce(r.costUsd,0)),0) AS spend
         FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
         WHERE p.workspace=? AND p.archived=0 AND coalesce(r.finishedAt,r.createdAt)>=?`,
      )
      .get(workspace, todayUtcStart);
    return Math.max(this.spendTodayByWorkspace.get(workspace) ?? 0, Number(row?.spend ?? 0));
  }

  private isIssueBlocked(tracker: Tracker, issue: Issue): boolean {
    if (!issue.blockedBy) return false;
    const row = tracker.db.prepare("SELECT status FROM issues WHERE key=?").get(issue.blockedBy) as
      | { status?: unknown }
      | undefined;
    return !row || (row.status !== "Done" && row.status !== "Canceled");
  }

  private priorDeconflictCount(issueKey: string): number {
    const sinceId = Number(
      this.db
        .prepare("SELECT max(id) AS id FROM factory_runs WHERE issueKey=? AND stage='implement'")
        .get(issueKey)?.id ?? 0,
    );
    const row = this.db
      .prepare(
        "SELECT count(*) AS cnt FROM factory_runs WHERE issueKey=? AND stage='deconflict' AND id>?",
      )
      .get(issueKey, sinceId);
    return Number(row?.cnt ?? 0);
  }

  private leaseRun(
    tracker: Tracker,
    run: FactoryRun,
    leaseMs: number,
    expectedStatuses: readonly FactoryRunStatus[] = ["queued", "retry_wait"],
  ): FactoryRun | null {
    const nowMs = this.now();
    if (run.nextRetryAt !== null) {
      const retryAtMs = Date.parse(run.nextRetryAt);
      if (Number.isFinite(retryAtMs) && retryAtMs > nowMs) return null;
      // Clear nextRetryAt when an injected clock runs ahead of wall-clock Date.now() inside Tracker.leaseFactoryRun.
      if (Number.isFinite(retryAtMs) && retryAtMs > Date.now()) {
        if (!tracker.updateFactoryRun(run.id, { nextRetryAt: null }, run.leaseUntil)) return null;
      }
    }
    return tracker.leaseFactoryRun(run.id, leaseMs, expectedStatuses);
  }

  private updateRunningT3Run(
    tracker: Tracker,
    run: FactoryRun,
    patch: FactoryRunPatch,
  ): FactoryRun | null {
    if (!run.threadId) return null;
    return transaction(this.db, () => {
      const currentRow = this.db
        .prepare(`${SELECT_SCOPED_RUN} AND p.workspace=? AND r.id=?`)
        .get(tracker.space, run.id);
      if (!currentRow) return null;
      const current = scopedRunFromRow(currentRow).run;
      if (current.status !== "running" || current.threadId !== run.threadId) return null;

      const next: FactoryRun = {
        ...current,
        stage: patch.stage !== undefined ? patch.stage : current.stage,
        attempt: patch.attempt !== undefined ? patch.attempt : current.attempt,
        maxAttempts: patch.maxAttempts !== undefined ? patch.maxAttempts : current.maxAttempts,
        status: patch.status !== undefined ? patch.status : current.status,
        provider: patch.provider !== undefined ? patch.provider : current.provider,
        model: patch.model !== undefined ? patch.model : current.model,
        threadId: patch.threadId !== undefined ? patch.threadId : current.threadId,
        branch: patch.branch !== undefined ? patch.branch : current.branch,
        worktreePath: patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
        baseSha: patch.baseSha !== undefined ? patch.baseSha : current.baseSha,
        headSha: patch.headSha !== undefined ? patch.headSha : current.headSha,
        treeSha: patch.treeSha !== undefined ? patch.treeSha : current.treeSha,
        leaseUntil: patch.leaseUntil !== undefined ? patch.leaseUntil : current.leaseUntil,
        nextRetryAt: patch.nextRetryAt !== undefined ? patch.nextRetryAt : current.nextRetryAt,
        costUsd: patch.costUsd !== undefined ? patch.costUsd : current.costUsd,
        summary: patch.summary !== undefined ? patch.summary : current.summary,
        error: patch.error !== undefined ? patch.error : current.error,
        startedAt: patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt,
      };

      const result = this.db
        .prepare(
          `UPDATE factory_runs
           SET stage=?,attempt=?,maxAttempts=?,status=?,provider=?,model=?,threadId=?,
               branch=?,worktreePath=?,baseSha=?,headSha=?,treeSha=?,leaseUntil=?,nextRetryAt=?,
               costUsd=?,summary=?,error=?,startedAt=?,finishedAt=?
           WHERE id=? AND status='running' AND threadId=?`,
        )
        .run(
          next.stage,
          next.attempt,
          next.maxAttempts,
          next.status,
          next.provider,
          next.model,
          next.threadId,
          next.branch,
          next.worktreePath,
          next.baseSha,
          next.headSha,
          next.treeSha,
          next.leaseUntil,
          next.nextRetryAt,
          next.costUsd,
          next.summary,
          next.error,
          next.startedAt,
          next.finishedAt,
          run.id,
          run.threadId,
        );
      if (!result.changes) return null;
      tracker.touch();
      const updatedRow = this.db
        .prepare(`${SELECT_SCOPED_RUN} AND p.workspace=? AND r.id=?`)
        .get(tracker.space, run.id);
      return updatedRow ? scopedRunFromRow(updatedRow).run : null;
    });
  }

  private releaseResolvingGroup(tracker: Tracker, key: string, completed: boolean): void {
    const nowIso = this.nowIso();
    const message = completed
      ? `T3 finished working on ${key}. Review this PR before publishing.`
      : `Conflict resolution on ${key} stopped. Check T3 before reviewing.`;
    transaction(this.db, () => {
      const group = this.db
        .prepare(
          "UPDATE pull_requests SET status='Needs attention',message=?,resolvingKey=NULL WHERE resolvingKey=? RETURNING key",
        )
        .all(message, key) as { key: unknown }[];
      if (!group.length) return;
      const defaultReviewer = tracker.settings().name || "You";
      for (const row of group) {
        const affectedKey = String(row.key);
        if (completed && affectedKey === key) continue;
        const affected = tracker.get(affectedKey);
        if (affected.status !== "In progress" || affected.archived || closed(affected)) continue;
        const reviewer = affected.reviewer || defaultReviewer;
        this.db
          .prepare(
            "UPDATE issues SET status='In review',agent=NULL,reviewer=?,version=version+1,updated=? WHERE key=?",
          )
          .run(reviewer, nowIso, affectedKey);
        this.db
          .prepare("INSERT INTO alerts(key,message,time) VALUES(?,?,?)")
          .run(affectedKey, `${affectedKey} · ${message}`, nowIso);
        this.db
          .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Factory','changed',?,?)")
          .run(affectedKey, `Moved to In review: ${message}`, nowIso);
      }
      tracker.touch();
    });
  }

  private hasFreshPassedVerify(issueKey: string): boolean {
    const latestWorkId = Number(
      this.db
        .prepare(
          "SELECT coalesce(max(id),0) AS id FROM factory_runs WHERE issueKey=? AND stage IN ('implement','deconflict')",
        )
        .get(issueKey)?.id ?? 0,
    );
    const latestPassedVerifyId = Number(
      this.db
        .prepare(
          "SELECT coalesce(max(id),0) AS id FROM factory_runs WHERE issueKey=? AND stage='verify' AND status='passed'",
        )
        .get(issueKey)?.id ?? 0,
    );
    return latestPassedVerifyId > latestWorkId;
  }

  private hasFreshPassedReview(issueKey: string): boolean {
    const latestPreReviewId = Number(
      this.db
        .prepare(
          "SELECT coalesce(max(id),0) AS id FROM factory_runs WHERE issueKey=? AND stage IN ('implement','deconflict','verify')",
        )
        .get(issueKey)?.id ?? 0,
    );
    const latestPassedReviewId = Number(
      this.db
        .prepare(
          "SELECT coalesce(max(id),0) AS id FROM factory_runs WHERE issueKey=? AND stage='review' AND status='passed'",
        )
        .get(issueKey)?.id ?? 0,
    );
    return latestPassedReviewId > latestPreReviewId;
  }

  private rerouteIntegrateRun(
    tracker: Tracker,
    leased: FactoryRun,
    issue: Issue,
    config: FactoryConfig,
    targetStage: "verify" | "review",
    reason: string,
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
  ): void {
    const canceled = tracker.updateFactoryRun(
      leased.id,
      {
        status: "canceled",
        leaseUntil: 0,
        nextRetryAt: null,
        finishedAt: this.nowIso(),
        summary: reason,
        error: null,
      },
      leased.leaseUntil,
    );
    if (!canceled) return;
    this.insertFollowUpRun(tracker, {
      issueKey: issue.key,
      stage: targetStage,
      attempt: Math.min(leased.attempt, config.maxAttempts),
      maxAttempts: config.maxAttempts,
      provider: leased.provider,
      model: leased.model,
      threadId: leased.threadId,
      branch: leased.branch,
      worktreePath: leased.worktreePath,
      baseSha: leased.baseSha,
      headSha: leased.headSha,
      treeSha: leased.treeSha,
    });
    stats.advanced++;
    mutated.add(tracker.space);
  }

  private async resolveVerifyWorktree(
    tracker: Tracker,
    run: FactoryRun,
    issue: Issue,
  ): Promise<string | null> {
    const projectPath = tracker.project(issue.project).path?.trim() || null;
    const forbiddenPaths = new Set<string>();
    let projectRoot: string | null = null;
    if (projectPath) {
      forbiddenPaths.add(resolve(projectPath));
      try {
        forbiddenPaths.add(await realpath(projectPath));
      } catch {}
      try {
        projectRoot = await repoRoot(projectPath);
        forbiddenPaths.add(resolve(projectRoot));
        try {
          forbiddenPaths.add(await realpath(projectRoot));
        } catch {}
      } catch {
        projectRoot = null;
      }
    }

    let candidate = run.worktreePath?.trim() || null;
    if (!candidate) {
      const branch = run.branch?.trim() || session(tracker, issue.key)?.branch?.trim() || null;
      if (branch && projectRoot) {
        try {
          candidate =
            (
              await git(projectRoot, "for-each-ref", "--format=%(worktreepath)", `refs/heads/${branch}`)
            ).trim() || null;
        } catch {
          candidate = null;
        }
      }
    }
    if (!candidate) return null;

    if (forbiddenPaths.size > 0) {
      const normalizedCandidate = resolve(candidate);
      if (forbiddenPaths.has(normalizedCandidate)) return null;
      try {
        const realCandidate = await realpath(candidate);
        if (forbiddenPaths.has(realCandidate)) return null;
      } catch {}
    }
    return candidate;
  }

  private async runStageTasks(
    tasks: readonly { runId: number; workspace: Workspace; execute: () => Promise<void> }[],
  ): Promise<void> {
    if (!tasks.length) return;
    if (this.syncStages) {
      await Promise.allSettled(tasks.map((task) => task.execute()));
      return;
    }
    for (const task of tasks) {
      const promise = (async () => {
        try {
          await task.execute();
        } catch {
          // Stage tasks record their own errors and transitions.
        } finally {
          this.backgroundTasks.delete(task.runId);
          this.deps.onChange?.(task.workspace);
        }
      })();
      this.backgroundTasks.set(task.runId, promise);
    }
  }

  private recordAlert(tracker: Tracker, key: string, message: string): void {
    const nowIso = this.nowIso();
    transaction(this.db, () => {
      this.db
        .prepare("INSERT INTO alerts(key,message,time) VALUES(?,?,?)")
        .run(key, `${key} · ${message}`, nowIso);
      tracker.touch();
    });
  }

  private transitionIssueToInProgress(tracker: Tracker, key: string, note: string): void {
    const nowIso = this.nowIso();
    transaction(this.db, () => {
      const issue = tracker.get(key);
      if (closed(issue) || issue.archived) return;
      if (issue.status === "Backlog" || issue.status === "Todo") {
        this.db
          .prepare("UPDATE issues SET status='In progress',updated=?,version=version+1 WHERE key=?")
          .run(nowIso, key);
        this.db
          .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Factory','changed',?,?)")
          .run(key, note, nowIso);
        tracker.touch();
      }
    });
  }

  private transitionIssueToReview(
    tracker: Tracker,
    key: string,
    reason: string,
    alertMessage?: string,
  ): void {
    const nowIso = this.nowIso();
    transaction(this.db, () => {
      const issue = tracker.get(key);
      if (closed(issue) || issue.archived) return;
      const reviewer = issue.reviewer || tracker.settings().name || "You";
      if (issue.status === "In progress" || issue.status === "Todo" || issue.status === "Backlog") {
        this.db
          .prepare(
            "UPDATE issues SET status='In review',agent=NULL,reviewer=?,updated=?,version=version+1 WHERE key=?",
          )
          .run(reviewer, nowIso, key);
        this.db
          .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Factory','changed',?,?)")
          .run(key, `Moved to In review: ${reason}`, nowIso);
      }
      if (alertMessage) {
        this.db
          .prepare("INSERT INTO alerts(key,message,time) VALUES(?,?,?)")
          .run(key, `${key} · ${alertMessage}`, nowIso);
      }
      tracker.touch();
    });
  }

  private confirmIssueDone(tracker: Tracker, key: string, message: string): void {
    const nowIso = this.nowIso();
    transaction(this.db, () => {
      if (tracker.get(key).status === "Done") return;
      this.db
        .prepare("UPDATE issues SET status='Done',agent=NULL,updated=?,version=version+1 WHERE key=?")
        .run(nowIso, key);
      this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(key);
      this.db
        .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Factory','git',?,?)")
        .run(key, message, nowIso);
      tracker.touch();
    });
  }

  private insertFollowUpRun(
    tracker: Tracker,
    params: {
      issueKey: string;
      stage: FactoryStage;
      attempt: number;
      maxAttempts: number;
      status?: FactoryRunStatus;
      provider?: string | null;
      model?: string | null;
      threadId?: string | null;
      branch?: string | null;
      worktreePath?: string | null;
      baseSha?: string | null;
      headSha?: string | null;
      treeSha?: string | null;
      summary?: string | null;
      error?: string | null;
      finishedAt?: string | null;
    },
  ): FactoryRun | null {
    const nowIso = this.nowIso();
    const status = params.status ?? "queued";
    return transaction(this.db, () => {
      const issue = tracker.get(params.issueKey);
      if (closed(issue) || issue.archived || issue.example) return null;
      if (
        status === "queued" ||
        status === "leased" ||
        status === "running" ||
        status === "retry_wait"
      ) {
        const active = this.db
          .prepare(
            "SELECT 1 FROM factory_runs WHERE issueKey=? AND status IN ('queued','leased','running','retry_wait') LIMIT 1",
          )
          .get(params.issueKey);
        if (active) return null;
      }
      const inserted = this.db
        .prepare(
          `INSERT INTO factory_runs(
            issueKey,stage,attempt,maxAttempts,status,provider,model,threadId,
            branch,worktreePath,baseSha,headSha,treeSha,summary,error,createdAt,finishedAt
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          params.issueKey,
          params.stage,
          params.attempt,
          params.maxAttempts,
          status,
          params.provider ?? null,
          params.model ?? null,
          params.threadId ?? null,
          params.branch ?? null,
          params.worktreePath ?? null,
          params.baseSha ?? null,
          params.headSha ?? null,
          params.treeSha ?? null,
          params.summary ?? null,
          params.error ?? null,
          nowIso,
          params.finishedAt ?? null,
        );
      tracker.touch();
      const row = this.db
        .prepare(`${SELECT_SCOPED_RUN} AND r.id=?`)
        .get(Number(inserted.lastInsertRowid));
      return row ? scopedRunFromRow(row).run : null;
    });
  }

  private advanceAfterPass(
    tracker: Tracker,
    issue: Issue,
    completedRun: FactoryRun,
    config: FactoryConfig,
    overrides?: Partial<Pick<FactoryRun, "branch" | "worktreePath" | "baseSha" | "headSha" | "treeSha">>,
  ): void {
    const next = nextPipelineStep(completedRun.stage, issue, config);
    const shared = {
      branch: overrides?.branch ?? completedRun.branch,
      worktreePath: overrides?.worktreePath ?? completedRun.worktreePath,
      baseSha: overrides?.baseSha ?? completedRun.baseSha,
      headSha: overrides?.headSha ?? completedRun.headSha,
      treeSha: overrides?.treeSha ?? completedRun.treeSha,
    };
    if (next.kind === "stage") {
      const attempt =
        next.stage === "integrate" ? this.priorDeconflictCount(issue.key) + 1 : completedRun.attempt;
      this.insertFollowUpRun(tracker, {
        issueKey: issue.key,
        stage: next.stage,
        attempt,
        maxAttempts: config.maxAttempts,
        provider: completedRun.provider,
        model: completedRun.model,
        threadId: next.stage === "verify" || next.stage === "review" ? completedRun.threadId : null,
        ...shared,
      });
      return;
    }
    if (next.kind === "imported_guard") {
      this.insertFollowUpRun(tracker, {
        issueKey: issue.key,
        stage: "integrate",
        attempt: 1,
        maxAttempts: config.maxAttempts,
        status: "needs_human",
        ...shared,
        summary: next.reason,
        error: next.reason,
        finishedAt: this.nowIso(),
      });
    }
    this.transitionIssueToReview(tracker, issue.key, next.reason, next.reason);
  }

  private providerResetsAt(provider: string, nowMs: number): string | null {
    return this.pool.health([`${provider}/_probe`], new Map(), nowMs)[0]?.resetsAt ?? null;
  }

  private computeCooldownRetryAt(config: FactoryConfig, issue: Issue, nowMs: number): string {
    const probe = this.pool.select({
      pool: config.providerPool,
      preferred: issue.modelOverride,
      activeByProvider: new Map(),
      now: nowMs,
    });
    if (probe.selection !== null) return new Date(nowMs).toISOString();
    return probe.waitUntil ?? new Date(nowMs + FALLBACK_COOLDOWN_MS).toISOString();
  }

  private computeReviewCooldownRetryAt(
    implementSelection: string,
    config: FactoryConfig,
    nowMs: number,
  ): string {
    const implementProvider = splitModelSelection(implementSelection).provider;
    const implementFamily = implementProvider ? providerFamily(implementProvider) : null;
    const reviewCandidates: string[] = [];
    if (config.reviewModel) reviewCandidates.push(config.reviewModel);
    for (const entry of config.providerPool) {
      const entryProvider = splitModelSelection(entry).provider;
      if (!entryProvider) continue;
      if (implementFamily !== null && providerFamily(entryProvider) === implementFamily) continue;
      reviewCandidates.push(entry);
    }
    const probe = this.pool.select({
      pool: reviewCandidates,
      activeByProvider: new Map(),
      now: nowMs,
    });
    if (probe.waitUntil) {
      const waitMs = Date.parse(probe.waitUntil);
      if (Number.isFinite(waitMs) && waitMs > nowMs) return probe.waitUntil;
    }
    return new Date(nowMs + FALLBACK_COOLDOWN_MS).toISOString();
  }

  private recordProviderLimit(
    tracker: Tracker,
    run: FactoryRun,
    issue: Issue,
    config: FactoryConfig,
    provider: string | null,
    kind: "Rate limited" | "Out of credits",
    message: string,
    nowMs: number,
    mutated: Set<Workspace>,
    deferredThisTick: Set<number>,
    expectedLeaseUntil?: number,
    clearThreadId = false,
    computeRetryAt?: () => string,
  ): boolean {
    if (provider) {
      const resetsAt = this.providerResetsAt(provider, nowMs);
      if (kind === "Rate limited") this.pool.markRateLimited(provider, resetsAt, nowMs);
      else this.pool.markOutOfCredits(provider, resetsAt, nowMs);
    }
    const nextRetryAt = computeRetryAt
      ? computeRetryAt()
      : this.computeCooldownRetryAt(config, issue, nowMs);
    const patch: FactoryRunPatch = {
      status: "retry_wait",
      leaseUntil: 0,
      nextRetryAt,
      error: message,
      ...(clearThreadId ? { threadId: null } : {}),
    };
    const updated =
      expectedLeaseUntil !== undefined
        ? tracker.updateFactoryRun(run.id, patch, expectedLeaseUntil)
        : this.updateRunningT3Run(tracker, run, patch);
    if (!updated) return false;
    deferredThisTick.add(updated.id);
    mutated.add(tracker.space);
    return true;
  }

  private escalateRun(
    tracker: Tracker,
    run: FactoryRun,
    issue: Issue,
    message: string,
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    extraPatch: FactoryRunPatch = {},
    alertMessage = message,
  ): boolean {
    const escalated = tracker.updateFactoryRun(
      run.id,
      {
        status: "needs_human",
        leaseUntil: 0,
        nextRetryAt: null,
        finishedAt: this.nowIso(),
        summary: message,
        error: message,
        ...extraPatch,
      },
      run.leaseUntil,
    );
    if (!escalated) return false;
    this.transitionIssueToReview(tracker, issue.key, alertMessage, alertMessage);
    stats.advanced++;
    mutated.add(tracker.space);
    return true;
  }

  private retryImplementOrEscalate(
    tracker: Tracker,
    run: FactoryRun,
    issue: Issue,
    tail: string,
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    extraPatch: FactoryRunPatch = {},
    worktreePath: string | null = run.worktreePath,
    escalateAlert = tail,
  ): void {
    if (run.attempt < run.maxAttempts) {
      const failed = tracker.updateFactoryRun(
        run.id,
        {
          status: "failed",
          leaseUntil: 0,
          finishedAt: this.nowIso(),
          summary: tail,
          error: tail,
          ...extraPatch,
        },
        run.leaseUntil,
      );
      if (failed) {
        this.insertFollowUpRun(tracker, {
          issueKey: issue.key,
          stage: "implement",
          attempt: run.attempt + 1,
          maxAttempts: run.maxAttempts,
          branch: run.branch,
          worktreePath,
          summary: tail,
          error: tail,
        });
        stats.advanced++;
        mutated.add(tracker.space);
      }
      return;
    }
    this.escalateRun(tracker, run, issue, tail, stats, mutated, extraPatch, escalateAlert);
  }

  async tick(): Promise<FactoryTickStats> {
    if (this.tickPromise) return this.tickPromise;
    const execute = async (): Promise<FactoryTickStats> => {
      let stats = await this.runTick();
      while (this.retickRequested) {
        this.retickRequested = false;
        stats = await this.runTick();
      }
      return stats;
    };
    this.tickPromise = execute().finally(() => {
      this.tickPromise = null;
    });
    return this.tickPromise;
  }

  private requestTick(): Promise<FactoryTickStats> {
    if (this.tickPromise) {
      this.retickRequested = true;
      return this.tickPromise;
    }
    return this.tick();
  }

  private async triggerActionTick(): Promise<void> {
    if (this.syncStages) {
      if (this.tickPromise) await this.tickPromise.catch(() => {});
      await this.tick();
      return;
    }
    void this.requestTick().catch(() => {});
  }

  private async runTick(): Promise<FactoryTickStats> {
    const stats: FactoryTickStats = {
      reconciled: 0,
      advanced: 0,
      dispatched: 0,
      integrated: 0,
      errors: [],
    };
    const mutated = new Set<Workspace>();
    const deferredThisTick = new Set<number>();
    const workspaces = this.listWorkspaces();

    this.recoverExpiredLeases(stats, mutated);
    await this.refreshUsageLimits(workspaces, stats);
    await this.reconcileRunningT3Runs(stats, mutated, deferredThisTick);
    await this.executeVerifyRuns(workspaces, stats, mutated, deferredThisTick);
    await this.executeReviewRuns(workspaces, stats, mutated, deferredThisTick);
    await this.executeIntegrateRuns(workspaces, stats, mutated, deferredThisTick);
    await this.dispatchQueuedRuns(workspaces, stats, mutated, deferredThisTick);

    if (this.deps.runDueCrons) {
      try {
        await this.deps.runDueCrons();
      } catch (error) {
        stats.errors.push(`Cron tick failed: ${errorMessage(error)}`);
      }
    }

    for (const workspace of mutated) this.deps.onChange?.(workspace);
    return stats;
  }

  private recoverExpiredLeases(stats: FactoryTickStats, mutated: Set<Workspace>): void {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const expired = this.db
      .prepare(
        `${SELECT_SCOPED_RUN} AND r.status='leased' AND r.leaseUntil>0 AND r.leaseUntil<? ORDER BY r.id ASC`,
      )
      .all(nowMs)
      .map(scopedRunFromRow);

    for (const { workspace, run } of expired) {
      if (this.activeVerifies.has(run.id) || this.backgroundTasks.has(run.id)) continue;
      const tracker = new Tracker(this.db, workspace);
      const issue = tracker.get(run.issueKey);
      if (closed(issue) || issue.archived) {
        const canceled = tracker.updateFactoryRun(
          run.id,
          {
            status: "canceled",
            leaseUntil: 0,
            nextRetryAt: null,
            finishedAt: nowIso,
            error: "Issue closed while run was leased.",
          },
          run.leaseUntil,
        );
        if (canceled) {
          if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
          stats.reconciled++;
          mutated.add(workspace);
        }
        continue;
      }
      if (run.attempt >= run.maxAttempts) {
        const escalated = tracker.updateFactoryRun(
          run.id,
          {
            status: "needs_human",
            leaseUntil: 0,
            nextRetryAt: null,
            finishedAt: nowIso,
            error: `Lease expired on ${run.stage} after ${run.attempt} attempt(s).`,
          },
          run.leaseUntil,
        );
        if (escalated) {
          if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
          this.recordAlert(tracker, issue.key, `Factory ${run.stage} lease expired`);
          stats.reconciled++;
          mutated.add(workspace);
        }
      } else {
        const recovered = tracker.updateFactoryRun(
          run.id,
          {
            status: "retry_wait",
            attempt: run.attempt + 1,
            leaseUntil: 0,
            nextRetryAt: null,
            error: `Recovered expired lease on ${run.stage}.`,
          },
          run.leaseUntil,
        );
        if (recovered) {
          if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
          stats.reconciled++;
          mutated.add(workspace);
        }
      }
    }
  }

  private async refreshUsageLimits(
    workspaces: readonly Workspace[],
    stats: FactoryTickStats,
  ): Promise<void> {
    if (!this.deps.readUsageLimits) return;
    const nowMs = this.now();
    for (const workspace of workspaces) {
      const last = this.lastUsageRefreshByWorkspace.get(workspace);
      if (last !== undefined && nowMs - last < USAGE_REFRESH_INTERVAL_MS) continue;
      try {
        const result = await this.deps.readUsageLimits(workspace);
        this.lastUsageRefreshByWorkspace.set(workspace, nowMs);
        this.spendTodayByWorkspace.set(workspace, result.spendTodayUsd);
        if (result.limits.length > 0) this.pool.ingestLimits(result.limits, nowMs);
      } catch (error) {
        stats.errors.push(`Usage refresh (${workspace}): ${errorMessage(error)}`);
      }
    }
  }

  private async reconcileRunningT3Runs(
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    deferredThisTick: Set<number>,
  ): Promise<void> {
    const running = this.db
      .prepare(
        `${SELECT_SCOPED_RUN} AND r.status='running' AND r.stage IN ('implement','deconflict') AND r.threadId IS NOT NULL ORDER BY r.id ASC`,
      )
      .all()
      .map(scopedRunFromRow);
    const threadIds = running
      .map((entry) => entry.run.threadId)
      .filter((id): id is string => id !== null);
    if (!threadIds.length) return;

    let pollResult: Awaited<ReturnType<typeof readT3ThreadStates>>;
    try {
      pollResult = await this.pollThreadsFn(threadIds);
    } catch (error) {
      stats.errors.push(`T3 thread poll failed: ${errorMessage(error)}`);
      return;
    }
    if (pollResult.source !== "sqlite") return;

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const deletedThreadIds = (pollResult as { deletedThreadIds?: ReadonlySet<string> }).deletedThreadIds;

    for (const { workspace, run } of running) {
      if (!run.threadId) continue;
      const isDeleted = Boolean(deletedThreadIds?.has(run.threadId));
      let snapshot = pollResult.threads.get(run.threadId);
      if (!snapshot || isDeleted) {
        const startedMs = Date.parse(run.startedAt ?? run.createdAt);
        const graceElapsed = Number.isFinite(startedMs) && nowMs - startedMs >= MISSING_THREAD_GRACE_MS;
        if (!isDeleted && !graceElapsed) continue;
        snapshot = {
          threadId: run.threadId,
          status: "Stopped",
          branch: run.branch,
          pendingRequestCount: 0,
          updatedAt: nowIso,
          error: isDeleted
            ? "T3 thread was deleted before completion."
            : "T3 thread missing from T3 state after grace period.",
        };
      }

      const tracker = new Tracker(this.db, workspace);
      const issue = tracker.get(run.issueKey);
      const config = tracker.factoryConfig(issue.project);

      if (closed(issue) || issue.archived) {
        if (
          this.updateRunningT3Run(tracker, run, {
            status: "canceled",
            leaseUntil: 0,
            finishedAt: nowIso,
            error: "Issue closed while running.",
          })
        ) {
          if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
          stats.reconciled++;
          mutated.add(workspace);
        }
        continue;
      }

      if (snapshot.status.toLowerCase() === "completed") {
        const branch = snapshot.branch ?? run.branch;
        const passed = this.updateRunningT3Run(tracker, run, {
          status: "passed",
          leaseUntil: 0,
          nextRetryAt: null,
          branch,
          finishedAt: nowIso,
          error: null,
          summary: run.summary ?? `Completed ${run.stage}`,
        });
        if (!passed) continue;
        if (passed.provider) this.pool.markSuccess(passed.provider, nowMs);
        this.syncResolutionSession(issue.key, run.threadId, "completed", null);
        if (passed.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, true);
        this.advanceAfterPass(tracker, tracker.get(issue.key), passed, config, { branch });
        stats.reconciled++;
        stats.advanced++;
        mutated.add(workspace);
        continue;
      }

      if (snapshot.status === "Rate limited" || snapshot.status === "Out of credits") {
        const provider = run.provider ?? (run.model ? splitModelSelection(run.model).provider : null);
        const updated = this.recordProviderLimit(
          tracker,
          run,
          issue,
          config,
          provider,
          snapshot.status,
          snapshot.error ?? snapshot.status,
          nowMs,
          mutated,
          deferredThisTick,
          undefined,
          true,
        );
        if (updated) {
          this.syncResolutionSession(issue.key, run.threadId, snapshot.status, snapshot.error);
          if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
          stats.reconciled++;
        }
        continue;
      }

      if (snapshot.status === "Waiting for input") {
        const message = snapshot.error ?? "T3 session is waiting for human input.";
        if (
          this.updateRunningT3Run(tracker, run, {
            status: "needs_human",
            leaseUntil: 0,
            nextRetryAt: null,
            finishedAt: nowIso,
            error: message,
          })
        ) {
          this.syncResolutionSession(issue.key, run.threadId, "Waiting for input", snapshot.error);
          if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
          this.recordAlert(tracker, issue.key, message);
          stats.reconciled++;
          mutated.add(workspace);
        }
        continue;
      }

      if (snapshot.status === "Failed" || snapshot.status === "Stopped") {
        const message = snapshot.error ?? `T3 session ${snapshot.status.toLowerCase()}.`;
        if (run.attempt < run.maxAttempts) {
          const updated = this.updateRunningT3Run(tracker, run, {
            status: "retry_wait",
            attempt: run.attempt + 1,
            leaseUntil: 0,
            nextRetryAt: new Date(nowMs + retryBackoffMs(run.attempt)).toISOString(),
            threadId: null,
            summary: message,
            error: message,
          });
          if (updated) {
            this.syncResolutionSession(issue.key, run.threadId, snapshot.status, snapshot.error);
            if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
            deferredThisTick.add(updated.id);
            stats.reconciled++;
            mutated.add(workspace);
          }
        } else {
          const updated = this.updateRunningT3Run(tracker, run, {
            status: "needs_human",
            leaseUntil: 0,
            nextRetryAt: null,
            finishedAt: nowIso,
            error: message,
          });
          if (updated) {
            this.syncResolutionSession(issue.key, run.threadId, snapshot.status, snapshot.error);
            if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
            this.transitionIssueToReview(tracker, issue.key, message, message);
            stats.reconciled++;
            mutated.add(workspace);
          }
        }
        continue;
      }

      if (snapshot.branch && snapshot.branch !== run.branch) {
        if (
          this.updateRunningT3Run(tracker, run, {
            status: "running",
            leaseUntil: 0,
            branch: snapshot.branch,
          })
        ) {
          mutated.add(workspace);
        }
      }
    }
  }

  private syncResolutionSession(
    issueKey: string,
    threadId: string,
    status: string,
    reason: string | null,
  ): void {
    this.db
      .prepare("UPDATE resolution_sessions SET status=?,reason=? WHERE key=? AND thread=?")
      .run(status, reason, issueKey, threadId);
  }

  private workspaceState(tracker: Tracker): WorkspaceState {
    const persisted = tracker.factories();
    const defaultConfig = persisted.find((c) => c.project === null) ?? tracker.factoryConfig(null);
    const activeRows = this.db
      .prepare(
        `${SELECT_SCOPED_RUN} AND p.workspace=? AND r.status IN ('queued','leased','running','retry_wait') ORDER BY r.id ASC`,
      )
      .all(tracker.space)
      .map(scopedRunFromRow);
    let activeWorkspaceCount = 0;
    const activeByProject = new Map<string, number>();
    const activeIssueKeys = new Set<string>();
    const busyIntegrateProjects = new Set<string>();

    for (const { project, run } of activeRows) {
      if (run.status === "leased" || run.status === "running") {
        activeWorkspaceCount++;
        activeByProject.set(project, (activeByProject.get(project) ?? 0) + 1);
        activeIssueKeys.add(run.issueKey);
        if (run.stage === "integrate") busyIntegrateProjects.add(project);
      }
    }

    const configByProject = new Map<string, FactoryConfig>();
    const configFor = (project: string) => {
      let cached = configByProject.get(project);
      if (!cached) {
        cached = tracker.factoryConfig(project);
        configByProject.set(project, cached);
      }
      return cached;
    };

    return {
      defaultConfig,
      workspaceCap: workspaceConcurrencyCap(persisted, defaultConfig),
      activeRows,
      activeWorkspaceCount,
      activeByProject,
      activeIssueKeys,
      busyIntegrateProjects,
      configFor,
      issuesByKey: new Map(tracker.issues().map((issue) => [issue.key, issue])),
    };
  }

  private collectStageCandidates(
    tracker: Tracker,
    state: WorkspaceState,
    stages: readonly FactoryStage[],
    requireRunningMode: boolean,
    nowMs: number,
    deferredThisTick: Set<number>,
    mutated: Set<Workspace>,
  ): QueueCandidate[] {
    const candidates: QueueCandidate[] = [];
    for (const { run } of state.activeRows) {
      if (!stages.includes(run.stage)) continue;
      if (run.status !== "queued" && run.status !== "retry_wait") continue;
      if (deferredThisTick.has(run.id) || !isDue(run, nowMs)) continue;
      const issue = state.issuesByKey.get(run.issueKey);
      if (!issue) continue;
      if (closed(issue) || issue.archived || issue.example) {
        const leased = this.leaseRun(tracker, run, DEFAULT_LEASE_MS);
        if (leased) {
          if (leased.stage === "integrate" && issue.prStatus === "Merged") {
            tracker.updateFactoryRun(
              leased.id,
              {
                status: "passed",
                leaseUntil: 0,
                finishedAt: this.nowIso(),
                summary: issue.prMessage ?? "PR merged into main.",
                error: null,
              },
              leased.leaseUntil,
            );
          } else {
            tracker.updateFactoryRun(
              leased.id,
              {
                status: "canceled",
                leaseUntil: 0,
                finishedAt: this.nowIso(),
                error: "Issue is no longer open.",
              },
              leased.leaseUntil,
            );
            if (leased.stage === "deconflict") {
              this.releaseResolvingGroup(tracker, issue.key, false);
            }
          }
          mutated.add(tracker.space);
        }
        continue;
      }
      if (issue.assignee !== "AI") continue;
      const config = state.configFor(issue.project);
      if (requireRunningMode ? config.mode !== "running" : config.mode === "paused") continue;
      candidates.push({ run, issue, config });
    }
    return candidates.sort(compareQueueCandidates);
  }

  private async executeVerifyRuns(
    workspaces: readonly Workspace[],
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    deferredThisTick: Set<number>,
  ): Promise<void> {
    const nowMs = this.now();
    const tasks: Array<{
      runId: number;
      workspace: Workspace;
      execute: () => Promise<void>;
    }> = [];

    for (const workspace of workspaces) {
      const tracker = new Tracker(this.db, workspace);
      const state = this.workspaceState(tracker);
      let activeWorkspace = state.activeWorkspaceCount;
      const candidates = this.collectStageCandidates(
        tracker,
        state,
        ["verify"],
        false,
        nowMs,
        deferredThisTick,
        mutated,
      );

      for (const { run, issue, config } of candidates) {
        if (activeWorkspace >= state.workspaceCap) break;
        if (state.activeIssueKeys.has(issue.key)) continue;
        const activeProj = state.activeByProject.get(issue.project) ?? 0;
        if (activeProj >= config.maxConcurrency) continue;

        const leased = this.leaseRun(tracker, run, VERIFY_LEASE_MS);
        if (!leased) continue;

        activeWorkspace++;
        state.activeByProject.set(issue.project, activeProj + 1);
        state.activeIssueKeys.add(issue.key);
        mutated.add(workspace);
        tasks.push({
          runId: leased.id,
          workspace,
          execute: async () => {
            const taskStats: FactoryTickStats = this.syncStages
              ? stats
              : { reconciled: 0, advanced: 0, dispatched: 0, integrated: 0, errors: [] };
            const taskMutated = this.syncStages ? mutated : new Set<Workspace>();
            const command = config.verifyCommand.trim();
            if (!command) {
              const passed = tracker.updateFactoryRun(
                leased.id,
                {
                  status: "passed",
                  leaseUntil: 0,
                  finishedAt: this.nowIso(),
                  summary: "No verify command configured.",
                },
                leased.leaseUntil,
              );
              if (passed) {
                this.advanceAfterPass(tracker, issue, passed, config);
                taskStats.advanced++;
                taskMutated.add(workspace);
              }
              return;
            }

            const controller = new AbortController();
            this.activeVerifies.set(leased.id, controller);
            this.activeVerifyMeta.set(leased.id, {
              workspace,
              project: issue.project,
              issueKey: issue.key,
            });

            let cwd: string | null;
            let result: VerifyResult;
            try {
              cwd = await this.resolveVerifyWorktree(tracker, leased, issue);
              if (!cwd) {
                this.escalateRun(
                  tracker,
                  leased,
                  issue,
                  "No isolated worktree found for verification",
                  taskStats,
                  taskMutated,
                );
                return;
              }
              result = await this.runVerifyFn({ cwd, command, signal: controller.signal });
            } catch (error) {
              if (controller.signal.aborted) {
                tracker.updateFactoryRun(
                  leased.id,
                  {
                    status: "canceled",
                    leaseUntil: 0,
                    finishedAt: this.nowIso(),
                    error: "Verification aborted.",
                  },
                  leased.leaseUntil,
                );
                taskMutated.add(workspace);
                return;
              }
              const message = errorMessage(error);
              taskStats.errors.push(`Verify (${issue.key}): ${message}`);
              this.escalateRun(tracker, leased, issue, message, taskStats, taskMutated);
              return;
            } finally {
              this.activeVerifies.delete(leased.id);
              this.activeVerifyMeta.delete(leased.id);
            }

            if (result.ok) {
              const passed = tracker.updateFactoryRun(
                leased.id,
                {
                  status: "passed",
                  leaseUntil: 0,
                  nextRetryAt: null,
                  worktreePath: cwd,
                  finishedAt: this.nowIso(),
                  error: null,
                  summary: formatVerifySummary(result),
                },
                leased.leaseUntil,
              );
              if (passed) {
                this.advanceAfterPass(tracker, issue, passed, config, { worktreePath: cwd });
                taskStats.advanced++;
                taskMutated.add(workspace);
              }
              return;
            }

            if (result.aborted) {
              tracker.updateFactoryRun(
                leased.id,
                {
                  status: "canceled",
                  leaseUntil: 0,
                  finishedAt: this.nowIso(),
                  error: "Verification aborted.",
                },
                leased.leaseUntil,
              );
              taskMutated.add(workspace);
              return;
            }

            const fallback = result.timedOut
              ? "Verification command timed out."
              : `Verification failed with exit code ${result.exitCode ?? "unknown"}.`;
            const tail = trimFailureTail(result.outputTail, fallback);
            this.retryImplementOrEscalate(
              tracker,
              leased,
              issue,
              tail,
              taskStats,
              taskMutated,
              { worktreePath: cwd },
              cwd,
              `Verification failed after ${leased.attempt} attempts`,
            );
          },
        });
      }
    }

    await this.runStageTasks(tasks);
  }

  private async executeReviewRuns(
    workspaces: readonly Workspace[],
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    deferredThisTick: Set<number>,
  ): Promise<void> {
    const nowMs = this.now();
    const tasks: Array<{
      runId: number;
      workspace: Workspace;
      execute: () => Promise<void>;
    }> = [];

    for (const workspace of workspaces) {
      const tracker = new Tracker(this.db, workspace);
      const state = this.workspaceState(tracker);
      let activeWorkspace = state.activeWorkspaceCount;
      const spendTodayUsd = this.effectiveSpendToday(workspace);
      const candidates = this.collectStageCandidates(
        tracker,
        state,
        ["review"],
        false,
        nowMs,
        deferredThisTick,
        mutated,
      );

      for (const { run, issue, config } of candidates) {
        if (activeWorkspace >= state.workspaceCap) break;
        if (state.activeIssueKeys.has(issue.key)) continue;
        const activeProj = state.activeByProject.get(issue.project) ?? 0;
        if (activeProj >= config.maxConcurrency) continue;

        const budget = config.dailyBudgetUsd ?? state.defaultConfig.dailyBudgetUsd;
        if (budget !== null && spendTodayUsd >= budget) continue;

        const implementSelection =
          run.provider && run.model
            ? `${run.provider}/${run.model}`
            : (issue.modelOverride ?? config.providerPool[0] ?? "");
        const reviewSelection =
          this.pool.selectReviewModel(
            implementSelection,
            config.reviewModel,
            config.providerPool,
            nowMs,
          ) ??
          (config.reviewModel &&
          this.pool.isAvailable(splitModelSelection(config.reviewModel).provider, nowMs)
            ? config.reviewModel
            : null);

        if (!reviewSelection) {
          tracker.updateFactoryRun(run.id, {
            status: "retry_wait",
            nextRetryAt: this.computeReviewCooldownRetryAt(implementSelection, config, nowMs),
            error: "Review model provider is in cooldown.",
          });
          deferredThisTick.add(run.id);
          mutated.add(workspace);
          continue;
        }

        const leased = this.leaseRun(tracker, run, DEFAULT_LEASE_MS);
        if (!leased) continue;

        const reviewParts = splitModelSelection(reviewSelection);
        const tagged =
          tracker.updateFactoryRun(
            leased.id,
            {
              provider: reviewParts.provider || leased.provider,
              model: reviewParts.model || leased.model,
            },
            leased.leaseUntil,
          ) ?? leased;

        activeWorkspace++;
        state.activeByProject.set(issue.project, activeProj + 1);
        state.activeIssueKeys.add(issue.key);
        mutated.add(workspace);
        tasks.push({
          runId: tagged.id,
          workspace,
          execute: async () => {
            const taskStats: FactoryTickStats = this.syncStages
              ? stats
              : { reconciled: 0, advanced: 0, dispatched: 0, integrated: 0, errors: [] };
            const taskMutated = this.syncStages ? mutated : new Set<Workspace>();
            const taskDeferred = this.syncStages ? deferredThisTick : new Set<number>();
            const { provider, model } = splitModelSelection(reviewSelection);
            let inspected: Snapshot | null = null;
            try {
              const project = tracker.project(issue.project);
              const current = session(tracker, issue.key);
              if (project.path && (current || this.deps.inspectWorktree)) {
                const targetSession: Session = current ?? {
                  model: reviewSelection,
                  key: issue.key,
                  thread: tagged.threadId,
                  branch: tagged.branch ?? "",
                  started: tagged.createdAt,
                  status: "completed",
                  link: null,
                };
                inspected = await this.inspectWorktreeFn(project.path, issue, targetSession);
              }
              const outcome = await this.launchReviewFn(tracker, tagged, reviewSelection, inspected);
              const metaPatch: FactoryRunPatch = {
                provider: provider || tagged.provider,
                model: model || tagged.model,
                threadId: outcome.threadId ?? tagged.threadId,
                costUsd: outcome.costUsd ?? tagged.costUsd,
              };

              if (outcome.ok) {
                if (provider) this.pool.markSuccess(provider, this.now());
                const passed = tracker.updateFactoryRun(
                  tagged.id,
                  {
                    ...metaPatch,
                    status: "passed",
                    leaseUntil: 0,
                    nextRetryAt: null,
                    baseSha: inspected?.base ?? tagged.baseSha,
                    headSha: inspected?.head ?? tagged.headSha,
                    treeSha: inspected?.tree ?? tagged.treeSha,
                    worktreePath: inspected?.worktree || tagged.worktreePath,
                    finishedAt: this.nowIso(),
                    error: null,
                    summary: outcome.summary,
                  },
                  tagged.leaseUntil,
                );
                if (passed) {
                  this.advanceAfterPass(tracker, issue, passed, config, {
                    worktreePath: inspected?.worktree || passed.worktreePath,
                    baseSha: inspected?.base ?? passed.baseSha,
                    headSha: inspected?.head ?? passed.headSha,
                    treeSha: inspected?.tree ?? passed.treeSha,
                  });
                  taskStats.advanced++;
                  taskMutated.add(workspace);
                }
                return;
              }

              const findings = trimFailureTail(outcome.summary, "Automated review requested changes.");
              if (outcome.escalate) {
                this.escalateRun(tracker, tagged, issue, findings, taskStats, taskMutated, metaPatch);
                return;
              }
              this.retryImplementOrEscalate(
                tracker,
                tagged,
                issue,
                findings,
                taskStats,
                taskMutated,
                metaPatch,
                inspected?.worktree || tagged.worktreePath,
              );
            } catch (error) {
              const message = errorMessage(error);
              const classified = normalizeT3Status("failed", 0, message);
              if (
                provider &&
                (classified.status === "Rate limited" || classified.status === "Out of credits")
              ) {
                const limitNow = this.now();
                this.recordProviderLimit(
                  tracker,
                  tagged,
                  issue,
                  config,
                  provider,
                  classified.status,
                  message,
                  limitNow,
                  taskMutated,
                  taskDeferred,
                  tagged.leaseUntil,
                  false,
                  () => this.computeReviewCooldownRetryAt(implementSelection, config, limitNow),
                );
                return;
              }
              taskStats.errors.push(`Review (${issue.key}): ${message}`);
              this.escalateRun(tracker, tagged, issue, message, taskStats, taskMutated);
            }
          },
        });
      }
    }

    await this.runStageTasks(tasks);
  }

  private async executeIntegrateRuns(
    workspaces: readonly Workspace[],
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    deferredThisTick: Set<number>,
  ): Promise<void> {
    const nowMs = this.now();
    const tasks: Array<{
      runId: number;
      workspace: Workspace;
      execute: () => Promise<void>;
    }> = [];

    for (const workspace of workspaces) {
      const tracker = new Tracker(this.db, workspace);
      const state = this.workspaceState(tracker);
      let activeWorkspace = state.activeWorkspaceCount;
      const candidates = this.collectStageCandidates(
        tracker,
        state,
        ["integrate"],
        false,
        nowMs,
        deferredThisTick,
        mutated,
      );

      for (const { run, issue, config } of candidates) {
        // Security guard: imported GitHub issues never auto-merge unless explicitly allowed.
        if (issue.source && !config.allowImportedAutoMerge) {
          const leased = this.leaseRun(tracker, run, INTEGRATE_LEASE_MS);
          if (leased) this.escalateRun(tracker, leased, issue, IMPORTED_GUARD_MESSAGE, stats, mutated);
          continue;
        }
        if (config.autonomy === "supervised") {
          const leased = this.leaseRun(tracker, run, INTEGRATE_LEASE_MS);
          if (leased) {
            this.escalateRun(tracker, leased, issue, SUPERVISED_GUARD_MESSAGE, stats, mutated);
          }
          continue;
        }
        if (config.verifyCommand.trim().length > 0 && !this.hasFreshPassedVerify(issue.key)) {
          const leased = this.leaseRun(tracker, run, INTEGRATE_LEASE_MS);
          if (leased) {
            this.rerouteIntegrateRun(
              tracker,
              leased,
              issue,
              config,
              "verify",
              "Verification required before integration.",
              stats,
              mutated,
            );
          }
          continue;
        }
        if (config.reviewModel && !this.hasFreshPassedReview(issue.key)) {
          const leased = this.leaseRun(tracker, run, INTEGRATE_LEASE_MS);
          if (leased) {
            this.rerouteIntegrateRun(
              tracker,
              leased,
              issue,
              config,
              "review",
              "Review required before integration.",
              stats,
              mutated,
            );
          }
          continue;
        }
        if (state.busyIntegrateProjects.has(issue.project)) continue;
        if (activeWorkspace >= state.workspaceCap) break;
        if (state.activeIssueKeys.has(issue.key)) continue;
        const activeProj = state.activeByProject.get(issue.project) ?? 0;
        if (activeProj >= config.maxConcurrency) continue;

        const leased = this.leaseRun(tracker, run, INTEGRATE_LEASE_MS);
        if (!leased) continue;

        state.busyIntegrateProjects.add(issue.project);
        activeWorkspace++;
        state.activeByProject.set(issue.project, activeProj + 1);
        state.activeIssueKeys.add(issue.key);
        mutated.add(workspace);
        tasks.push({
          runId: leased.id,
          workspace,
          execute: async () => {
            const taskStats: FactoryTickStats = this.syncStages
              ? stats
              : { reconciled: 0, advanced: 0, dispatched: 0, integrated: 0, errors: [] };
            const taskMutated = this.syncStages ? mutated : new Set<Workspace>();
            try {
              const outcome = await this.integratePrFn(tracker, leased, config);
              const nowAfter = this.now();
              const shaPatch: FactoryRunPatch = {
                headSha: outcome.headSha ?? leased.headSha,
                treeSha: outcome.treeSha ?? leased.treeSha,
              };

              if (outcome.status === "merged") {
                const passed = tracker.updateFactoryRun(
                  leased.id,
                  {
                    ...shaPatch,
                    status: "passed",
                    leaseUntil: 0,
                    nextRetryAt: null,
                    finishedAt: new Date(nowAfter).toISOString(),
                    error: null,
                    summary: outcome.message,
                  },
                  leased.leaseUntil,
                );
                if (passed) {
                  this.confirmIssueDone(tracker, issue.key, outcome.message);
                  taskStats.integrated++;
                  taskStats.advanced++;
                  taskMutated.add(workspace);
                }
                return;
              }

              if (outcome.status === "waiting") {
                const waited = tracker.updateFactoryRun(
                  leased.id,
                  {
                    ...shaPatch,
                    status: "retry_wait",
                    leaseUntil: 0,
                    nextRetryAt: new Date(nowAfter + INTEGRATE_WAIT_RETRY_MS).toISOString(),
                    summary: outcome.message,
                    error: null,
                  },
                  leased.leaseUntil,
                );
                if (waited) {
                  taskStats.reconciled++;
                  taskMutated.add(workspace);
                }
                return;
              }

              if (outcome.status === "dirty" && leased.attempt < leased.maxAttempts) {
                const failed = tracker.updateFactoryRun(
                  leased.id,
                  {
                    ...shaPatch,
                    status: "failed",
                    leaseUntil: 0,
                    finishedAt: new Date(nowAfter).toISOString(),
                    summary: outcome.message,
                    error: outcome.message,
                  },
                  leased.leaseUntil,
                );
                if (failed) {
                  this.insertFollowUpRun(tracker, {
                    issueKey: issue.key,
                    stage: "deconflict",
                    attempt: leased.attempt + 1,
                    maxAttempts: leased.maxAttempts,
                    provider: leased.provider,
                    model: leased.model,
                    branch: leased.branch,
                    worktreePath: leased.worktreePath,
                    baseSha: leased.baseSha,
                    headSha: shaPatch.headSha,
                    treeSha: shaPatch.treeSha,
                    summary: outcome.message,
                    error: outcome.message,
                  });
                  taskStats.advanced++;
                  taskMutated.add(workspace);
                }
                return;
              }

              this.escalateRun(
                tracker,
                leased,
                issue,
                outcome.message,
                taskStats,
                taskMutated,
                shaPatch,
              );
            } catch (error) {
              const message = errorMessage(error);
              taskStats.errors.push(`Integrate (${issue.key}): ${message}`);
              this.escalateRun(tracker, leased, issue, message, taskStats, taskMutated);
            }
          },
        });
      }
    }

    await this.runStageTasks(tasks);
  }

  private async dispatchQueuedRuns(
    workspaces: readonly Workspace[],
    stats: FactoryTickStats,
    mutated: Set<Workspace>,
    deferredThisTick: Set<number>,
  ): Promise<void> {
    const nowMs = this.now();
    const activeByProvider = this.countActiveByProvider();
    const toLaunch: Array<{
      workspace: Workspace;
      tracker: Tracker;
      run: FactoryRun;
      issue: Issue;
      config: FactoryConfig;
      selection: string;
      provider: string | null;
      model: string | null;
      retryFeedback: string | null;
    }> = [];

    for (const workspace of workspaces) {
      const tracker = new Tracker(this.db, workspace);
      const state = this.workspaceState(tracker);
      let activeWorkspace = state.activeWorkspaceCount;
      const spendTodayUsd = this.effectiveSpendToday(workspace);
      const candidates = this.collectStageCandidates(
        tracker,
        state,
        ["implement", "deconflict"],
        true,
        nowMs,
        deferredThisTick,
        mutated,
      );

      for (const { run, issue, config } of candidates) {
        if (activeWorkspace >= state.workspaceCap) break;
        if (state.activeIssueKeys.has(issue.key) || this.isIssueBlocked(tracker, issue)) continue;

        const activeProj = state.activeByProject.get(issue.project) ?? 0;
        if (activeProj >= config.maxConcurrency) continue;

        const budget = config.dailyBudgetUsd ?? state.defaultConfig.dailyBudgetUsd;
        if (budget !== null && spendTodayUsd >= budget) continue;

        let selection = "";
        let provider: string | null = run.provider;
        let model: string | null = run.model;

        if (run.stage === "implement") {
          const picked = this.pool.select({
            pool: config.providerPool,
            preferred: issue.modelOverride,
            activeByProvider,
            perProviderLimit: this.deps.perProviderLimit,
            now: nowMs,
          });
          if (!picked.selection || !picked.provider || !picked.model) continue;
          selection = picked.selection;
          provider = picked.provider;
          model = picked.model;
        } else if (provider && !this.pool.isAvailable(provider, nowMs)) {
          continue;
        }

        const leased = this.leaseRun(tracker, run, DEFAULT_LEASE_MS);
        if (!leased) continue;

        const tagged =
          provider !== leased.provider || model !== leased.model
            ? (tracker.updateFactoryRun(leased.id, { provider, model }, leased.leaseUntil) ?? leased)
            : leased;

        activeWorkspace++;
        state.activeByProject.set(issue.project, activeProj + 1);
        state.activeIssueKeys.add(issue.key);
        if (provider) activeByProvider.set(provider, (activeByProvider.get(provider) ?? 0) + 1);
        mutated.add(workspace);

        const retryFeedback = tagged.attempt > 1 ? (tagged.summary ?? tagged.error ?? null) : null;
        toLaunch.push({
          workspace,
          tracker,
          run: tagged,
          issue,
          config,
          selection,
          provider,
          model,
          retryFeedback,
        });
      }
    }

    if (!toLaunch.length) return;

    await Promise.allSettled(
      toLaunch.map(
        async ({
          workspace,
          tracker,
          run,
          issue,
          config,
          selection,
          provider,
          model,
          retryFeedback,
        }) => {
          try {
            if (run.stage === "implement") {
              const launched = await this.launchImplementFn(tracker, run, selection, retryFeedback);
              const updated = tracker.updateFactoryRun(
                run.id,
                {
                  status: "running",
                  leaseUntil: 0,
                  nextRetryAt: null,
                  provider,
                  model,
                  threadId: launched.threadId,
                  branch: launched.branch,
                  worktreePath: launched.worktreePath,
                  error: null,
                  summary:
                    retryFeedback ??
                    (launched.link ? `Running in ${launched.link}` : `Running ${selection}`),
                },
                run.leaseUntil,
              );
              if (updated) {
                this.transitionIssueToInProgress(
                  tracker,
                  issue.key,
                  `Started factory implementation (${selection}) on ${launched.branch}`,
                );
                stats.dispatched++;
                mutated.add(workspace);
              }
            } else {
              const launched = await this.deconflictPrFn(tracker, run);
              const updated = tracker.updateFactoryRun(
                run.id,
                {
                  status: "running",
                  leaseUntil: 0,
                  nextRetryAt: null,
                  provider,
                  model,
                  threadId: launched.threadId,
                  branch: launched.branch,
                  error: null,
                  summary: `Resolving conflicts on ${launched.branch}`,
                },
                run.leaseUntil,
              );
              if (updated) {
                this.transitionIssueToInProgress(
                  tracker,
                  issue.key,
                  `Started conflict resolution on ${launched.branch}`,
                );
                stats.dispatched++;
                mutated.add(workspace);
              }
            }
          } catch (error) {
            const message = errorMessage(error);
            const classified = normalizeT3Status("failed", 0, message);
            const nowAfter = this.now();
            if (
              provider &&
              (classified.status === "Rate limited" || classified.status === "Out of credits")
            ) {
              this.recordProviderLimit(
                tracker,
                run,
                issue,
                config,
                provider,
                classified.status,
                message,
                nowAfter,
                mutated,
                deferredThisTick,
                run.leaseUntil,
                true,
              );
              if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
              return;
            }
            stats.errors.push(`Dispatch (${issue.key}): ${message}`);
            if (run.attempt < run.maxAttempts) {
              tracker.updateFactoryRun(
                run.id,
                {
                  status: "retry_wait",
                  attempt: run.attempt + 1,
                  leaseUntil: 0,
                  nextRetryAt: new Date(nowAfter + retryBackoffMs(run.attempt)).toISOString(),
                  threadId: null,
                  error: message,
                },
                run.leaseUntil,
              );
              if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
              mutated.add(workspace);
            } else {
              if (run.stage === "deconflict") this.releaseResolvingGroup(tracker, issue.key, false);
              this.escalateRun(tracker, run, issue, message, stats, mutated);
            }
          }
        },
      ),
    );
  }

  private abortVerifiesFor(predicate: (meta: ActiveVerifyMeta) => boolean): void {
    for (const [runId, meta] of [...this.activeVerifyMeta.entries()]) {
      if (predicate(meta)) this.activeVerifies.get(runId)?.abort();
    }
  }

  private moveIssueBackToTodoIfInReview(tracker: Tracker, issue: Issue): void {
    if (
      issue.status !== "In review" ||
      issue.prStatus === "Publishing" ||
      issue.prStatus === "Waiting" ||
      issue.prStatus === "Resolving"
    ) {
      return;
    }
    const nowIso = this.nowIso();
    transaction(this.db, () => {
      this.db
        .prepare("UPDATE issues SET status='Todo',updated=?,version=version+1 WHERE key=?")
        .run(nowIso, issue.key);
      this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(issue.key);
      tracker.touch();
    });
  }

  private copyRunContext(tracker: Tracker, targetRun: FactoryRun, sourceRun: FactoryRun | null): void {
    if (!sourceRun) return;
    tracker.updateFactoryRun(targetRun.id, {
      provider: sourceRun.provider,
      model: sourceRun.model,
      threadId: sourceRun.threadId,
      branch: sourceRun.branch,
      worktreePath: sourceRun.worktreePath,
      baseSha: sourceRun.baseSha,
      headSha: sourceRun.headSha,
      treeSha: sourceRun.treeSha,
    });
  }

  private async stopActiveIssueWork(tracker: Tracker, issue: Issue): Promise<Issue> {
    let current = issue;
    if (stopTarget(current) === "merge") {
      tracker.stopLocal([{ key: current.key, version: current.version, target: "merge" }]);
      current = tracker.get(current.key);
    }
    if (stopTarget(current) === "session") {
      const result = await this.stopSessionsFn(tracker, [
        { key: current.key, version: current.version, target: "session" },
      ]);
      if ("authorize" in result) {
        throw new Problem(
          `Connect T3 authorization before stopping ${current.key}: ${result.authorize}`,
          409,
        );
      }
      if (result.failures.length > 0) {
        const failure = result.failures.find((f) => f.key === current.key) ?? result.failures[0];
        throw new Problem(
          failure?.message ?? `Failed to interrupt active T3 session for ${current.key}.`,
          409,
        );
      }
      current = tracker.get(current.key);
    }
    return current;
  }

  async performAction(tracker: Tracker, action: FactoryRunAction): Promise<FactorySnapshot> {
    const parsed = factoryRunActionInput.parse(action);
    const issue = tracker.get(parsed.key);
    const abortIssueVerifies = () =>
      this.abortVerifiesFor((meta) => meta.workspace === tracker.space && meta.issueKey === issue.key);

    switch (parsed.action) {
      case "dispatch_now": {
        const config = tracker.factoryConfig(issue.project);
        if (config.mode !== "running") {
          throw new Problem(
            "Factory is paused or draining. Switch mode to Running before dispatching.",
            409,
          );
        }
        if (this.isIssueBlocked(tracker, issue)) {
          throw new Problem(`${issue.key} is blocked by ${issue.blockedBy}.`, 409);
        }
        const [run] = tracker.enqueueFactoryRuns({ keys: [issue.key], stage: "implement" });
        if (run && run.status === "retry_wait" && run.nextRetryAt !== null) {
          tracker.updateFactoryRun(run.id, { nextRetryAt: null }, run.leaseUntil);
        }
        this.deps.onChange?.(tracker.space);
        await this.triggerActionTick();
        return this.snapshot(tracker);
      }

      case "retry": {
        if (closed(issue) || issue.archived || issue.example) {
          throw new Problem(`${issue.key} cannot be retried in its current state.`, 409);
        }
        const stoppedIssue = await this.stopActiveIssueWork(tracker, issue);
        abortIssueVerifies();
        tracker.cancelActiveRuns(stoppedIssue.key, "Retried by user");
        this.releaseResolvingGroup(tracker, stoppedIssue.key, false);
        this.moveIssueBackToTodoIfInReview(tracker, tracker.get(stoppedIssue.key));
        tracker.enqueueFactoryRuns({ keys: [stoppedIssue.key], stage: "implement" });
        this.deps.onChange?.(tracker.space);
        await this.triggerActionTick();
        return this.snapshot(tracker);
      }

      case "cancel": {
        const stoppedIssue = await this.stopActiveIssueWork(tracker, issue);
        abortIssueVerifies();
        tracker.cancelActiveRuns(stoppedIssue.key, "Canceled by user");
        this.releaseResolvingGroup(tracker, stoppedIssue.key, false);
        this.deps.onChange?.(tracker.space);
        return this.snapshot(tracker);
      }

      case "promote_merge": {
        if (closed(issue) || issue.archived || issue.example) {
          throw new Problem(`${issue.key} cannot be promoted to merge.`, 409);
        }
        const currentSession = session(tracker, issue.key);
        const latestRun = tracker.latestFactoryRun(issue.key);
        const hasCompletedWork =
          currentSession?.status === "completed" ||
          issue.status === "In review" ||
          Boolean(
            latestRun &&
              (latestRun.status === "passed" ||
                latestRun.status === "needs_human" ||
                latestRun.branch ||
                latestRun.worktreePath),
          );
        if (!hasCompletedWork) {
          throw new Problem(
            `${issue.key} has no completed worktree, session, or review ready to merge.`,
            409,
          );
        }
        abortIssueVerifies();
        if (
          latestRun &&
          latestRun.stage === "integrate" &&
          (latestRun.status === "queued" || latestRun.status === "retry_wait")
        ) {
          if (latestRun.nextRetryAt !== null) {
            tracker.updateFactoryRun(latestRun.id, { nextRetryAt: null }, latestRun.leaseUntil);
          }
        } else {
          tracker.cancelActiveRuns(issue.key, "Promoted to merge queue");
          this.releaseResolvingGroup(tracker, issue.key, false);
          const [queued] = tracker.enqueueFactoryRuns({ keys: [issue.key], stage: "integrate" });
          if (queued) {
            this.copyRunContext(tracker, queued, latestRun);
            if (!queued.branch && currentSession?.branch) {
              tracker.updateFactoryRun(queued.id, {
                branch: currentSession.branch,
                threadId: currentSession.thread,
              });
            }
          }
        }
        this.deps.onChange?.(tracker.space);
        await this.triggerActionTick();
        return this.snapshot(tracker);
      }

      case "move_lane": {
        switch (parsed.lane) {
          case "queue": {
            const stoppedIssue = await this.stopActiveIssueWork(tracker, issue);
            abortIssueVerifies();
            tracker.cancelActiveRuns(stoppedIssue.key, "Moved to queue");
            this.releaseResolvingGroup(tracker, stoppedIssue.key, false);
            this.moveIssueBackToTodoIfInReview(tracker, tracker.get(stoppedIssue.key));
            tracker.enqueueFactoryRuns({ keys: [stoppedIssue.key], stage: "implement" });
            this.deps.onChange?.(tracker.space);
            return this.snapshot(tracker);
          }
          case "implementing":
            return this.performAction(tracker, { action: "dispatch_now", key: issue.key });
          case "verifying": {
            if (closed(issue) || issue.archived || issue.example) {
              throw new Problem(`${issue.key} cannot be verified in its current state.`, 409);
            }
            const prior = tracker.latestFactoryRun(issue.key);
            abortIssueVerifies();
            tracker.cancelActiveRuns(issue.key, "Moved to verifying");
            this.releaseResolvingGroup(tracker, issue.key, false);
            const [queued] = tracker.enqueueFactoryRuns({ keys: [issue.key], stage: "verify" });
            if (queued) this.copyRunContext(tracker, queued, prior);
            this.deps.onChange?.(tracker.space);
            await this.triggerActionTick();
            return this.snapshot(tracker);
          }
          case "needs_human": {
            if (closed(issue) || issue.archived || issue.example) {
              throw new Problem(`${issue.key} cannot be moved to Needs human.`, 409);
            }
            abortIssueVerifies();
            const nowIso = this.nowIso();
            transaction(this.db, () => {
              this.db
                .prepare(
                  `UPDATE factory_runs
                   SET status='needs_human',leaseUntil=0,nextRetryAt=NULL,finishedAt=?,error='Moved to human review'
                   WHERE issueKey=? AND status IN ('queued','leased','running','retry_wait')`,
                )
                .run(nowIso, issue.key);
              tracker.touch();
            });
            this.releaseResolvingGroup(tracker, issue.key, false);
            this.transitionIssueToReview(tracker, issue.key, "Moved to human review");
            this.deps.onChange?.(tracker.space);
            return this.snapshot(tracker);
          }
          case "merge_queue":
            return this.performAction(tracker, { action: "promote_merge", key: issue.key });
          case "shipped": {
            if (issue.status === "Done") return this.snapshot(tracker);
            if (issue.prStatus === "Merged") {
              this.confirmIssueDone(tracker, issue.key, issue.prMessage ?? "PR merged into main.");
              this.deps.onChange?.(tracker.space);
              return this.snapshot(tracker);
            }
            const hasT3OrPrWork = Boolean(
              session(tracker, issue.key) ||
                issue.prNumber ||
                issue.prStatus ||
                this.db
                  .prepare(
                    "SELECT 1 FROM factory_runs WHERE issueKey=? AND (threadId IS NOT NULL OR branch IS NOT NULL) LIMIT 1",
                  )
                  .get(issue.key),
            );
            if (hasT3OrPrWork) {
              throw new Problem(
                `Cannot move ${issue.key} to Shipped until GitHub confirms the merge.`,
                409,
              );
            }
            abortIssueVerifies();
            tracker.cancelActiveRuns(issue.key, "Marked done");
            this.releaseResolvingGroup(tracker, issue.key, false);
            const fresh = tracker.get(issue.key);
            tracker.update({ key: fresh.key, version: fresh.version, changes: { status: "Done" } });
            this.deps.onChange?.(tracker.space);
            return this.snapshot(tracker);
          }
        }
      }
    }
  }

  async stopAll(tracker: Tracker, project?: string | null): Promise<FactoryStopAllResult> {
    const targetProject = project ? projectKey.parse(project) : null;
    if (targetProject !== null) {
      tracker.project(targetProject);
      tracker.setFactoryMode(targetProject, "paused");
    } else {
      tracker.setFactoryMode(null, "paused");
      for (const config of tracker.factories()) {
        if (config.project !== null && config.mode !== "paused") {
          tracker.setFactoryMode(config.project, "paused");
        }
      }
    }

    this.abortVerifiesFor(
      (meta) =>
        meta.workspace === tracker.space && (targetProject === null || meta.project === targetProject),
    );

    const nowIso = this.nowIso();
    const canceledRuns = transaction(this.db, () => {
      const rows = this.db
        .prepare(
          `UPDATE factory_runs
           SET status='canceled',leaseUntil=0,nextRetryAt=NULL,finishedAt=?,error='Stopped by factory emergency stop'
           WHERE status IN ('queued','leased','running','retry_wait')
             AND issueKey IN (
               SELECT i.key FROM issues i JOIN projects p ON p.key=i.project
               WHERE p.workspace=? AND p.archived=0 AND (? IS NULL OR i.project=?)
             )
           RETURNING issueKey,stage`,
        )
        .all(nowIso, tracker.space, targetProject, targetProject) as {
        issueKey: unknown;
        stage: unknown;
      }[];
      if (rows.length) tracker.touch();
      return rows.map((row) => ({ key: String(row.issueKey), stage: String(row.stage) }));
    });
    const canceledRunKeys = canceledRuns.map((r) => r.key);
    const stoppedKeys = new Set(canceledRunKeys);

    const validTargets: StopTarget[] = [];
    const preFailures: { key: string; message: string }[] = [];
    for (const issue of tracker.issues()) {
      if (issue.archived || (targetProject !== null && issue.project !== targetProject)) continue;
      const target = stopTarget(issue);
      if (!target) continue;
      const item: StopTarget = { key: issue.key, version: issue.version, target };
      try {
        tracker.checkStop(item);
        validTargets.push(item);
      } catch (error) {
        preFailures.push({ key: item.key, message: errorMessage(error) });
      }
    }
    const validKeys = new Set(validTargets.map((t) => t.key));
    const safeTargets: StopTarget[] = [];
    for (const item of validTargets) {
      if (item.target === "session") {
        const issue = tracker.get(item.key);
        const leader = issue.resolvingKey || issue.key;
        const peers = this.db
          .prepare("SELECT key FROM pull_requests WHERE resolvingKey=?")
          .all(leader) as { key: unknown }[];
        const missing = peers.find((p) => !validKeys.has(String(p.key)));
        if (missing) {
          preFailures.push({
            key: item.key,
            message: `Shared T3 session on ${leader} also includes ${String(missing.key)} outside this stop scope.`,
          });
          continue;
        }
      }
      safeTargets.push(item);
    }

    let result: FactoryStopAllResult;
    if (safeTargets.length > 0) {
      try {
        const stopResult = await this.stopSessionsFn(tracker, safeTargets);
        if ("authorize" in stopResult) {
          result = {
            stopped: Math.max(canceledRunKeys.length, stoppedKeys.size),
            authorize: stopResult.authorize,
            failures: preFailures,
          };
        } else {
          const failedKeys = new Set(stopResult.failures.map((f) => f.key));
          for (const target of safeTargets) {
            if (!failedKeys.has(target.key)) stoppedKeys.add(target.key);
          }
          result = {
            stopped: Math.max(canceledRunKeys.length, stoppedKeys.size),
            failures: [...preFailures, ...stopResult.failures],
          };
        }
      } catch (error) {
        const message = errorMessage(error);
        result = {
          stopped: Math.max(canceledRunKeys.length, stoppedKeys.size),
          failures: [...preFailures, ...safeTargets.map((t) => ({ key: t.key, message }))],
        };
      }
    } else {
      result = {
        stopped: Math.max(canceledRunKeys.length, stoppedKeys.size),
        failures: preFailures,
      };
    }

    for (const row of canceledRuns) {
      if (row.stage === "deconflict") this.releaseResolvingGroup(tracker, row.key, false);
    }

    this.deps.onChange?.(tracker.space);
    return result;
  }

  snapshot(tracker: Tracker): FactorySnapshot {
    const configs = tracker.factories();
    const defaultConfig = configs.find((c) => c.project === null) ?? tracker.factoryConfig(null);
    const poolModels: string[] = [];
    for (const config of [defaultConfig, ...configs]) {
      for (const entry of config.providerPool) poolModels.push(entry);
      if (config.reviewModel) poolModels.push(config.reviewModel);
    }
    const activeByProvider = this.countActiveByProvider(tracker.space);
    const providers: ProviderHealth[] = this.pool.health(poolModels, activeByProvider, this.now());
    return tracker.factorySnapshot({
      providers,
      spendTodayUsd: this.effectiveSpendToday(tracker.space),
    });
  }
}
