import { randomUUID } from "node:crypto";
import { nextCronRun } from "../shared/cron-schedule";
import {
  type CronJob,
  type CronRun,
  type CronRunStatus,
  type FactoryConfig,
  type FactoryRunStatus,
  type FactoryStage,
  type Issue,
  priorities,
} from "../shared/model";
import { truncate } from "../shared/text";
import { Reviews } from "./reviews";
import { type Database, transaction } from "./storage";
import { Problem, Tracker } from "./tracker";
import { pruneFactoryWorktrees, type WorktreeGcReport } from "./worktree-gc";

const STALE_RUN_MS = 30 * 60 * 1000;
const STALE_RUN_ERROR = "Interrupted by server restart";
const MAX_SWEEP_ENQUEUE = 200;
const BYTES_PER_MB = 1024 * 1024;
const CRON_ACTOR = "Kestrel Cron";

const ACTIVE_SESSION_STATUSES = new Set([
  "starting",
  "running",
  "preparing",
  "queued",
  "waiting",
  "waiting for input",
]);

export interface CronExecutionDeps {
  now?: () => Date;
  pruneWorktrees?: typeof pruneFactoryWorktrees;
  pollReviews?: () => Promise<void>;
  runAgent?: (job: CronJob, tracker: Tracker, projectRoot: string | null) => Promise<string>;
}

export interface CronTickReport {
  checked: number;
  executed: number;
  skipped: number;
  failed: number;
  runs: CronRun[];
}

interface HandlerOutcome {
  status: "ok" | "skipped";
  summary: string;
}

interface LatestRunSummary {
  stage: FactoryStage;
  status: FactoryRunStatus;
  maxCodeId: number;
  maxPassedVerifyId: number;
  maxPreReviewId: number;
  maxPassedReviewId: number;
}

const selectDueCronJobs = `SELECT c.id,c.workspace,c.project,c.name,c.schedule,c.kind,c.prompt,c.modelOverride,
  c.enabled,c.nextRunAt,c.lastRunAt,c.lastStatus,c.lastError,c.updated
  FROM cron_jobs c LEFT JOIN projects p ON p.key=c.project
  WHERE c.enabled=1 AND c.nextRunAt<=?
    AND (c.project IS NULL OR (p.workspace=c.workspace AND p.archived=0))`;

function cronJobFromRow(row: Record<string, unknown>): CronJob {
  return {
    id: Number(row.id),
    workspace: String(row.workspace),
    project: row.project === null ? null : String(row.project),
    name: String(row.name),
    schedule: String(row.schedule),
    kind: row.kind as CronJob["kind"],
    prompt: String(row.prompt),
    modelOverride: row.modelOverride === null ? null : String(row.modelOverride),
    enabled: !!row.enabled,
    nextRunAt: String(row.nextRunAt),
    lastRunAt: row.lastRunAt === null ? null : String(row.lastRunAt),
    lastStatus: row.lastStatus === null ? null : (row.lastStatus as CronRunStatus),
    lastError: row.lastError === null ? null : String(row.lastError),
    updated: String(row.updated),
  };
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed ? truncate(trimmed, 500) : "Cron job failed";
}

function isNotFoundProblem(error: unknown): boolean {
  return error instanceof Problem && error.status === 404;
}

function isActiveSession(status: string | null | undefined): boolean {
  return typeof status === "string" && ACTIVE_SESSION_STATUSES.has(status.toLowerCase());
}

function compareDispatchOrder(a: Issue, b: Issue): number {
  return (
    priorities.indexOf(a.priority) - priorities.indexOf(b.priority) ||
    (a.due ?? "9999-99-99").localeCompare(b.due ?? "9999-99-99")
  );
}

function formatWorktreeGcSummary(report: WorktreeGcReport): string {
  const freedMb = (report.freedBytes / BYTES_PER_MB).toFixed(1);
  const base = `Removed ${report.removed.length}, skipped ${report.skipped.length} (${freedMb} MB freed)`;
  if (!report.errors.length) return base;
  const suffix = report.errors.length === 1 ? "error" : "errors";
  return `${base}; ${report.errors.length} ${suffix}`;
}

function activeFactoryRunKeys(tracker: Tracker): Set<string> {
  const rows = tracker.db
    .prepare(
      `SELECT DISTINCT r.issueKey
       FROM factory_runs r
       JOIN issues i ON i.key=r.issueKey
       JOIN projects p ON p.key=i.project
       WHERE p.workspace=? AND p.archived=0
         AND r.status IN ('queued','leased','running','retry_wait')`,
    )
    .all(tracker.space) as { issueKey: string }[];
  return new Set(rows.map((row) => String(row.issueKey)));
}

