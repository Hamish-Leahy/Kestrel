import type { z } from "zod";
import {
  archiveDone,
  type Changes,
  comment,
  createIssue,
  createIssues,
  createPlan,
  type Detail,
  type Draft,
  displayName,
  type Event,
  type Issue,
  type IssueBatch,
  type ItemType,
  issueBatch,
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
      this.db.prepare("UPDATE projects SET workspace=? WHERE key=?").run(target, key);
      this.db
        .prepare("UPDATE plans SET workspace=?,version=version+1,updated=? WHERE project=?")
        .run(target, new Date().toISOString(), key);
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
        new Date().toISOString(),
        key,
      );
    if (
      next.assignee !== "AI" ||
      next.archived ||
      ["Done", "Canceled", "In review"].includes(next.status)
    )
      this.db.prepare("DELETE FROM ai_jobs WHERE key=?").run(key);
    else if (old.assignee !== "AI") this.schedule(key);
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
              .get(i.blockedBy)),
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
}
