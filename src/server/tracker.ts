import type { z } from "zod";
import { nextCronRun } from "../shared/cron-schedule";
import {
  archiveDone,
  type Changes,
  type CronJob,
  type CronRun,
  type CronRunStatus,
  closed,
  comment,
  createIssue,
  createIssues,
  createPlan,
  cronJobInput,
  cronJobUpdate,
  cronRunStatus,
  type Detail,
  type Draft,
  displayName,
  type Event,
  type FactoryCard,
  type FactoryConfig,
  type FactoryMode,
  type FactoryRun,
  type FactoryRunStatus,
  type FactorySnapshot,
  type FactoryStage,
  type FactoryTelemetry,
  factoryConfigInput,
  factoryEnqueueInput,
  factoryLaneFor,
  factoryMode,
  factoryRunStatus,
  factoryStage,
  type Issue,
  type IssueBatch,
  type ItemType,
  issueBatch,
  issueKey,
  issueStage,
  itemType,
  matchEnd,
  matchStart,
  type Options,
  type Plan,
  type Project,
  planDescription,
  planId,
  planVersion,
  preferences,
  priorities,
  projectKey,
  promotePlan,
  readAlert,
  removalBlock,
  type SearchMatch,
  type SpaceInfo,
  type State,
  type StopTarget,
  type search,
  searchAll,
  searchPlans,
  stopTarget,
  updateIssue,
  updatePlan,
  usageQuery,
  type Workspace,
} from "../shared/model";
import { truncate } from "../shared/text";
import { lastBackup } from "./backup-schedule";
import { allocate, type Database, transaction } from "./storage";
import { readUsage, type UsageLink } from "./usage";

export class Problem extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const selectIssue = `SELECT i.*,pr.status prStatus,pr.message prMessage,pr.number prNumber,pr.repo prRepo,
  pr.resolvingKey,(SELECT model FROM resolution_sessions s WHERE s.key=coalesce(pr.resolvingKey,i.key)) sessionModel,(SELECT status FROM resolution_sessions s WHERE s.key=coalesce(pr.resolvingKey,i.key)) sessionStatus,
  (SELECT status FROM ai_jobs j WHERE j.key=i.key) jobStatus,
  (SELECT error FROM ai_jobs j WHERE j.key=i.key) jobError,(SELECT count(*) FROM events e WHERE e.key=i.key AND e.kind='comment') comments
  FROM issues i JOIN projects p ON p.key=i.project LEFT JOIN pull_requests pr ON pr.key=i.key
  WHERE p.workspace=? AND p.archived=0`;
function issueFromRow(row: Record<string, unknown>): Issue {
  return {
    ...row,
    labels: JSON.parse(String(row.labels)),
    archived: !!row.archived,
    example: !!row.example,
  } as Issue;
}
const selectPlan = `SELECT a.id,a.kind,a.title,a.description,a.criteria,a.priority,a.project,a.horizon,
  a.version,a.archived,a.issue,a.created,a.updated,a.createdBy,a.reviewSource,a.assignee
  FROM plans a LEFT JOIN projects p ON p.key=a.project
  WHERE a.workspace=? AND (a.project IS NULL OR (p.workspace=a.workspace AND p.archived=0))`;
function planFromRow(row: Record<string, unknown>): Plan {
  return { ...row, archived: !!row.archived } as Plan;
}
const selectFactory = `SELECT f.id,f.workspace,f.project,f.mode,f.autonomy,f.maxConcurrency,f.providerPool,
  f.verifyCommand,f.reviewModel,f.maxAttempts,f.dailyBudgetUsd,f.allowImportedAutoMerge,f.updated
  FROM factories f LEFT JOIN projects p ON p.key=f.project
  WHERE f.workspace=? AND (f.project IS NULL OR (p.workspace=f.workspace AND p.archived=0))`;
function factoryFromRow(row: Record<string, unknown>): FactoryConfig {
  return {
    id: String(row.id),
    workspace: String(row.workspace),
    project: row.project === null ? null : String(row.project),
    mode: row.mode as FactoryMode,
    autonomy: row.autonomy as FactoryConfig["autonomy"],
    maxConcurrency: Number(row.maxConcurrency),
    providerPool: JSON.parse(String(row.providerPool)) as string[],
    verifyCommand: String(row.verifyCommand),
    reviewModel: row.reviewModel === null ? null : String(row.reviewModel),
    maxAttempts: Number(row.maxAttempts),
    dailyBudgetUsd: row.dailyBudgetUsd === null ? null : Number(row.dailyBudgetUsd),
    allowImportedAutoMerge: !!row.allowImportedAutoMerge,
    updated: String(row.updated),
  };
}
const selectFactoryRun = `SELECT r.id,r.issueKey,r.stage,r.attempt,r.maxAttempts,r.status,r.provider,r.model,
  r.threadId,r.branch,r.worktreePath,r.baseSha,r.headSha,r.treeSha,r.leaseUntil,r.nextRetryAt,r.costUsd,
  r.summary,r.error,r.createdAt,r.startedAt,r.finishedAt
  FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
  WHERE p.workspace=? AND p.archived=0`;
function factoryRunFromRow(row: Record<string, unknown>): FactoryRun {
  return {
    id: Number(row.id),
    issueKey: String(row.issueKey),
    stage: row.stage as FactoryStage,
    attempt: Number(row.attempt),
    maxAttempts: Number(row.maxAttempts),
    status: row.status as FactoryRunStatus,
    provider: row.provider === null ? null : String(row.provider),
    model: row.model === null ? null : String(row.model),
    threadId: row.threadId === null ? null : String(row.threadId),
    branch: row.branch === null ? null : String(row.branch),
    worktreePath: row.worktreePath === null ? null : String(row.worktreePath),
    baseSha: row.baseSha === null ? null : String(row.baseSha),
    headSha: row.headSha === null ? null : String(row.headSha),
    treeSha: row.treeSha === null ? null : String(row.treeSha),
    leaseUntil: Number(row.leaseUntil),
    nextRetryAt: row.nextRetryAt === null ? null : String(row.nextRetryAt),
    costUsd: row.costUsd === null ? null : Number(row.costUsd),
    summary: row.summary === null ? null : String(row.summary),
    error: row.error === null ? null : String(row.error),
    createdAt: String(row.createdAt),
    startedAt: row.startedAt === null ? null : String(row.startedAt),
    finishedAt: row.finishedAt === null ? null : String(row.finishedAt),
  };
}
const selectCronJob = `SELECT c.id,c.workspace,c.project,c.name,c.schedule,c.kind,c.prompt,c.modelOverride,
  c.enabled,c.nextRunAt,c.lastRunAt,c.lastStatus,c.lastError,c.updated
  FROM cron_jobs c LEFT JOIN projects p ON p.key=c.project
  WHERE c.workspace=? AND (c.project IS NULL OR (p.workspace=c.workspace AND p.archived=0))`;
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
const selectCronRun = `SELECT r.id,r.jobId,r.scheduledFor,r.status,r.summary,r.startedAt,r.finishedAt
  FROM cron_runs r JOIN cron_jobs c ON c.id=r.jobId LEFT JOIN projects p ON p.key=c.project
  WHERE c.workspace=? AND (c.project IS NULL OR (p.workspace=c.workspace AND p.archived=0))`;
function cronRunFromRow(row: Record<string, unknown>): CronRun {
  return {
    id: Number(row.id),
    jobId: Number(row.jobId),
    scheduledFor: String(row.scheduledFor),
    status: row.status as CronRunStatus,
    summary: String(row.summary),
    startedAt: String(row.startedAt),
    finishedAt: row.finishedAt === null ? null : String(row.finishedAt),
  };
}
export type FactoryRunPatch = Partial<
  Pick<
    FactoryRun,
    | "stage"
    | "attempt"
    | "maxAttempts"
    | "status"
    | "provider"
    | "model"
    | "threadId"
    | "branch"
    | "worktreePath"
    | "baseSha"
    | "headSha"
    | "treeSha"
    | "leaseUntil"
    | "nextRetryAt"
    | "costUsd"
    | "summary"
    | "error"
    | "startedAt"
    | "finishedAt"
  >
