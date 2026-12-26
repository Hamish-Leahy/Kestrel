import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { defaultWorkspace, type Project, project, type Status, type SyncReport } from "../shared/model";
import { truncate } from "../shared/text";
import { discovery } from "./discovery";
import { git, repoRoot } from "./git";
import type { Database } from "./storage";
import { allocate, transaction } from "./storage";
import { Tracker } from "./tracker";

const exec = promisify(execFile);
const ghIssue = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(["OPEN", "CLOSED"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
});
export type RemoteIssue = z.infer<typeof ghIssue>;
export function githubOrigin(url: string) {
  const slug = url.match(
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
  )?.[1];
  if (!slug || slug.split("/").some((part) => part.startsWith("."))) return null;
  return slug.toLowerCase();
}
async function fetchIssues(slug: string, closed: boolean): Promise<RemoteIssue[]> {
  const [owner, name] = slug.split("/");
  const query = `query($owner:String!, $name:String!, $endCursor:String){
 repository(owner:$owner,name:$name){
 issues(first:100, after:$endCursor, states:${closed ? "[OPEN,CLOSED]" : "[OPEN]"}, orderBy:{field:CREATED_AT,direction:ASC}){
 pageInfo{hasNextPage endCursor}
 nodes{number title body state createdAt updatedAt labels(first:8){nodes{name}}}
 }}}`;
  const { stdout } = await exec(
    "gh",
    [
      "api",
      "graphql",
      "--hostname",
      "github.com",
      "--paginate",
      "--slurp",
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `query=${query}`,
    ],
    {
      timeout: 60000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    },
  );
  return z
    .array(
      z.object({
        data: z.object({ repository: z.object({ issues: z.object({ nodes: z.array(ghIssue) }) }) }),
      }),
    )
    .parse(JSON.parse(stdout))
    .flatMap((p) => p.data.repository.issues.nodes);
}
export function ingest(tracker: Tracker, p: Project, slug: string, issues: RemoteIssue[]) {
  const db = tracker.db;
  return transaction(db, () => {
    let imported = 0,
      updated = 0;
    if (tracker.project(p.key).path !== p.path) return { imported, updated };
    for (const raw of issues) {
      const source = `https://github.com/${slug}/issues/${raw.number}`;
      const old = db
        .prepare(
          "SELECT key,version,sourceVersion,status,title,description,labels FROM issues WHERE source=? AND project=?",
        )
        .get(source, p.key);
      const title = truncate(raw.title.trim(), 240) || `GitHub issue #${raw.number}`;
      const description = truncate(raw.body ?? "", 50000);
      const status: Status = raw.state === "CLOSED" ? "Done" : "Todo";
      const labels = JSON.stringify(
        raw.labels.nodes.map((l) => truncate(l.name.trim(), 32)).filter(Boolean),
      );
      if (!old) {
        if (db.prepare("SELECT 1 FROM issues WHERE source=?").get(source)) continue;
        const key = allocate(db, p.key);
        db.prepare(`INSERT INTO issues(key,project,title,description,status,priority,assignee,labels,created,updated,source,sourceVersion)
         VALUES(?,?,?,?,?,'None','Unassigned',?,?,?,?,1)`).run(
          key,
          p.key,
          title,
          description,
          status,
          labels,
          raw.createdAt,
          raw.updatedAt,
          source,
        );
        db.prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,'GitHub','created',?,?)").run(
          key,
          `Imported #${raw.number} from ${slug}`,
          new Date().toISOString(),
        );
        imported++;
      } else if (
        old.version === old.sourceVersion &&
        (old.title !== title ||
          old.description !== description ||
          old.status !== status ||
          old.labels !== labels)
      ) {
        db.prepare(
          "UPDATE issues SET title=?,description=?,status=?,labels=?,updated=?,version=version+1,sourceVersion=version+1 WHERE key=?",
        ).run(title, description, status, labels, raw.updatedAt, old.key);
        db.prepare(
          "INSERT INTO events(key,actor,kind,body,time) VALUES(?,'GitHub','changed','Synced issue details from GitHub',?)",
        ).run(old.key, new Date().toISOString());
        updated++;
      }
    }
    if (imported + updated) tracker.touch();
    return { imported, updated };
  });
}
function empty(): SyncReport {
  return {
    running: false,
    checked: "",
    scanned: 0,
    connected: 0,
    remotes: 0,
    imported: 0,
    updated: 0,
    errors: [],
  };
}
export class Synchronizer {
  report: SyncReport = empty();
  pending?: Promise<SyncReport>;
  constructor(private db: Database) {}
  sync() {
    this.pending ??= this.perform().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async perform() {
    const report = empty();
    this.report = report;
    report.running = true;
    const options = new Tracker(this.db, defaultWorkspace).options();
    const tracker = new Tracker(this.db, options.destination);
    try {
      if (options.autoConnect) {
        try {
          const available = await discovery(tracker, true);
          report.scanned = available.repositories.length;
          if (available.skipped || available.limited)
            report.errors.push("Some folders could not be scanned. Review your discovery folders.");
          if (tracker.options().autoConnect && tracker.options().destination === options.destination) {
            for (const r of available.repositories) {
              try {
                tracker.saveProject(
                  project.parse({ name: r.name, key: r.prefix, path: r.path, icon: "code" }),
                  false,
                );
                report.connected++;
              } catch {
                report.errors.push(`Could not add ${r.name}. Check for duplicate project names.`);
              }
            }
          }
        } catch {
          report.errors.push("Could not read discovery folders. Check paths and Mac permissions.");
        }
      }
      if (options.github) {
        const seen = new Set<string>();
        for (const { id } of tracker.spaces()) {
          const scope = new Tracker(this.db, id);
          for (const p of scope.projects()) {
            if (!p.path || !tracker.options().github) continue;
            try {
              const root = await repoRoot(p.path);
              const url = await git(root, "config", "--get", "remote.origin.url").catch(() => "");
              const slug = githubOrigin(url);
              if (!slug || seen.has(slug)) continue;
              const issues = await fetchIssues(slug, options.includeClosed);
              if (!tracker.options().github) break;
              const counts = ingest(scope, p, slug, issues);
              report.imported += counts.imported;
              report.updated += counts.updated;
              report.remotes++;
              seen.add(slug);
            } catch {
              report.errors.push(`${p.key} · Check repository access and GitHub CLI sign-in.`);
            }
          }
        }
      }
    } catch {
      report.errors.push("Repository sync paused after a local database error.");
    } finally {
      report.running = false;
      report.checked = new Date().toISOString();
    }
    return report;
  }
}