function latestFactoryRuns(tracker: Tracker): Map<string, LatestRunSummary> {
  const rows = tracker.db
    .prepare(
      `SELECT r.issueKey, r.stage, r.status,
         agg.maxCodeId, agg.maxPassedVerifyId, agg.maxPreReviewId, agg.maxPassedReviewId
       FROM factory_runs r
       JOIN (
         SELECT r2.issueKey,
           max(r2.id) AS maxId,
           coalesce(max(CASE WHEN r2.stage IN ('implement','deconflict') THEN r2.id END), 0) AS maxCodeId,
           coalesce(max(CASE WHEN r2.stage='verify' AND r2.status='passed' THEN r2.id END), 0) AS maxPassedVerifyId,
           coalesce(max(CASE WHEN r2.stage IN ('implement','deconflict','verify') THEN r2.id END), 0) AS maxPreReviewId,
           coalesce(max(CASE WHEN r2.stage='review' AND r2.status='passed' THEN r2.id END), 0) AS maxPassedReviewId
         FROM factory_runs r2
         JOIN issues i ON i.key=r2.issueKey
         JOIN projects p ON p.key=i.project
         WHERE p.workspace=? AND p.archived=0
         GROUP BY r2.issueKey
       ) agg ON agg.maxId=r.id`,
    )
    .all(tracker.space) as {
    issueKey: string;
    stage: FactoryStage;
    status: FactoryRunStatus;
    maxCodeId: number;
    maxPassedVerifyId: number;
    maxPreReviewId: number;
    maxPassedReviewId: number;
  }[];
  return new Map(
    rows.map((row) => [
      String(row.issueKey),
      {
        stage: row.stage,
        status: row.status,
        maxCodeId: Number(row.maxCodeId),
        maxPassedVerifyId: Number(row.maxPassedVerifyId),
        maxPreReviewId: Number(row.maxPreReviewId),
        maxPassedReviewId: Number(row.maxPassedReviewId),
      } satisfies LatestRunSummary,
    ]),
  );
}

function nextIntegrateStage(
  config: FactoryConfig,
  latest: LatestRunSummary | undefined,
): "verify" | "review" | "integrate" {
  const hasPassedVerify = latest !== undefined && latest.maxPassedVerifyId > latest.maxCodeId;
  if (config.verifyCommand.trim() && !hasPassedVerify) return "verify";
  const hasPassedReview = latest !== undefined && latest.maxPassedReviewId > latest.maxPreReviewId;
  if (config.reviewModel && !hasPassedReview) return "review";
  return "integrate";
}

function isIssueBlocked(tracker: Tracker, issue: Issue, byKey: ReadonlyMap<string, Issue>): boolean {
  if (!issue.blockedBy) return false;
  const blocker = byKey.get(issue.blockedBy);
  if (blocker) return blocker.status !== "Done" && blocker.status !== "Canceled";
  const row = tracker.db.prepare("SELECT status FROM issues WHERE key=?").get(issue.blockedBy);
  return !row || (row.status !== "Done" && row.status !== "Canceled");
}

export class CronScheduler {
  private activeTick: Promise<CronTickReport> | null = null;

  constructor(
    private db: Database,
    private deps: CronExecutionDeps = {},
  ) {}