>;
// Quote every word so FTS5 operators stay literal. Each word matches as a prefix.
function searchTerms(query: string) {
  return query
    .replaceAll("\0", " ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .map((word) => `"${word.replaceAll('"', '""')}"*`);
}
function readable(match: SearchMatch) {
  const mark = (text: string) => text.replaceAll(matchStart, "<mark>").replaceAll(matchEnd, "</mark>");
  return { title: mark(match.title), excerpt: mark(match.excerpt) };
}
function display(value: unknown) {
  if (Array.isArray(value)) return value.join(", ") || "none";
  return String(value ?? "none");
}
export class Tracker {
  constructor(
    readonly db: Database,
    readonly space: Workspace,
    readonly actor = "You",
  ) {}
  spaces() {
    return this.db
      .prepare("SELECT id,name,logo FROM workspaces ORDER BY rowid")
      .all() as unknown as SpaceInfo[];
  }
  createWorkspace(info: Omit<SpaceInfo, "id">) {
    return transaction(this.db, () => {
      this.checkName(info.name);
      const slug = info.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      const base = /^[a-z]/.test(slug) ? slug : `ws-${slug || "local"}`;
      let id = base;
      for (let n = 2; this.spaces().some((w) => w.id === id); n++) id = `${base}-${n}`;
      this.db
        .prepare("INSERT INTO workspaces(id,name,logo) VALUES(?,?,?)")
        .run(id, info.name, info.logo);
      const prefix = `${base.replace(/[^a-z]/g, "").toUpperCase()}WS`.slice(0, 3);
      let key = prefix;
      for (let n = 2; this.db.prepare("SELECT 1 FROM projects WHERE key=?").get(key); n++)
        key = prefix + n;
      this.db
        .prepare("INSERT INTO projects(key,workspace,name,icon) VALUES(?,?,'General','box')")
        .run(key, id);
      this.touch();
      return { id };
    });
  }
  private checkName(name: string, id?: string) {
    if (this.spaces().some((w) => w.id !== id && w.name.toLowerCase() === name.toLowerCase()))
      throw new Problem("Workspace name is already in use");
  }
  options() {
    const row = this.db.prepare("SELECT options FROM settings").get();
    return preferences.parse(JSON.parse(String(row?.options)));
  }
  rememberItemType(type: ItemType) {
    const value = itemType.parse(type);
    this.db
      .prepare(`UPDATE settings SET options=json_set(options,'$.lastItemType',?),revision=revision+1
      WHERE json_extract(options,'$.lastItemType') IS NOT ?`)
      .run(value, value);
    return { ok: true };
  }
  configure(name: string, info: Omit<SpaceInfo, "id">, options: Options) {
    return transaction(this.db, () => {
      this.checkName(info.name, this.space);
      if (!this.spaces().some((w) => w.id === options.destination))
        throw new Problem("Choose a valid workspace");
      this.db
        .prepare("UPDATE workspaces SET name=?,logo=? WHERE id=?")
        .run(info.name, info.logo, this.space);
      const { desktopMcp, lastItemType } = this.options();
      this.db.prepare("UPDATE settings SET name=?,options=?,revision=revision+1").run(
        name,
        JSON.stringify({
          ...options,
          desktopMcp,
          lastItemType,
        }),
      );
      return { ok: true };
    });
  }
  projectAction(key: string, action: "archive" | "restore" | "delete" | "move", target?: string) {
    return transaction(this.db, () => this.changeProject(key, action, target));
  }
  batchProjects(keys: string[], action: "archive" | "delete") {
    return transaction(this.db, () => {
      for (const key of new Set(keys)) this.changeProject(key, action);
      return { ok: true };
    });
  }
  private changeProject(
    key: string,
    action: "archive" | "restore" | "move" | "delete",
    target?: string,
  ) {
    const p = this.db
      .prepare("SELECT path,name FROM projects WHERE key=? AND workspace=?")
      .get(key, this.space);
    if (!p) throw new Problem("Project not found", 404);
    this.checkPublishing(key);
    if (action === "delete") {
      if (p.path) this.db.prepare("INSERT OR IGNORE INTO excluded VALUES(?)").run(p.path);
      // Keep the original planning notes in the workspace after their project goes away.
      this.db
        .prepare("UPDATE plans SET project=NULL,issue=NULL,version=version+1,updated=? WHERE project=?")
        .run(new Date().toISOString(), key);
      const ids = "SELECT key FROM issues WHERE project=?";
      for (const field of ["parent", "blockedBy"]) {
        this.db
          .prepare(`UPDATE issues SET ${field}=NULL,version=version+1 WHERE ${field} IN (${ids})`)
          .run(key);
      }
      this.db.prepare(`DELETE FROM links WHERE key IN (${ids})`).run(key);
      this.db.prepare(`DELETE FROM events WHERE key IN (${ids})`).run(key);
      this.db.prepare("DELETE FROM issues WHERE project=?").run(key);
      this.db.prepare("DELETE FROM projects WHERE key=?").run(key);
    } else if (action === "move") {
      if (!target || !this.spaces().some((w) => w.id === target))
        throw new Problem("Choose a workspace");
      if (
        this.db
          .prepare("SELECT 1 FROM projects WHERE workspace=? AND name=? COLLATE NOCASE")
          .get(target, p.name)
      )
        throw new Problem("A project with this name already exists there");
      if (
        this.db
          .prepare(
            "SELECT 1 FROM issues i JOIN issues j ON j.key=i.parent OR j.key=i.blockedBy WHERE (i.project=?)<>(j.project=?)",
          )
          .get(key, key)
      )
        throw new Problem("Remove relationships to other projects before moving this project");
      const now = new Date().toISOString();
      this.db.prepare("UPDATE projects SET workspace=? WHERE key=?").run(target, key);
      this.db
        .prepare("UPDATE plans SET workspace=?,version=version+1,updated=? WHERE project=?")
        .run(target, now, key);
      this.db
        .prepare("UPDATE factories SET id=?,workspace=?,updated=? WHERE project=?")
        .run(`${target}:${key}`, target, now, key);
      this.db
        .prepare("UPDATE cron_jobs SET workspace=?,updated=? WHERE project=?")
        .run(target, now, key);
    } else
      this.db.prepare("UPDATE projects SET archived=? WHERE key=?").run(+(action === "archive"), key);
    this.touch();
    return { ok: true };
  }
  projects(archived = false) {
    return this.db
      .prepare(
        "SELECT key,name,icon,path,logo FROM projects WHERE workspace=? AND archived=? ORDER BY rowid",
      )
      .all(this.space, +archived) as unknown as Project[];
  }
  usage(input: z.input<typeof usageQuery> = {}) {
    const { project, days } = usageQuery.parse(input);
    const projects = project ? [this.project(project)] : this.projects();
    const links = this.db
      .prepare(`
      SELECT s.thread, i.project, i.key AS issue FROM resolution_sessions s
      JOIN issues i ON i.key=s.key JOIN projects p ON p.key=i.project
      WHERE p.workspace=? AND p.archived=0 AND i.example=0 AND s.thread IS NOT NULL
        AND (? IS NULL OR i.project=?)`)
      .all(this.space, project ?? null, project ?? null) as unknown as UsageLink[];
    return readUsage(projects, links, days);
  }
  private checkPublishing(key: string) {
    const active = this.db
      .prepare(`SELECT pr.key FROM pull_requests pr JOIN issues i ON i.key=pr.key
      WHERE i.project=? AND (pr.status IN ('Publishing','Waiting','Resolving') OR pr.lease>?)`)
      .get(key, Date.now());
    if (active) throw new Problem(`Finish or pause the merge for ${active.key} first.`, 409);
  }
  project(key: string) {
    const p = this.projects().find((item) => item.key === key);
    if (!p) throw new Problem("Project not found in this workspace", 404);
    return p;
  }
  saveProject(value: Project, edit: boolean) {
    return transaction(this.db, () => this.writeProject(value, edit));
  }
  importProjects(values: Project[]) {
    return transaction(this.db, () => values.map((p) => this.writeProject(p, false)));
  }
  private writeProject(value: Project, edit: boolean) {
    if (
      value.path &&
      this.db.prepare("SELECT 1 FROM projects WHERE path=? AND key<>?").get(value.path, value.key)
    )
      throw new Problem("This folder is already connected");
    if (edit) {
      const old = this.project(value.key);
      if (old.path !== value.path) this.checkPublishing(value.key);
      if (old.path && value.path !== old.path)
        this.db.prepare("INSERT OR IGNORE INTO excluded VALUES(?)").run(old.path);
    }
    if (value.path) this.db.prepare("DELETE FROM excluded WHERE path=?").run(value.path);
    if (!edit && this.db.prepare("SELECT 1 FROM projects WHERE key=?").get(value.key))
      throw new Problem("Project prefix is already in use");
    if (
      [...this.projects(), ...this.projects(true)].some(
        (p) => p.name.toLowerCase() === value.name.toLowerCase() && p.key !== value.key,
      )
    )
      throw new Problem("Choose a different project name");
    if (edit)
      this.db
        .prepare("UPDATE projects SET name=?,icon=?,path=?,logo=? WHERE key=?")
        .run(value.name, value.icon, value.path, value.logo ?? null, value.key);
    else
      this.db
        .prepare("INSERT INTO projects(name,icon,path,key,workspace,logo) VALUES(?,?,?,?,?,?)")
        .run(value.name, value.icon, value.path, value.key, this.space, value.logo ?? null);
    this.touch();
    return value;
  }
  settings() {
    return this.db.prepare("SELECT name,revision FROM settings").get() as {
      name: string;
      revision: number;
    };
  }
  finishSetup(name: string) {
    return transaction(this.db, () => {
      if (this.settings().name) throw new Problem("Setup is already complete.", 409);
      this.rename(name);
      this.db.exec(
        "UPDATE issues SET reviewer=(SELECT name FROM settings) WHERE example=1 AND assignee='AI' AND reviewer=''",
      );
    });
  }
  setDesktopMcp(enabled: boolean) {
    this.db
      .prepare(
        "UPDATE settings SET options=json_set(options,'$.desktopMcp',json(?)),revision=revision+1",
      )
      .run(JSON.stringify(enabled));
  }
  rename(name: string) {
    this.db.prepare("UPDATE settings SET name=?,revision=revision+1").run(displayName.parse(name));
  }
  touch() {
    this.db.exec("UPDATE settings SET revision=revision+1");
  }
  readAlert(input: z.infer<typeof readAlert>) {
    const change = readAlert.parse(input);
    const ids = "ids" in change ? change.ids : [change.id];
    const seen = "seen" in change && change.seen === false ? 0 : 1;
    return transaction(this.db, () => {
      const result = this.db
        .prepare("UPDATE alerts SET seen=? WHERE seen<>? AND id IN (SELECT value FROM json_each(?))")
        .run(seen, seen, JSON.stringify(ids));
      if (result.changes) this.touch();
      return { ok: true };
    });
  }
  private alerts(seen: boolean) {
    return this.db
      .prepare(`SELECT a.id,a.key,p.workspace,i.title,i.status,a.message,a.time
      FROM alerts a JOIN issues i ON i.key=a.key JOIN projects p ON p.key=i.project
      WHERE a.seen=? AND p.archived=0 AND i.archived=0 ORDER BY a.id DESC LIMIT ?`)
      .all(+seen, seen ? 30 : -1) as unknown as State["alerts"];
  }
  state(): State {
    return {
      ...this.settings(),
      workspace: this.space,
      projects: this.projects(),
      archivedProjects: this.projects(true),
      // Expose just the inventory of archived projects. Editing still requires restoring the project.
      archivedProjectItems: this.db
        .prepare(`
        SELECT i.project, 'Issue' kind, i.title, i.key FROM issues i JOIN projects p ON p.key=i.project
          WHERE p.workspace=? AND p.archived=1
        UNION ALL
        SELECT a.project, a.kind, a.title, NULL FROM plans a JOIN projects p ON p.key=a.project
          WHERE p.workspace=? AND p.archived=1 AND a.workspace=p.workspace
        ORDER BY title`)
        .all(this.space, this.space) as unknown as State["archivedProjectItems"],
      spaces: this.spaces(),
      options: this.options(),
      plans: this.plans(),
      issues: this.issues(),
      // Include hidden alerts in the cursor so restoring a project doesn't replay old banners.
      alertCursor: Number(this.db.prepare("SELECT max(id) AS id FROM alerts").get()?.id ?? 0),
      alerts: this.alerts(false),
      recentAlerts: this.alerts(true),
      backup: lastBackup(this.db),
    };
  }
  plans() {
    return this.db
      .prepare(`${selectPlan} ORDER BY a.updated DESC,a.id DESC`)
      .all(this.space)
      .map(planFromRow);
  }
  plan(id: number) {
    const row = this.db.prepare(`${selectPlan} AND a.id=?`).get(this.space, planId.parse(id));
    if (!row) throw new Problem("Plan not found in this workspace", 404);
    return planFromRow(row);
  }
  searchPlans(input: z.input<typeof searchPlans>) {
    const f = searchPlans.parse(input);
    const plans = this.plans().filter(
      (p) =>
        (f.includeArchived || !p.archived) &&
        (f.needsReview === undefined || !!p.reviewSource === f.needsReview) &&
        (!f.assignee || p.assignee === f.assignee) &&
        (!f.kind || p.kind === f.kind) &&
        (!f.horizon || p.horizon === f.horizon) &&
        (!f.project || p.project === f.project),
    );
    const results = this.rank(
      plans,
      f.query,
      (match) => match.plan,
      (p) => p.id,
    );
    return {
      total: results.length,
      plans: results
        .slice(f.offset, f.offset + f.limit)
        .map(({ item: { description, criteria, ...p }, match }) => ({
          ...p,
          summary: truncate(description || criteria, 200),
          ...(match && { match: readable(match) }),
        })),
    };
  }
  private reviewSource(kind: Plan["kind"], generated: boolean) {
    if (this.actor !== "You") return this.actor;
    if (!generated) return null;
    if (kind !== "Documentation") throw new Problem("Only documentation can be generated from code.");
    return "Code generator";
  }
  createPlan(input: z.input<typeof createPlan>, generated = false) {
    const p = createPlan.parse(input);
    if (this.actor !== "You" && input.assignee === undefined) p.assignee = "AI";
    return transaction(this.db, () => {
      if (!this.spaces().some((s) => s.id === this.space)) throw new Problem("Workspace not found", 404);
      if (p.project) this.project(p.project);
      const now = new Date().toISOString();
      const row = this.db
        .prepare(`INSERT INTO plans(workspace,project,kind,title,description,criteria,horizon,priority,created,updated,createdBy,reviewSource,assignee)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          this.space,
          p.project,
          p.kind,
          p.title,
          p.description,
          p.criteria,
          p.horizon,
          p.priority,
          now,
          now,
          this.actor,
          this.reviewSource(p.kind, generated),
          p.assignee,
        );
      this.touch();
      return this.plan(Number(row.lastInsertRowid));
    });
  }
  private editablePlan(id: number, version: number) {
    const plan = this.plan(id);
    if (plan.version !== version)
      throw new Problem("This plan changed elsewhere. Reopen it to see the latest version.", 409);
    if (plan.issue)
      throw new Problem(`This plan already became ${plan.issue}. Open that issue to make changes.`, 409);
    return plan;
  }
  updatePlan(input: z.infer<typeof updatePlan>, generated = false) {
    const { id, version, changes } = updatePlan.parse(input);
    return transaction(this.db, () => {
      const old = this.editablePlan(id, version);
      const p = { ...old, ...changes };
      if ((old.kind === "Documentation") !== (p.kind === "Documentation"))
        throw new Problem("Create a separate document or planning item.");
      const changed = (Object.keys(changes) as (keyof typeof changes)[]).some(
        (key) => key !== "archived" && key !== "assignee" && old[key] !== changes[key],
      );
      // Moving an item into or out of Archive never counts as a review.
      const source = changed || generated ? this.reviewSource(p.kind, generated) : null;
      if (p.project) this.project(p.project);
      this.db
        .prepare(`UPDATE plans SET project=?,kind=?,title=?,description=?,criteria=?,horizon=?,priority=?,
        archived=?,reviewSource=?,assignee=?,updated=?,version=version+1 WHERE id=?`)
        .run(
          p.project,
          p.kind,
          p.title,
          p.description,
          p.criteria,
          p.horizon,
          p.priority,
          +p.archived,
          source ?? old.reviewSource,
          p.assignee,
          new Date().toISOString(),
          id,
        );
      this.touch();
      return this.plan(id);
    });
  }
  reviewPlan(input: z.infer<typeof planVersion>) {
    if (this.actor !== "You") throw new Problem("Only you can mark this item reviewed.", 403);
    const { id, version } = planVersion.parse(input);
    return transaction(this.db, () => {
      const plan = this.editablePlan(id, version);
      if (plan.archived || !plan.reviewSource)
        throw new Problem("This item is not awaiting review.", 409);
      this.db
        .prepare(`UPDATE plans SET reviewSource=NULL,updated=?,version=version+1,
        assignee=CASE WHEN assignee='AI' THEN 'Me' ELSE assignee END WHERE id=?`)
        .run(new Date().toISOString(), id);
      this.touch();
      return this.plan(id);
    });
  }
  promotePlan(input: z.infer<typeof promotePlan>) {
    const { id, version, project } = promotePlan.parse(input);
    return transaction(this.db, () => {
      const p = this.editablePlan(id, version);
      if (p.kind === "Documentation") throw new Problem("Documents cannot be turned into issues.");
      if (p.archived) throw new Problem("Restore this plan before creating an issue", 409);
      if (p.project && p.project !== project) throw new Problem("Change the plan’s project first", 409);
      const issue = this.insertIssue(
        createIssue.parse({
          project,
          title: p.title,
          description: planDescription(p),
          priority: p.priority,
          status: issueStage[p.horizon],
          labels: [p.kind],
          assignee: "Unassigned",
        }),
        `Created from ${p.kind.toLowerCase()} #${id} in Kestrel`,
      );
      this.db
        .prepare("UPDATE plans SET archived=1,project=?,issue=?,updated=?,version=version+1 WHERE id=?")
        .run(project, issue.key, new Date().toISOString(), id);
      return { plan: this.plan(id), issue };
    });
  }
  issues() {
    return this.db.prepare(`${selectIssue} ORDER BY i.rowid DESC`).all(this.space).map(issueFromRow);
  }
  search(filter: z.infer<typeof search>) {
    const issues = this.issues().filter(
      (i) =>
        (filter.includeArchived || !i.archived) &&
        (filter.includeExamples || !i.example) &&
        (!filter.project || i.project === filter.project) &&
        (!filter.status || i.status === filter.status) &&
        (!filter.assignee || i.assignee === filter.assignee) &&
        (!filter.priority || i.priority === filter.priority) &&
        (!filter.label || i.labels.includes(filter.label)),
    );
    const results = this.rank(
      issues,
      filter.query,
      (match) => match.issue,
      (i) => i.key,
    );
    return {
      total: results.length,
      issues: results
        .slice(filter.offset, filter.offset + filter.limit)
        .map(({ item: { description, ...i }, match }) => ({
          ...i,
          summary: truncate(description, 200),
          ...(match && { match: readable(match) }),
        })),
    };
  }
  searchAll(input: z.input<typeof searchAll>) {
    return { matches: this.matches(searchAll.parse(input).query).slice(0, 90) };
  }
  private rank<T, K>(
    items: T[],
    query: string | undefined,
    matchId: (match: SearchMatch) => K | null,
    itemId: (item: T) => K,
  ): { item: T; match?: SearchMatch }[] {
    if (!query) return items.map((item) => ({ item }));
    const byId = new Map<K | null, T>(items.map((item) => [itemId(item), item]));
    return this.matches(query).flatMap((match) => {
      const item = byId.get(matchId(match));
      return item ? [{ item, match }] : [];
    });
  }
  // The one relevance order for the UI and MCP: an exact key, then every word in the title,
  // any word in the title, and the rest. BM25 alone lets short descriptions beat long titles.
  private matches(query: string) {
    const terms = searchTerms(query);
    if (!terms.length) return [];
    const title = (operator: string) => `title:(${terms.join(operator)})`;
    return this.db
      .prepare(`SELECT d.issue,d.plan,highlight(search_index,1,?,?) title,
        snippet(search_index,3,?,?,'…',24) excerpt
      FROM search_index JOIN search_docs d ON d.id=search_index.rowid
        LEFT JOIN issues i ON i.key=d.issue LEFT JOIN plans a ON a.id=d.plan
        LEFT JOIN projects p ON p.key=coalesce(i.project,a.project)
      WHERE search_index MATCH ? AND coalesce(p.workspace,a.workspace)=? AND coalesce(p.archived,0)=0
      ORDER BY coalesce(d.issue=upper(?),0) DESC,
        search_index.rowid IN (SELECT rowid FROM search_index WHERE search_index MATCH ?) DESC,
        search_index.rowid IN (SELECT rowid FROM search_index WHERE search_index MATCH ?) DESC,
        coalesce(i.archived,a.archived),bm25(search_index,8,10,4,1),
        coalesce(i.updated,a.updated) DESC,d.id DESC`)
      .all(
        matchStart,
        matchEnd,
        matchStart,
        matchEnd,
        terms.join(" AND "),
        this.space,
        query.trim(),
        title(" AND "),
        title(" OR "),
      ) as unknown as SearchMatch[];
  }
  get(key: string) {
    const row = this.db.prepare(`${selectIssue} AND i.key=?`).get(this.space, key);
    if (!row) throw new Problem(`Issue ${key} not found in this workspace`, 404);
    return issueFromRow(row);
  }
  detail(key: string): Detail {
    return {
      issue: this.get(key),
      events: this.db
        .prepare("SELECT * FROM events WHERE key=? ORDER BY id")
        .all(key) as unknown as Event[],
    };
  }
  activity(after: number, limit: number) {
    return this.db
      .prepare(`SELECT e.* FROM events e JOIN issues i ON i.key=e.key JOIN projects p ON p.key=i.project
      WHERE p.workspace=? AND p.archived=0 AND e.id>? AND i.example=0 ORDER BY e.id LIMIT ?`)
      .all(this.space, after, limit);
  }
  private record(key: string, kind: Event["kind"], body: string) {
    this.db
      .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,?,?,?,?)")
      .run(key, this.actor, kind, body, new Date().toISOString());
    this.touch();
  }
  private validateLinks(key: string, draft: Draft) {
    for (const field of ["parent", "blockedBy"] as const) {
      let targetKey = draft[field];
      const seen = new Set([key]);
      while (targetKey) {
        if (seen.has(targetKey)) throw new Problem("This relationship would form a cycle");
        seen.add(targetKey);
        const target = this.get(targetKey);
        if (target.archived && seen.size === 2)
          throw new Problem("Restore or remove the archived relationship first");
        targetKey = target[field];
      }
    }
  }
  private schedule(key: string) {
    const o = this.options();
    if (this.actor !== "You" || !o.t3Enabled || !o.autoStart) return;
    const i = this.get(key);
    if (
      i.archived ||
      i.example ||
      i.sessionStatus ||
      i.status === "In review" ||
      i.status === "Done" ||
      i.status === "Canceled"
    )
      return;
    if (
      this.db
        .prepare("SELECT 1 FROM factories WHERE workspace=? AND (project IS NULL OR project=?) LIMIT 1")
        .get(this.space, i.project)
    )
      return;
    this.db
      .prepare("INSERT OR IGNORE INTO ai_jobs(key,status,created) VALUES(?,'Queued',?)")
      .run(key, new Date().toISOString());
  }
  create(input: Draft) {
    const d = createIssue.parse(input);
    return transaction(this.db, () => this.insertIssue(d, "Created this issue"));
  }
  createMany(input: z.input<typeof createIssues>["items"]) {
    const { items } = createIssues.parse({ items: input });
    return transaction(this.db, () => {
      // Check every item before allocating keys, so no item can link to a key from this batch.
      items.forEach((item, index) => {
        try {
          this.project(item.project);
          this.validateLinks("", item);
        } catch (error) {
          if (error instanceof Problem)
            throw new Problem(`Item ${index + 1}: ${error.message}`, error.status);
          throw error;
        }
      });
      return items.map((item) => this.insertIssue(item, "Created this issue"));
    });
  }
  private insertIssue(d: Draft, message: string) {
    this.project(d.project);
    const key = allocate(this.db, d.project);
    this.validateLinks(key, d);
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO issues(key,project,title,description,status,priority,assignee,labels,due,parent,blockedBy,created,updated)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        key,
        d.project,
        d.title,
        d.description,
        d.status,
        d.priority,
        d.assignee,
        JSON.stringify([...new Set(d.labels)]),
        d.due,
        d.parent,
        d.blockedBy,
        now,
        now,
      );
    if (d.assignee === "AI") {
      this.db
        .prepare("UPDATE issues SET reviewer=? WHERE key=?")
        .run(d.reviewer || this.settings().name, key);
      this.schedule(key);
    }
    this.record(key, "created", message);
    return this.get(key);
  }
  update(input: z.infer<typeof updateIssue>) {
    const { key, version, changes } = updateIssue.parse(input);
    return transaction(this.db, () => {
      this.applyChanges(this.get(key), version, changes);
      return this.get(key);
    });
  }
  checkStop({ key, version, target }: StopTarget) {
    const issue = this.get(key);
    if (issue.version !== version || stopTarget(issue) !== target)
      throw new Problem(`Work on ${key} changed. Review the selection and retry.`, 409);
    if (
      issue.prStatus === "Publishing" ||
      this.db.prepare("SELECT 1 FROM pull_requests WHERE key=? AND lease>?").get(key, Date.now())
    )
      throw new Problem(`A request is in progress for ${key}. Refresh and retry.`, 409);
    return issue;
  }
  stopLocal(targets: StopTarget[]) {
    return transaction(this.db, () => {
      for (const target of targets) {
        const issue = this.checkStop(target);
        if (target.target === "session") throw new Problem("Interrupt the linked T3 session first.");
        if (target.target === "merge") {
          if (
            !this.db
              .prepare(
                "UPDATE pull_requests SET status='Needs attention',message='Auto-merge paused.' WHERE key=? AND status='Waiting' AND lease=0",
              )
              .run(issue.key).changes
          )
            throw new Problem("A GitHub request is in progress. Refresh and try again.", 409);
          this.record(issue.key, "git", "Paused automatic merge.");
        } else {
          // Leaving a canceled job assigned to AI would make it claimable via MCP.
          this.applyChanges(issue, target.version, { assignee: "Unassigned" });
        }
      }
      return { ok: true };
    });
  }
  archiveDone(input: z.infer<typeof archiveDone>) {
    const { issues } = archiveDone.parse(input);
    return transaction(this.db, () => {
      for (const { key, version } of issues) {
        const issue = this.get(key);
        if (issue.status !== "Done" || issue.archived)
          throw new Problem(`${key} is no longer in Done. Review the list and retry.`, 409);
        const blocked = removalBlock(issue);
        if (blocked) throw new Problem(blocked, 409);
        this.applyChanges(issue, version, { archived: true });
      }
      return { archived: issues.length };
    });
  }
  batchIssues(input: Exclude<IssueBatch, { action: "stop" }>) {
    const { action, issues } = issueBatch.parse(input);
    if (action === "stop") throw new Problem("Use the session stop action.");
    return transaction(this.db, () => {
      for (const { key, version } of issues) {
        const issue = this.get(key);
        const blocked = action !== "restore" && removalBlock(issue);
        if (blocked) throw new Problem(blocked, 409);
        if (action === "delete") this.checkEditable(issue, version, true);
        else {
          if (issue.archived === (action === "archive"))
            throw new Problem(`${key} changed. Review the selection and retry.`, 409);
          this.applyChanges(issue, version, { archived: action === "archive" });
        }
      }
      if (action === "delete") {
        // Validate the entire selection before detaching any selected parents or blockers.
        const keys = JSON.stringify(issues.map((i) => i.key));
        const ids = "SELECT value FROM json_each(?)";
        const now = new Date().toISOString();
        this.db
          .prepare(`UPDATE plans SET issue=NULL,updated=?,version=version+1 WHERE issue IN (${ids})`)
          .run(now, keys);
        this.db
          .prepare(`UPDATE issues SET
          parent=CASE WHEN parent IN (${ids}) THEN NULL ELSE parent END,
          blockedBy=CASE WHEN blockedBy IN (${ids}) THEN NULL ELSE blockedBy END,
          updated=?,version=version+1 WHERE parent IN (${ids}) OR blockedBy IN (${ids})`)
          .run(keys, keys, now, keys, keys);
        this.db.prepare(`DELETE FROM links WHERE key IN (${ids})`).run(keys);
        this.db.prepare(`DELETE FROM events WHERE key IN (${ids})`).run(keys);
        this.db.prepare(`DELETE FROM issues WHERE key IN (${ids})`).run(keys);
        this.touch();
      }
      return { count: issues.length };
    });
  }
  private checkEditable(old: Issue, version: number, workflow: boolean) {
    const { key } = old;
    if (old.resolvingKey && workflow)
      throw new Problem(`Wait for conflict resolution on ${old.resolvingKey} to finish.`, 409);
    if (old.prStatus === "Publishing" || old.prStatus === "Waiting")
      throw new Problem("Finish or pause the pending merge before editing this issue.", 409);
    if (this.db.prepare("SELECT 1 FROM pull_requests WHERE key=? AND lease>?").get(key, Date.now()))
      throw new Problem("Wait for the T3 request to finish before editing this issue.", 409);
    if (old.version !== version)
      throw new Problem("This issue changed elsewhere. Review the latest version and retry.", 409);
  }
  private applyChanges(old: Issue, version: number, changes: Changes) {
    const { key } = old;
    this.checkEditable(
      old,
      version,
      "status" in changes || "assignee" in changes || "archived" in changes,
    );
    if ("modelOverride" in changes && old.sessionStatus)
      throw new Problem("A linked T3 session already has a model.", 409);
    const next = { ...old, ...changes };
    next.reviewer = next.assignee === "AI" ? next.reviewer || this.settings().name : null;
    next.labels = [...new Set(next.labels)];
    if ("parent" in changes || "blockedBy" in changes) this.validateLinks(key, next);
    const messages = Object.keys(changes).flatMap((name) => {
      const field = name as keyof typeof changes;
      if (JSON.stringify(old[field]) === JSON.stringify(next[field])) return [];
      if (field === "archived") return [next.archived ? "Archived this issue" : "Restored this issue"];
      if (field === "modelOverride") return [`Changed AI model to ${next.modelOverride ?? "default"}`];
      if (field === "description") return ["Edited the description"];
      return [
        "Changed " +
          (field === "blockedBy" ? "blocker" : field) +
          " from " +
          display(old[field]) +
          " to " +
          display(next[field]),
      ];
    });
    if (!messages.length) return;
    if (next.assignee !== "AI" || next.status !== "In progress" || next.archived) next.agent = null;
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE issues SET title=?,description=?,status=?,priority=?,assignee=?,labels=?,due=?,parent=?,blockedBy=?,
        archived=?,agent=?,reviewer=?,modelOverride=?,version=version+1,example=0,updated=? WHERE key=?`)
      .run(
        next.title,
        next.description,
        next.status,
        next.priority,
        next.assignee,
        JSON.stringify(next.labels),
        next.due,
        next.parent,
        next.blockedBy,
        +next.archived,
        next.agent,
        next.reviewer,
        next.modelOverride ?? null,
        now,
        key,
      );
    if (
      next.assignee !== "AI" ||
      next.archived ||
      ["Done", "Canceled", "In review"].includes(next.status)
    )
      this.db.prepare("DELETE FROM ai_jobs WHERE key=?").run(key);
    else if (old.assignee !== "AI") this.schedule(key);
    if (next.assignee !== "AI" || next.archived || closed(next))
      this.db
        .prepare(
          `UPDATE factory_runs SET status='canceled',leaseUntil=0,nextRetryAt=NULL,finishedAt=?,error='Issue reassigned or closed'
          WHERE issueKey=? AND status IN ('queued','leased','running','retry_wait')`,
        )
        .run(now, key);
    if (next.archived || next.assignee !== old.assignee || next.status !== old.status)
      this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(key);
    this.record(key, "changed", messages.join("\n"));
  }
  comment(input: z.infer<typeof comment>) {
    const { key, body } = comment.parse(input);
    return transaction(this.db, () => {
      this.get(key);
      this.db
        .prepare("UPDATE issues SET updated=?,example=0 WHERE key=?")
        .run(new Date().toISOString(), key);
      this.record(key, "comment", body);
      return this.detail(key);
    });
  }
  claim(project?: string) {
    return transaction(this.db, () => {
      if (!this.options().aiClaims) throw new Problem("Agent claims are disabled in Settings", 403);
      if (project) this.project(project);
      const candidates = this.issues().filter(
        (i) =>
          !i.archived &&
          !i.example &&
          !i.jobStatus &&
          !i.sessionStatus &&
          i.assignee === "AI" &&
          i.status === "Todo" &&
          (!project || i.project === project) &&
          (!i.blockedBy ||
            !!this.db
              .prepare("SELECT 1 FROM issues WHERE key=? AND status IN ('Done','Canceled')")
              .get(i.blockedBy)) &&
          !this.db
            .prepare(
              "SELECT 1 FROM factory_runs WHERE issueKey=? AND status IN ('queued','leased','running','retry_wait') LIMIT 1",
            )
            .get(i.key),
      );
      const next = candidates
        .reverse()
        .sort(
          (a, b) =>
            priorities.indexOf(a.priority) - priorities.indexOf(b.priority) ||
            (a.due ?? "9999").localeCompare(b.due ?? "9999"),
        )[0];
      if (!next) return null;
      this.db
        .prepare(
          "UPDATE issues SET status='In progress',agent=?,updated=?,version=version+1 WHERE key=?",
        )
        .run(this.actor, new Date().toISOString(), next.key);
      this.record(next.key, "claimed", "Claimed this issue and moved it to In progress");
      return this.detail(next.key);
    });
  }
  clearExamples() {
    return transaction(this.db, () => {
      const saved = this.db
        .prepare(`UPDATE issues SET example=0 WHERE example=1 AND project IN (SELECT key FROM projects WHERE workspace=?)
        AND key IN (SELECT parent FROM issues WHERE parent IS NOT NULL UNION SELECT blockedBy FROM issues WHERE blockedBy IS NOT NULL)`)
        .run(this.space);
      const keys =
        "SELECT i.key FROM issues i JOIN projects p ON p.key=i.project WHERE p.workspace=? AND i.example=1";
      this.db.prepare(`DELETE FROM events WHERE key IN (${keys})`).run(this.space);
      const removed = this.db.prepare(`DELETE FROM issues WHERE key IN (${keys})`).run(this.space);
      this.touch();
      return { removed: removed.changes, saved: saved.changes };
    });
  }
  links(project: string) {
    this.project(project);
    return this.db
      .prepare("SELECT l.* FROM links l JOIN issues i ON l.key=i.key WHERE i.project=?")
      .all(project) as { key: string; sha: string }[];
  }
  link(key: string, sha: string, remove: boolean) {
    return transaction(this.db, () => {
      this.get(key);
      const result = this.db
        .prepare(
          remove
            ? "DELETE FROM links WHERE key=? AND sha=?"
            : "INSERT OR IGNORE INTO links(key,sha) VALUES(?,?)",
        )
        .run(key, sha);
      if (result.changes) {
        this.db.prepare("UPDATE issues SET example=0 WHERE key=?").run(key);
        this.record(key, "git", `${remove ? "Unlinked" : "Linked"} commit ${sha}`);
      }
    });
  }
  factories(): FactoryConfig[] {
    return this.db
      .prepare(`${selectFactory} ORDER BY f.project IS NOT NULL,f.project`)
      .all(this.space)
      .map(factoryFromRow);
  }
  factoryConfig(project: string | null): FactoryConfig {
    const normalized = project === null ? null : projectKey.parse(project);
    if (normalized !== null) {
      const row = this.db.prepare(`${selectFactory} AND f.project=?`).get(this.space, normalized);
      if (row) return factoryFromRow(row);
    }
    const fallback = this.db.prepare(`${selectFactory} AND f.project IS NULL`).get(this.space);
    if (fallback) return factoryFromRow(fallback);
    return {
      id: `${this.space}:default`,
      workspace: this.space,
      project: null,
      mode: "paused",
      autonomy: "supervised",
      maxConcurrency: 4,
      providerPool: [this.options().defaultModel],
      verifyCommand: "",
      reviewModel: null,
      maxAttempts: 3,
      dailyBudgetUsd: null,
      allowImportedAutoMerge: false,
      updated: new Date(0).toISOString(),
    };
  }
  saveFactory(input: z.input<typeof factoryConfigInput>): FactoryConfig {
    const config = factoryConfigInput.parse(input);
    return transaction(this.db, () => {
      if (!this.spaces().some((s) => s.id === this.space)) throw new Problem("Workspace not found", 404);
      if (config.project !== null) this.project(config.project);
      const id = config.project ? `${this.space}:${config.project}` : `${this.space}:default`;
      const now = new Date().toISOString();
      const pool = JSON.stringify([...new Set(config.providerPool)]);
      this.db
        .prepare(`INSERT INTO factories(
          id,workspace,project,mode,autonomy,maxConcurrency,providerPool,
          verifyCommand,reviewModel,maxAttempts,dailyBudgetUsd,allowImportedAutoMerge,updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          mode=excluded.mode,
          autonomy=excluded.autonomy,
          maxConcurrency=excluded.maxConcurrency,
          providerPool=excluded.providerPool,
          verifyCommand=excluded.verifyCommand,
          reviewModel=excluded.reviewModel,
          maxAttempts=excluded.maxAttempts,
          dailyBudgetUsd=excluded.dailyBudgetUsd,
          allowImportedAutoMerge=excluded.allowImportedAutoMerge,
          updated=excluded.updated`)
        .run(
          id,
          this.space,
          config.project,
          config.mode,
          config.autonomy,
          config.maxConcurrency,
          pool,
          config.verifyCommand,
          config.reviewModel,
          config.maxAttempts,
          config.dailyBudgetUsd,
          +config.allowImportedAutoMerge,
          now,
        );
      this.touch();
      const row = this.db.prepare(`${selectFactory} AND f.id=?`).get(this.space, id);
      if (!row) throw new Problem("Factory config not found", 404);
      return factoryFromRow(row);
    });
  }
  setFactoryMode(project: string | null, mode: FactoryMode): FactoryConfig {
    const parsedMode = factoryMode.parse(mode);
    const parsedProject = project === null ? null : projectKey.parse(project);
    return transaction(this.db, () => {
      if (!this.spaces().some((s) => s.id === this.space)) throw new Problem("Workspace not found", 404);
      if (parsedProject !== null) this.project(parsedProject);
      const existing =
        parsedProject === null
          ? this.db.prepare(`${selectFactory} AND f.project IS NULL`).get(this.space)
          : this.db.prepare(`${selectFactory} AND f.project=?`).get(this.space, parsedProject);
      const now = new Date().toISOString();
      if (existing) {
        const id = String(existing.id);
        this.db.prepare("UPDATE factories SET mode=?,updated=? WHERE id=?").run(parsedMode, now, id);
        this.touch();
        const updated = this.db.prepare(`${selectFactory} AND f.id=?`).get(this.space, id);
        if (!updated) throw new Problem("Factory config not found", 404);
        return factoryFromRow(updated);
      }
      const base = this.factoryConfig(parsedProject);
      const id = parsedProject ? `${this.space}:${parsedProject}` : `${this.space}:default`;
      this.db
        .prepare(`INSERT INTO factories(
          id,workspace,project,mode,autonomy,maxConcurrency,providerPool,
          verifyCommand,reviewModel,maxAttempts,dailyBudgetUsd,allowImportedAutoMerge,updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          id,
          this.space,
          parsedProject,
          parsedMode,
          base.autonomy,
          base.maxConcurrency,
          JSON.stringify(base.providerPool),
          base.verifyCommand,
          base.reviewModel,
          base.maxAttempts,
          base.dailyBudgetUsd,
          +base.allowImportedAutoMerge,
          now,
        );
      this.touch();
      const inserted = this.db.prepare(`${selectFactory} AND f.id=?`).get(this.space, id);
      if (!inserted) throw new Problem("Factory config not found", 404);
      return factoryFromRow(inserted);
    });
  }
  factoryRuns(key?: string, limit = 200): FactoryRun[] {
    const parsedKey = key === undefined ? null : issueKey.parse(key);
    const max = Math.max(1, Math.trunc(limit));
    return this.db
      .prepare(`${selectFactoryRun} AND (? IS NULL OR r.issueKey=?) ORDER BY r.id DESC LIMIT ?`)
      .all(this.space, parsedKey, parsedKey, max)
      .map(factoryRunFromRow);
  }
  latestFactoryRun(key: string): FactoryRun | null {
    const parsedKey = issueKey.parse(key);
    const row = this.db
      .prepare(`${selectFactoryRun} AND r.issueKey=? ORDER BY r.id DESC LIMIT 1`)
      .get(this.space, parsedKey);
    return row ? factoryRunFromRow(row) : null;
  }
  private factoryRun(id: number): FactoryRun {
    const row = this.db.prepare(`${selectFactoryRun} AND r.id=?`).get(this.space, planId.parse(id));
    if (!row) throw new Problem("Factory run not found in this workspace", 404);
    return factoryRunFromRow(row);
  }
  enqueueFactoryRuns(input: z.input<typeof factoryEnqueueInput>): FactoryRun[] {
    const { keys, stage, modelOverride } = factoryEnqueueInput.parse(input);
    const uniqueKeys = [...new Set(keys)];
    return transaction(this.db, () => {
      const issues = uniqueKeys.map((key) => {
        const issue = this.get(key);
        if (closed(issue))
          throw new Problem(`${issue.key} is ${issue.status} and cannot be enqueued.`, 409);
        if (issue.archived) throw new Problem(`${issue.key} is archived and cannot be enqueued.`, 409);
        if (issue.example)
          throw new Problem(`${issue.key} is an example issue and cannot be enqueued.`, 400);
        return issue;
      });
      const results: FactoryRun[] = [];
      const defaultReviewer = this.settings().name;
      for (const issue of issues) {
        const existing = this.db
          .prepare(
            `${selectFactoryRun} AND r.issueKey=? AND r.status IN ('queued','leased','running','retry_wait') ORDER BY r.id DESC LIMIT 1`,
          )
          .get(this.space, issue.key);
        if (existing) {
          results.push(factoryRunFromRow(existing));
          continue;
        }
        const config = this.factoryConfig(issue.project);
        const now = new Date().toISOString();
        const nextReviewer = issue.reviewer || defaultReviewer;
        const nextModelOverride =
          modelOverride !== undefined && !issue.sessionStatus
            ? modelOverride
            : (issue.modelOverride ?? null);
        if (
          issue.assignee !== "AI" ||
          issue.reviewer !== nextReviewer ||
          (issue.modelOverride ?? null) !== nextModelOverride
        ) {
          this.db
            .prepare(
              "UPDATE issues SET assignee='AI',reviewer=?,modelOverride=?,updated=?,version=version+1 WHERE key=?",
            )
            .run(nextReviewer, nextModelOverride, now, issue.key);
        }
        this.db.prepare("DELETE FROM ai_jobs WHERE key=?").run(issue.key);
        const row = this.db
          .prepare(
            "INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,createdAt) VALUES(?,?,1,?,'queued',?)",
          )
          .run(issue.key, stage, config.maxAttempts, now);
        this.record(issue.key, "changed", `Queued for factory (${stage})`);
        results.push(this.factoryRun(Number(row.lastInsertRowid)));
      }
      return results;
    });
  }
  leaseFactoryRun(
    runId: number,
    leaseMs: number,
    expectedStatuses: readonly FactoryRunStatus[] = ["queued", "retry_wait"],
  ): FactoryRun | null {
    const id = planId.parse(runId);
    const duration = Math.max(1, Math.trunc(leaseMs));
    const allowed = expectedStatuses.map((s) => factoryRunStatus.parse(s));
    if (!allowed.length) throw new Problem("Provide at least one expected run status");
    return transaction(this.db, () => {
      const owned = this.db.prepare(`${selectFactoryRun} AND r.id=?`).get(this.space, id);
      if (!owned) return null;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const result = this.db
        .prepare(`UPDATE factory_runs
          SET status='leased',leaseUntil=?,startedAt=coalesce(startedAt,?)
          WHERE id=?
            AND status IN (SELECT value FROM json_each(?))
            AND (leaseUntil=0 OR leaseUntil<=?)
            AND (nextRetryAt IS NULL OR nextRetryAt<=?)`)
        .run(nowMs + duration, nowIso, id, JSON.stringify(allowed), nowMs, nowIso);
      if (!result.changes) return null;
      this.touch();
      return this.factoryRun(id);
    });
  }
  updateFactoryRun(
    runId: number,
    patch: FactoryRunPatch,
    expectedLeaseUntil?: number,
  ): FactoryRun | null {
    const id = planId.parse(runId);
    return transaction(this.db, () => {
      const current = this.factoryRun(id);
      if (expectedLeaseUntil !== undefined && current.leaseUntil !== expectedLeaseUntil) return null;
      const next: FactoryRun = {
        ...current,
        stage: patch.stage !== undefined ? factoryStage.parse(patch.stage) : current.stage,
        attempt: patch.attempt !== undefined ? patch.attempt : current.attempt,
        maxAttempts: patch.maxAttempts !== undefined ? patch.maxAttempts : current.maxAttempts,
        status: patch.status !== undefined ? factoryRunStatus.parse(patch.status) : current.status,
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
      const sql =
        expectedLeaseUntil === undefined
          ? `UPDATE factory_runs SET stage=?,attempt=?,maxAttempts=?,status=?,provider=?,model=?,threadId=?,
              branch=?,worktreePath=?,baseSha=?,headSha=?,treeSha=?,leaseUntil=?,nextRetryAt=?,costUsd=?,
              summary=?,error=?,startedAt=?,finishedAt=? WHERE id=?`
          : `UPDATE factory_runs SET stage=?,attempt=?,maxAttempts=?,status=?,provider=?,model=?,threadId=?,
              branch=?,worktreePath=?,baseSha=?,headSha=?,treeSha=?,leaseUntil=?,nextRetryAt=?,costUsd=?,
              summary=?,error=?,startedAt=?,finishedAt=? WHERE id=? AND leaseUntil=?`;
      const args = [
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
        id,
        ...(expectedLeaseUntil === undefined ? [] : [expectedLeaseUntil]),
      ];
      const result = this.db.prepare(sql).run(...args);
      if (!result.changes) return null;
      this.touch();
      return this.factoryRun(id);
    });
  }
  cancelActiveRuns(key: string, reason = "Canceled by user"): number {
    const parsedKey = issueKey.parse(key);
    return transaction(this.db, () => {
      this.get(parsedKey);
      const now = new Date().toISOString();
      const result = this.db
        .prepare(
          `UPDATE factory_runs SET status='canceled',leaseUntil=0,nextRetryAt=NULL,finishedAt=?,error=?
          WHERE issueKey=? AND status IN ('queued','leased','running','retry_wait')`,
        )
        .run(now, reason, parsedKey);
      if (result.changes) this.touch();
      return Number(result.changes);
    });
  }
  cronJobs(): CronJob[] {
    return this.db.prepare(`${selectCronJob} ORDER BY c.id ASC`).all(this.space).map(cronJobFromRow);
  }
  cronJob(id: number): CronJob {
    const row = this.db.prepare(`${selectCronJob} AND c.id=?`).get(this.space, planId.parse(id));
    if (!row) throw new Problem("Cron job not found in this workspace", 404);
    return cronJobFromRow(row);
  }
  createCronJob(input: z.input<typeof cronJobInput>, nextRunAt: string): CronJob {
    const job = cronJobInput.parse(input);
    const nextRun = nextRunAt.trim();
    if (!nextRun) throw new Problem("Provide nextRunAt");
    return transaction(this.db, () => {
      if (!this.spaces().some((s) => s.id === this.space)) throw new Problem("Workspace not found", 404);
      if (job.project !== null) this.project(job.project);
      const now = new Date().toISOString();
      const row = this.db
        .prepare(`INSERT INTO cron_jobs(
          workspace,project,name,schedule,kind,prompt,modelOverride,enabled,nextRunAt,updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(
          this.space,
          job.project,
          job.name,
          job.schedule,
          job.kind,
          job.prompt,
          job.modelOverride,
          +job.enabled,
          nextRun,
          now,
        );
      this.touch();
      return this.cronJob(Number(row.lastInsertRowid));
    });
  }
  updateCronJob(input: z.input<typeof cronJobUpdate>, nextRunAt?: string): CronJob {
    const patch = cronJobUpdate.parse(input);
    return transaction(this.db, () => {
      const old = this.cronJob(patch.id);
      const project = patch.project !== undefined ? patch.project : old.project;
      if (project !== null) this.project(project);
      const now = new Date();
      const nowIso = now.toISOString();
      const schedule = patch.schedule !== undefined ? patch.schedule : old.schedule;
      const enabled = patch.enabled !== undefined ? patch.enabled : old.enabled;
      let resolvedNextRunAt = nextRunAt !== undefined ? nextRunAt.trim() : old.nextRunAt;
      if (nextRunAt === undefined && !old.enabled && enabled && old.nextRunAt <= nowIso) {
        try {
          resolvedNextRunAt = nextCronRun(schedule, now).toISOString();
        } catch (error) {
          throw new Problem(error instanceof Error ? error.message : "Invalid cron schedule", 400);
        }
      }
      const next = {
        project,
        name: patch.name !== undefined ? patch.name : old.name,
        schedule,
        kind: patch.kind !== undefined ? patch.kind : old.kind,
        prompt: patch.prompt !== undefined ? patch.prompt : old.prompt,
        modelOverride: patch.modelOverride !== undefined ? patch.modelOverride : old.modelOverride,
        enabled,
        nextRunAt: resolvedNextRunAt,
      };
      if (!next.nextRunAt) throw new Problem("Provide nextRunAt");
      this.db
        .prepare(`UPDATE cron_jobs
          SET project=?,name=?,schedule=?,kind=?,prompt=?,modelOverride=?,enabled=?,nextRunAt=?,updated=?
          WHERE id=?`)
        .run(
          next.project,
          next.name,
          next.schedule,
          next.kind,
          next.prompt,
          next.modelOverride,
          +next.enabled,
          next.nextRunAt,
          nowIso,
          patch.id,
        );
      this.touch();
      return this.cronJob(patch.id);
    });
  }
  deleteCronJob(id: number): { ok: true } {
    const parsedId = planId.parse(id);
    return transaction(this.db, () => {
      this.cronJob(parsedId);
      this.db.prepare("DELETE FROM cron_jobs WHERE id=?").run(parsedId);
      this.touch();
      return { ok: true as const };
    });
  }
  cronRuns(jobId?: number, limit = 50): CronRun[] {
    const parsedJobId = jobId === undefined ? null : planId.parse(jobId);
    const max = Math.max(1, Math.trunc(limit));
    return this.db
      .prepare(`${selectCronRun} AND (? IS NULL OR r.jobId=?) ORDER BY r.id DESC LIMIT ?`)
      .all(this.space, parsedJobId, parsedJobId, max)
      .map(cronRunFromRow);
  }
  recordCronRun(
    jobId: number,
    scheduledFor: string,
    status: CronRunStatus = "running",
    summary = "",
  ): CronRun | null {
    const parsedJobId = planId.parse(jobId);
    const parsedStatus = cronRunStatus.parse(status);
    const slot = scheduledFor.trim();
    if (!slot) throw new Problem("Provide scheduledFor");
    return transaction(this.db, () => {
      this.cronJob(parsedJobId);
      const now = new Date().toISOString();
      const finishedAt = parsedStatus === "running" ? null : now;
      const result = this.db
        .prepare(
          "INSERT OR IGNORE INTO cron_runs(jobId,scheduledFor,status,summary,startedAt,finishedAt) VALUES(?,?,?,?,?,?)",
        )
        .run(parsedJobId, slot, parsedStatus, summary, now, finishedAt);
      if (!result.changes) return null;
      const lastError = parsedStatus === "failed" ? summary || "Cron job failed" : null;
      this.db
        .prepare("UPDATE cron_jobs SET lastRunAt=?,lastStatus=?,lastError=?,updated=? WHERE id=?")
        .run(now, parsedStatus, lastError, now, parsedJobId);
      this.touch();
      const inserted = this.db
        .prepare(`${selectCronRun} AND r.id=?`)
        .get(this.space, Number(result.lastInsertRowid));
      if (!inserted) throw new Problem("Cron run not found", 404);
      return cronRunFromRow(inserted);
    });
  }
  finishCronRun(
    runId: number,
    status: Exclude<CronRunStatus, "running">,
    summary: string,
    nextRunAt?: string,
    error?: string | null,
  ): CronRun {
    const parsedId = planId.parse(runId);
    const parsedStatus = cronRunStatus.parse(status);
    if (parsedStatus === "running") throw new Problem("Provide a terminal cron run status");
    return transaction(this.db, () => {
      const existing = this.db.prepare(`${selectCronRun} AND r.id=?`).get(this.space, parsedId);
      if (!existing) throw new Problem("Cron run not found in this workspace", 404);
      const run = cronRunFromRow(existing);
      const now = new Date().toISOString();
      const lastError =
        error !== undefined ? error : parsedStatus === "failed" ? summary || "Cron job failed" : null;
      this.db
        .prepare("UPDATE cron_runs SET status=?,summary=?,finishedAt=? WHERE id=?")
        .run(parsedStatus, summary, now, parsedId);
      this.db
        .prepare(
          "UPDATE cron_jobs SET lastRunAt=?,lastStatus=?,lastError=?,nextRunAt=coalesce(?,nextRunAt),updated=? WHERE id=?",
        )
        .run(now, parsedStatus, lastError, nextRunAt ?? null, now, run.jobId);
      this.touch();
      const updated = this.db.prepare(`${selectCronRun} AND r.id=?`).get(this.space, parsedId);
      if (!updated) throw new Problem("Cron run not found", 404);
      return cronRunFromRow(updated);
    });
  }
  factorySnapshot(
    telemetryOverrides?: Partial<FactoryTelemetry>,
    project?: string | null,
  ): FactorySnapshot {
    const scopedProject =
      project === undefined || project === null ? null : this.project(projectKey.parse(project)).key;
    const now = new Date().toISOString();
    const todayUtcStart = `${now.slice(0, 10)}T00:00:00.000Z`;
    const persisted = this.db
      .prepare(
        `${selectFactory} AND (? IS NULL OR f.project IS NULL OR f.project=?) ORDER BY f.project IS NOT NULL,f.project`,
      )
      .all(this.space, scopedProject, scopedProject)
      .map(factoryFromRow);
    const defaultConfig = persisted.find((c) => c.project === null) ?? this.factoryConfig(null);
    const configs = persisted.some((c) => c.project === null)
      ? persisted
      : [defaultConfig, ...persisted];
    const scopedIssues = this.db
      .prepare(`${selectIssue} AND (? IS NULL OR i.project=?) ORDER BY i.rowid DESC`)
      .all(this.space, scopedProject, scopedProject)
      .map(issueFromRow);
    const issueByKey = new Map(scopedIssues.map((i) => [i.key, i]));
    const countRows = this.db
      .prepare(`SELECT r.issueKey,count(*) AS cnt
        FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
        WHERE p.workspace=? AND p.archived=0 AND (? IS NULL OR i.project=?)
        GROUP BY r.issueKey`)
      .all(this.space, scopedProject, scopedProject) as { issueKey: string; cnt: number }[];
    const countsByIssue = new Map(countRows.map((row) => [row.issueKey, Number(row.cnt)]));
    const latestRows = this.db
      .prepare(`SELECT r.id,r.issueKey,r.stage,r.attempt,r.maxAttempts,r.status,r.provider,r.model,
        r.threadId,r.branch,r.worktreePath,r.baseSha,r.headSha,r.treeSha,r.leaseUntil,r.nextRetryAt,
        r.costUsd,r.summary,r.error,r.createdAt,r.startedAt,r.finishedAt
        FROM factory_runs r
        JOIN (
          SELECT r2.issueKey,max(r2.id) AS maxId
          FROM factory_runs r2 JOIN issues i ON i.key=r2.issueKey JOIN projects p ON p.key=i.project
          WHERE p.workspace=? AND p.archived=0 AND (? IS NULL OR i.project=?)
          GROUP BY r2.issueKey
        ) latest ON latest.maxId=r.id`)
      .all(this.space, scopedProject, scopedProject);
    const latestByIssue = new Map(
      latestRows.map((row) => {
        const run = factoryRunFromRow(row);
        return [run.issueKey, run] as const;
      }),
    );
    const isBlocked = (issue: Issue) => {
      if (!issue.blockedBy) return false;
      const blocker = issueByKey.get(issue.blockedBy);
      if (blocker) return blocker.status !== "Done" && blocker.status !== "Canceled";
      const row = this.db.prepare("SELECT status FROM issues WHERE key=?").get(issue.blockedBy);
      return !row || (row.status !== "Done" && row.status !== "Canceled");
    };
    const cards: FactoryCard[] = scopedIssues
      .filter((i) => !i.archived && !i.example && i.status !== "Canceled")
      .map((issue) => {
        const latestRun = latestByIssue.get(issue.key) ?? null;
        const blocked = isBlocked(issue);
        return {
          issue,
          lane: factoryLaneFor(issue, latestRun, blocked),
          latestRun,
          runsCount: countsByIssue.get(issue.key) ?? 0,
          blocked,
        };
      });
    const runStats = this.db
      .prepare(`SELECT
        coalesce(sum(CASE WHEN r.status IN ('leased','running') THEN 1 ELSE 0 END),0) AS activeRuns,
        coalesce(sum(CASE WHEN r.status IN ('queued','retry_wait') THEN 1 ELSE 0 END),0) AS queuedRuns,
        coalesce(sum(CASE WHEN coalesce(r.finishedAt,r.createdAt)>=? THEN coalesce(r.costUsd,0) ELSE 0 END),0) AS spendTodayUsd
        FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
        WHERE p.workspace=? AND p.archived=0 AND (? IS NULL OR i.project=?)`)
      .get(todayUtcStart, this.space, scopedProject, scopedProject);
    const projectConfig = scopedProject ? persisted.find((c) => c.project === scopedProject) : undefined;
    const runningProjectConfigs = persisted.filter((c) => c.project !== null && c.mode === "running");
    const maxConcurrency = scopedProject
      ? (projectConfig ?? defaultConfig).maxConcurrency
      : defaultConfig.mode === "running" || runningProjectConfigs.length === 0
        ? defaultConfig.maxConcurrency
        : runningProjectConfigs.reduce((sum, c) => sum + c.maxConcurrency, 0);
    const dailyBudgetUsd = scopedProject
      ? (projectConfig?.dailyBudgetUsd ?? defaultConfig.dailyBudgetUsd)
      : defaultConfig.dailyBudgetUsd;
    const shippedToday = scopedIssues.filter((i) => {
      if (i.example || i.status === "Canceled") return false;
      if (i.status !== "Done" && i.prStatus !== "Merged") return false;
      const run = latestByIssue.get(i.key);
      return (
        i.updated >= todayUtcStart ||
        Boolean(run && run.status === "passed" && run.finishedAt && run.finishedAt >= todayUtcStart)
      );
    }).length;
    const runs = this.db
      .prepare(`${selectFactoryRun} AND (? IS NULL OR i.project=?) ORDER BY r.id DESC LIMIT 200`)
      .all(this.space, scopedProject, scopedProject)
      .map(factoryRunFromRow);
    const crons = this.db
      .prepare(`${selectCronJob} AND (? IS NULL OR c.project IS NULL OR c.project=?) ORDER BY c.id ASC`)
      .all(this.space, scopedProject, scopedProject)
      .map(cronJobFromRow);
    const cronRuns = this.db
      .prepare(
        `${selectCronRun} AND (? IS NULL OR c.project IS NULL OR c.project=?) ORDER BY r.id DESC LIMIT 50`,
      )
      .all(this.space, scopedProject, scopedProject)
      .map(cronRunFromRow);
    const telemetry: FactoryTelemetry = {
      activeRuns: Number(runStats?.activeRuns ?? 0),
      maxConcurrency,
      queuedRuns: Number(runStats?.queuedRuns ?? 0),
      needsHuman: cards.filter((c) => c.lane === "needs_human").length,
      mergeQueue: cards.filter((c) => c.lane === "merge_queue").length,
      shippedToday,
      spendTodayUsd: Number(runStats?.spendTodayUsd ?? 0),
      dailyBudgetUsd,
      providers: [],
      ...telemetryOverrides,
    };
    return {
      workspace: this.space,
      revision: this.settings().revision,
      updatedAt: now,
      configs,
      cards,
      runs,
      crons,
      cronRuns,
      telemetry,
    };
  }
}
