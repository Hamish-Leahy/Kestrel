import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import {
  comment,
  createIssue,
  type Detail,
  type Draft,
  type Event,
  type Issue,
  type Options,
  type Project,
  preferences,
  priorities,
  type SpaceInfo,
  type State,
  type search,
  updateIssue,
  usageQuery,
  type Workspace,
} from "../shared/model";
import { allocate, transaction } from "./storage";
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
  (SELECT status FROM resolution_sessions s WHERE s.key=i.key) sessionStatus,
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
function display(value: unknown) {
  if (Array.isArray(value)) return value.join(", ") || "none";
  return String(value ?? "none");
}
export class Tracker {
  constructor(
    readonly db: DatabaseSync,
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
  configure(name: string, info: Omit<SpaceInfo, "id">, options: Options) {
    return transaction(this.db, () => {
      this.checkName(info.name, this.space);
      if (!this.spaces().some((w) => w.id === options.destination))
        throw new Problem("Choose a valid workspace");
      this.db
        .prepare("UPDATE workspaces SET name=?,logo=? WHERE id=?")
        .run(info.name, info.logo, this.space);
      this.db
        .prepare("UPDATE settings SET name=?,options=?,revision=revision+1")
        .run(name, JSON.stringify(options));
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
      WHERE i.project=? AND pr.status IN ('Publishing','Waiting')`)
      .get(key);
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
  rename(name: string) {
    this.db.prepare("UPDATE settings SET name=?,revision=revision+1").run(name);
  }
  touch() {
    this.db.exec("UPDATE settings SET revision=revision+1");
  }
  state(): State {
    return {
      ...this.settings(),
      workspace: this.space,
      projects: this.projects(),
      archivedProjects: this.projects(true),
      spaces: this.spaces(),
      options: this.options(),
      issues: this.issues(),
      alerts: this.db
        .prepare(
          "SELECT a.id,a.key,p.workspace,a.message,a.time FROM alerts a JOIN issues i ON i.key=a.key JOIN projects p ON p.key=i.project WHERE a.seen=0 AND p.archived=0 AND i.archived=0 ORDER BY a.id DESC LIMIT 100",
        )
        .all() as unknown as State["alerts"],
    };
  }
  issues() {
    return this.db.prepare(`${selectIssue} ORDER BY i.rowid DESC`).all(this.space).map(issueFromRow);
  }
  search(filter: z.infer<typeof search>) {
    const query = filter.query?.toLowerCase();
    const results = this.issues().filter(
      (i) =>
        (filter.includeArchived || !i.archived) &&
        (filter.includeExamples || !i.example) &&
        (!filter.project || i.project === filter.project) &&
        (!filter.status || i.status === filter.status) &&
        (!filter.assignee || i.assignee === filter.assignee) &&
        (!filter.priority || i.priority === filter.priority) &&
        (!filter.label || i.labels.includes(filter.label)) &&
        (!query || [i.key, i.title, i.description, ...i.labels].join(" ").toLowerCase().includes(query)),
    );
    return {
      total: results.length,
      issues: results
        .slice(filter.offset, filter.offset + filter.limit)
        .map(({ description, ...i }) => ({ ...i, summary: description.slice(0, 200) })),
    };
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
    return transaction(this.db, () => {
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
      this.record(key, "created", "Created this issue");
      return this.get(key);
    });
  }
  update(input: z.infer<typeof updateIssue>) {
    const { key, version, changes } = updateIssue.parse(input);
    return transaction(this.db, () => {
      const old = this.get(key);
      if (old.prStatus === "Publishing" || old.prStatus === "Waiting")
        throw new Problem("Finish or pause the pending merge before editing this issue.", 409);
      if (old.version !== version)
        throw new Problem("This issue changed elsewhere. Review the latest version and retry.", 409);
      const next = { ...old, ...changes };
      next.reviewer = next.assignee === "AI" ? next.reviewer || this.settings().name : null;
      next.labels = [...new Set(next.labels)];
      if ("parent" in changes || "blockedBy" in changes) this.validateLinks(key, next);
      const messages = Object.keys(changes).flatMap((name) => {
        const field = name as keyof typeof changes;
        if (JSON.stringify(old[field]) === JSON.stringify(next[field])) return [];
        if (field === "archived") return [next.archived ? "Archived this issue" : "Restored this issue"];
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
      if (!messages.length) return old;
      if (next.assignee !== "AI" || next.status !== "In progress" || next.archived) next.agent = null;
      this.db
        .prepare(`UPDATE issues SET title=?,description=?,status=?,priority=?,assignee=?,labels=?,due=?,parent=?,blockedBy=?,
        archived=?,agent=?,reviewer=?,version=version+1,example=0,updated=? WHERE key=?`)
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
      if (next.status !== "In review") this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(key);
      this.record(key, "changed", messages.join("\n"));
      return this.get(key);
    });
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