  private now(): Date {
    const value = this.deps.now?.() ?? new Date();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new Problem("Invalid clock timestamp");
    }
    return value;
  }

  recoverStaleRuns(now: Date = this.now()): number {
    const nowIso = now.toISOString();
    const cutoffIso = new Date(now.getTime() - STALE_RUN_MS).toISOString();
    const hasStale = this.db
      .prepare("SELECT 1 FROM cron_runs WHERE status='running' AND startedAt<=? LIMIT 1")
      .get(cutoffIso);
    if (!hasStale) return 0;

    return transaction(this.db, () => {
      const stale = this.db
        .prepare(
          `UPDATE cron_runs
           SET status='failed', summary=?, finishedAt=?
           WHERE status='running' AND startedAt<=?
           RETURNING id, jobId`,
        )
        .all(STALE_RUN_ERROR, nowIso, cutoffIso) as { id: number; jobId: number }[];
      if (!stale.length) return 0;

      const jobIds = [...new Set(stale.map((row) => Number(row.jobId)))];
      const updateJob = this.db.prepare(
        `UPDATE cron_jobs
         SET lastStatus='failed', lastError=?, updated=?
         WHERE id=? AND lastStatus='running'
           AND NOT EXISTS (SELECT 1 FROM cron_runs WHERE jobId=? AND status='running')`,
      );
      for (const jobId of jobIds) {
        updateJob.run(STALE_RUN_ERROR, nowIso, jobId, jobId);
      }
      this.db.exec("UPDATE settings SET revision=revision+1");
      return stale.length;
    });
  }

  async tick(): Promise<CronTickReport> {
    if (this.activeTick) return this.activeTick;
    const run = this.runTick().finally(() => {
      this.activeTick = null;
    });
    this.activeTick = run;
    return run;
  }

  async runNow(tracker: Tracker, jobId: number): Promise<CronRun> {
    const job = tracker.cronJob(jobId);
    const now = this.now();
    const scheduledFor = `manual:${now.toISOString()}:${randomUUID().slice(0, 8)}`;
    const started = tracker.recordCronRun(job.id, scheduledFor, "running");
    if (!started) throw new Problem("Could not record manual cron run", 409);

    const finished = await this.finishHandlerExecution(tracker, job, started.id, now, undefined);
    if (!finished) throw new Problem("Cron run not found in this workspace", 404);
    return finished;
  }

  private async runTick(): Promise<CronTickReport> {
    const now = this.now();
    const nowIso = now.toISOString();
    this.recoverStaleRuns(now);

    const dueJobs = this.db
      .prepare(`${selectDueCronJobs} ORDER BY c.nextRunAt ASC, c.id ASC`)
      .all(nowIso)
      .map(cronJobFromRow);

    const report: CronTickReport = {
      checked: dueJobs.length,
      executed: 0,
      skipped: 0,
      failed: 0,
      runs: [],
    };

    for (const candidate of dueJobs) {
      const freshRow = this.db.prepare(`${selectDueCronJobs} AND c.id=?`).get(nowIso, candidate.id);
      if (!freshRow) {
        report.skipped += 1;
        continue;
      }
      const job = cronJobFromRow(freshRow);
      const tracker = new Tracker(this.db, job.workspace);
      await this.executeJob(tracker, job, job.nextRunAt, now, report);
    }

    return report;
  }

  private async executeJob(
    tracker: Tracker,
    job: CronJob,
    scheduledFor: string,
    now: Date,
    report: CronTickReport,
  ): Promise<void> {
    let nextRunAt: string;
    try {
      nextRunAt = nextCronRun(job.schedule, now).toISOString();
    } catch (error) {
      const message = `Invalid cron schedule: ${errorMessage(error)}`;
      const failedRun = this.recordInvalidSchedule(tracker, job, scheduledFor, message, now);
      report.failed += 1;
      if (failedRun) report.runs.push(failedRun);
      return;
    }

    let started: CronRun | null;
    try {
      started = tracker.recordCronRun(job.id, scheduledFor, "running");
    } catch (error) {
      if (isNotFoundProblem(error)) {
        report.skipped += 1;
        return;
      }
      throw error;
    }

    if (!started) {
      this.advanceNextRunIfStuck(job.id, scheduledFor, nextRunAt, now);
      report.skipped += 1;
      return;
    }

    const finished = await this.finishHandlerExecution(tracker, job, started.id, now, nextRunAt);
    if (!finished) {
      report.skipped += 1;
      return;
    }
    report.runs.push(finished);
    if (finished.status === "ok") report.executed += 1;
    else if (finished.status === "skipped") report.skipped += 1;
    else report.failed += 1;
  }

  private recordInvalidSchedule(
    tracker: Tracker,
    job: CronJob,
    scheduledFor: string,
    message: string,
    now: Date,
  ): CronRun | null {
    let run: CronRun | null = null;
    try {
      run = tracker.recordCronRun(job.id, scheduledFor, "failed", message);
    } catch (error) {
      if (!isNotFoundProblem(error)) throw error;
    }
    const nowIso = now.toISOString();
    transaction(this.db, () => {
      const updated = this.db
        .prepare(
          "UPDATE cron_jobs SET enabled=0,lastRunAt=?,lastStatus='failed',lastError=?,updated=? WHERE id=?",
        )
        .run(nowIso, message, nowIso, job.id);
      if (updated.changes) this.db.exec("UPDATE settings SET revision=revision+1");
    });
    return run;
  }

  private advanceNextRunIfStuck(
    jobId: number,
    expectedNextRunAt: string,
    nextRunAt: string,
    now: Date,
  ): void {
    const nowIso = now.toISOString();
    transaction(this.db, () => {
      const result = this.db
        .prepare("UPDATE cron_jobs SET nextRunAt=?,updated=? WHERE id=? AND nextRunAt=?")
        .run(nextRunAt, nowIso, jobId, expectedNextRunAt);
      if (result.changes) this.db.exec("UPDATE settings SET revision=revision+1");
    });
  }

  private async finishHandlerExecution(
    tracker: Tracker,
    job: CronJob,
    runId: number,
    now: Date,
    nextRunAt: string | undefined,
  ): Promise<CronRun | null> {
    let status: Exclude<CronRunStatus, "running">;
    let summary: string;
    let errorText: string | null = null;
    try {
      const outcome = await this.dispatchHandler(tracker, job, now);
      status = outcome.status;
      summary = outcome.summary;
    } catch (error) {
      status = "failed";
      summary = errorMessage(error);
      errorText = summary;
    }

    try {
      return tracker.finishCronRun(runId, status, summary, nextRunAt, errorText);
    } catch (finishError) {
      if (isNotFoundProblem(finishError)) return null;
      throw finishError;
    }
  }

  private async dispatchHandler(tracker: Tracker, job: CronJob, now: Date): Promise<HandlerOutcome> {
    switch (job.kind) {
      case "dispatch_sweep":
        return this.runDispatchSweep(tracker, job);
      case "worktree_gc":
        return this.runWorktreeGc(tracker, job, now);
      case "pr_integrate":
        return this.runPrIntegrate(tracker, job);
      case "repo_audit":
      case "custom_agent":
        return this.runAgentJob(tracker, job, now);
    }
  }

  private runDispatchSweep(tracker: Tracker, job: CronJob): HandlerOutcome {
    const candidateProjects = job.project ? [tracker.project(job.project)] : tracker.projects();
    const runningProjects = new Set(
      candidateProjects
        .filter((project) => tracker.factoryConfig(project.key).mode === "running")
        .map((project) => project.key),
    );
    if (!runningProjects.size) {
      return { status: "ok", summary: "Queue already synced (0 new)" };
    }

    const allIssues = tracker.issues();
    const byKey = new Map(allIssues.map((issue) => [issue.key, issue]));
    const activeRuns = activeFactoryRunKeys(tracker);

    const eligible = allIssues
      .filter(
        (issue) =>
          !issue.archived &&
          !issue.example &&
          issue.status === "Todo" &&
          issue.assignee === "AI" &&
          runningProjects.has(issue.project) &&
          !activeRuns.has(issue.key) &&
          !isActiveSession(issue.sessionStatus) &&
          !isIssueBlocked(tracker, issue, byKey),
      )
      .reverse()
      .sort(compareDispatchOrder)
      .slice(0, MAX_SWEEP_ENQUEUE);

    if (!eligible.length) {
      return { status: "ok", summary: "Queue already synced (0 new)" };
    }

    const runs = tracker.enqueueFactoryRuns({
      keys: eligible.map((issue) => issue.key),
      stage: "implement",
    });
    const noun = runs.length === 1 ? "issue" : "issues";
    return { status: "ok", summary: `Enqueued ${runs.length} ${noun}` };
  }

  private async runWorktreeGc(tracker: Tracker, job: CronJob, now: Date): Promise<HandlerOutcome> {
    const prune = this.deps.pruneWorktrees ?? pruneFactoryWorktrees;
    const report = await prune(tracker, {
      project: job.project ?? undefined,
      now: now.getTime(),
    });
    return { status: "ok", summary: formatWorktreeGcSummary(report) };
  }

  private async runPrIntegrate(tracker: Tracker, job: CronJob): Promise<HandlerOutcome> {
    const poll = this.deps.pollReviews ?? (() => new Reviews(this.db).poll());
    await poll();

    const candidateProjects = job.project ? [tracker.project(job.project)] : tracker.projects();
    const eligibleConfigs = new Map<string, FactoryConfig>();
    for (const project of candidateProjects) {
      const config = tracker.factoryConfig(project.key);
      if (config.mode === "running" && config.autonomy !== "supervised") {
        eligibleConfigs.set(project.key, config);
      }
    }

    if (!eligibleConfigs.size) {
      return { status: "ok", summary: "Polled reviews; 0 integrate runs queued" };
    }

    const allIssues = tracker.issues();
    const byKey = new Map(allIssues.map((issue) => [issue.key, issue]));
    const activeRuns = activeFactoryRunKeys(tracker);
    const latestRuns = latestFactoryRuns(tracker);

    const eligible = allIssues
      .filter((issue) => {
        if (issue.archived || issue.example) return false;
        if (issue.assignee !== "AI" || issue.status !== "In review") return false;
        const config = eligibleConfigs.get(issue.project);
        if (!config) return false;
        if (issue.source && !config.allowImportedAutoMerge) return false;
        if (issue.prStatus) return false;
        if (activeRuns.has(issue.key)) return false;
        if (isIssueBlocked(tracker, issue, byKey)) return false;

        const latest = latestRuns.get(issue.key);
        if (
          latest &&
          (latest.status === "failed" || latest.status === "needs_human" || latest.status === "canceled")
        ) {
          return false;
        }

        const completedSession = issue.sessionStatus === "completed";
        const completedRun =
          !issue.sessionStatus &&
          latest !== undefined &&
          latest.status === "passed" &&
          latest.stage !== "integrate";
        return completedSession || completedRun;
      })
      .reverse()
      .sort(compareDispatchOrder)
      .slice(0, MAX_SWEEP_ENQUEUE);

    if (!eligible.length) {
      return { status: "ok", summary: "Polled reviews; 0 integrate runs queued" };
    }

    const byStage: Record<"verify" | "review" | "integrate", string[]> = {
      verify: [],
      review: [],
      integrate: [],
    };
    for (const issue of eligible) {
      const config = eligibleConfigs.get(issue.project);
      if (!config) continue;
      byStage[nextIntegrateStage(config, latestRuns.get(issue.key))].push(issue.key);
    }

    const summaryParts: string[] = [];
    for (const stage of ["verify", "review", "integrate"] as const) {
      const keys = byStage[stage];
      if (!keys.length) continue;
      const runs = tracker.enqueueFactoryRuns({ keys, stage });
      const noun = runs.length === 1 ? "run" : "runs";
      summaryParts.push(`${runs.length} ${stage} ${noun}`);
    }
    if (!summaryParts.length) {
      return { status: "ok", summary: "Polled reviews; 0 integrate runs queued" };
    }
    return { status: "ok", summary: `Polled reviews; enqueued ${summaryParts.join(", ")}` };
  }

  private async runAgentJob(tracker: Tracker, job: CronJob, now: Date): Promise<HandlerOutcome> {
    const project = job.project ? tracker.project(job.project) : null;
    const projectRoot = project?.path ?? null;

    if (this.deps.runAgent) {
      const result = await this.deps.runAgent(job, tracker, projectRoot);
      const summary = result.trim() || `Completed ${job.kind}`;
      return { status: "ok", summary: truncate(summary, 500) };
    }

    if (!tracker.options().t3Enabled) {
      return { status: "skipped", summary: "Skipped: T3 sessions are disabled in Settings" };
    }

    if (job.kind === "repo_audit") {
      if (!project || !projectRoot) {
        return {
          status: "skipped",
          summary: "Skipped: repo_audit requires a connected project repository",
        };
      }
      const cronTracker = new Tracker(tracker.db, tracker.space, CRON_ACTOR);
      const description =
        job.prompt.trim() || `Scheduled repository audit for ${project.name} (${project.key}).`;
      const plan = cronTracker.createPlan({
        kind: "Research",
        assignee: "AI",
        horizon: "Next",
        project: project.key,
        title: truncate(`${job.name} (${now.toISOString().slice(0, 10)})`, 240),
        description,
      });
      return { status: "ok", summary: `Created audit plan #${plan.id} for ${project.key}` };
    }

    const prompt = job.prompt.trim();
    if (!prompt) {
      return { status: "skipped", summary: "Skipped: custom_agent job has no prompt configured" };
    }
    const cronTracker = new Tracker(tracker.db, tracker.space, CRON_ACTOR);
    const plan = cronTracker.createPlan({
      kind: "Task",
      assignee: "AI",
      horizon: "Next",
      project: job.project,
      title: truncate(`${job.name} (${now.toISOString().slice(0, 10)})`, 240),
      description: prompt,
    });
    return { status: "ok", summary: `Created agent plan #${plan.id}` };
  }
}
