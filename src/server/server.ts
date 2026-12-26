import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { z } from "zod";
import {
  approval,
  comment,
  createIssue,
  diffRequest,
  issueKey,
  preferences,
  project,
  projectKey,
  spaceInfo,
  updateIssue,
  workspace,
} from "../shared/model";
import { discovery } from "./discovery";
import { extractKeys, linkedDiff, repoLogos, repoRoot, repositories } from "./git";
import { Reviews } from "./reviews";
import { home, openDatabase, snapshot } from "./storage";
import { Synchronizer } from "./sync";
import { checkSession, checkSessions, initSessions, launch, session, startAssigned } from "./t3";
import { Problem, Tracker } from "./tracker";
import { removeWorktree, worktrees } from "./worktrees";

process.umask(0o077);
const db = openDatabase();
initSessions(db);
const syncer = new Synchronizer(db);
const reviews = new Reviews(db);
const pollReviews = () =>
  void reviews.poll().catch((error) => console.error("PR sync failed", error.message));
const runJobs = () => {
  void startAssigned(db).catch((error) => console.error("Assignment dispatch failed", error.message));
};

if (process.env.KESTREL_DEV !== "1") {
  db.exec(
    "UPDATE ai_jobs SET status='Queued' WHERE status='Starting' AND NOT EXISTS(SELECT 1 FROM resolution_sessions s WHERE s.key=ai_jobs.key)",
  );
  setTimeout(runJobs, 900).unref();
  setInterval(runJobs, 10000).unref();
  setInterval(() => void checkSessions(db), 30000).unref();
  setTimeout(() => void checkSessions(db), 1500).unref();
  setTimeout(pollReviews, 2500).unref();
  setInterval(pollReviews, 30000).unref();
  const scheduled = () => {
    const o = new Tracker(db, "hld").options();
    if (
      (o.autoConnect || o.github) &&
      (!syncer.report.checked || Date.now() - Date.parse(syncer.report.checked) >= o.interval * 60000)
    )
      void syncer.sync();
  };
  setTimeout(scheduled, 1200).unref();
  setInterval(scheduled, 30000).unref();
}
const port = Number(process.env.KESTREL_PORT || 4317);
const origins = new Set(["127.0.0.1", "localhost"].map((h) => `${h}:${port}`));
if (process.env.KESTREL_DEV === "1") origins.add("127.0.0.1:5173");
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};
function send(res: ServerResponse, value: unknown, code = 200) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json" || req.headers["x-kestrel"] !== "local")
    throw new Problem("Use the local app", 403);
  let raw = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 512000) throw new Problem("Payload too large", 413);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Problem("Invalid JSON");
  }
}
async function dispatch(req: IncomingMessage, url: URL) {
  const path = url.pathname;
  if (path === "/api/health" && req.method === "GET") return { service: "kestrel", version: 1 };
  const service = new Tracker(db, workspace.parse(url.searchParams.get("workspace")));
  if (req.method === "GET") {
    switch (path) {
      case "/api/session":
        return session(service, issueKey.parse(url.searchParams.get("key"))) ?? null;
      case "/api/sync":
        return syncer.report;
      case "/api/state":
        return service.state();
      case "/api/usage":
        return service.usage({
          project: url.searchParams.get("project") ?? undefined,
          days: url.searchParams.has("days") ? Number(url.searchParams.get("days")) : undefined,
        });
      case "/api/revision":
        return service.settings();
      case "/api/issue":
        return service.detail(issueKey.parse(url.searchParams.get("key")));
      case "/api/discovery":
        return discovery(service, url.searchParams.has("refresh"));
      case "/api/worktrees":
        return worktrees(service, projectKey.parse(url.searchParams.get("project")));
      case "/api/git":
        return repositories(service);
      case "/api/config":
        return {
          mcpServers: {
            kestrel: {
              command: process.env.KESTREL_NODE || process.execPath,
              args: [
                join(
                  process.env.KESTREL_DEV === "1" ? join(process.cwd(), "dist") : import.meta.dirname,
                  "mcp.mjs",
                ),
              ],
              ...(process.env.KESTREL_HOME ? { env: { KESTREL_HOME: home } } : {}),
            },
          },
        };
    }
  }
  if (req.method === "POST") {
    const input = await body(req);
    switch (path) {
      case "/api/remove-worktree":
        return removeWorktree(service, input);

      case "/api/diff": {
        const request = diffRequest.parse(input);
        return request.type === "review" ? reviews.diff(service, request) : linkedDiff(service, request);
      }
      case "/api/review-preview": {
        const { key, version } = approval.pick({ key: true, version: true }).parse(input);
        return reviews.preview(service, key, version);
      }
      case "/api/review":
        return reviews.approve(service, approval.parse(input));
      case "/api/pause-merge":
        return reviews.pause(service, issueKey.parse(input.key));
      case "/api/resolve": {
        const { key, version } = z
          .object({ key: issueKey, version: z.number().int().positive() })
          .parse(input);
        return launch(service, key, version);
      }
      case "/api/session":
        return checkSession(service, issueKey.parse(input.key));
      case "/api/sessions":
        pollReviews();
        await checkSessions(db, service.space);
        return { ok: true };
      case "/api/read-alert": {
        const id = z.number().int().positive().parse(input.id);
        db.prepare("UPDATE alerts SET seen=1 WHERE id=?").run(id);
        service.touch();
        return { ok: true };
      }
      case "/api/settings": {
        const { name, info, options } = z
          .object({ name: z.string().trim().min(1).max(60), info: spaceInfo, options: preferences })
          .parse(input);
        return service.configure(name, info, options);
      }
      case "/api/logos": {
        const p = service.project(projectKey.parse(input.key));
        if (!p.path) throw new Problem("Connect a Git repo first");
        return repoLogos(p.path).catch(() => {
          throw new Problem("No accessible images in this repo's current commit");
        });
      }
      case "/api/sync":
        return syncer.sync();
      case "/api/workspaces":
        return service.createWorkspace(spaceInfo.parse(input));
      case "/api/project-batch": {
        const { keys, action, confirmation } = z
          .object({
            keys: z.array(projectKey).min(1).max(1000),
            action: z.enum(["archive", "delete"]),
            confirmation: z.string(),
          })
          .parse(input);
        if (action === "delete") {
          if (confirmation !== `DELETE ${keys.length}`) throw new Problem("Type the full confirmation");
          await snapshot(db);
        }
        return service.batchProjects(keys, action);
      }
      case "/api/project-action": {
        const { key, action, target, confirmation } = z
          .object({
            key: projectKey,
            action: z.enum(["delete", "archive", "move", "restore"]),
            target: workspace.optional(),
            confirmation: z.string().optional(),
          })
          .parse(input);
        if (action === "delete") {
          if (confirmation !== key) throw new Problem("Enter the project key to delete");
          await snapshot(db);
        }
        return service.projectAction(key, action, target);
      }
      case "/api/create": {
        const i = service.create(createIssue.parse(input));
        runJobs();
        return i;
      }
      case "/api/update": {
        const i = service.update(updateIssue.parse(input));
        runJobs();
        return i;
      }
      case "/api/comment":
        return service.comment(comment.parse(input));
      case "/api/import": {
        const paths = z.array(z.string().max(2048)).min(1).max(100).parse(input.paths);
        const available = await discovery(service, true);
        const projects = paths.map((path) => {
          const entry = available.repositories.find((r) => r.path === path);
          if (!entry) throw new Problem("A repository changed. Refresh the list and retry.", 409);
          return project.parse({ key: entry.prefix, name: entry.name, path, icon: "code" });
        });
        return service.importProjects(projects);
      }
      case "/api/projects": {
        const { edit, ...p } = project.extend({ edit: z.boolean() }).parse(input);
        if (p.path) p.path = await repoRoot(p.path);
        return service.saveProject(p, edit);
      }
      case "/api/link": {
        const { key, sha, remove } = z
          .object({ key: issueKey, sha: z.string().regex(/^[a-f\d]{40,64}$/), remove: z.boolean() })
          .parse(input);
        const issue = service.get(key);
        if (!remove) {
          const [repo] = await repositories(service, issue.project);
          const ref = repo?.refs.find((r) => r.type === "commit" && r.id === sha);
          if (!ref) throw new Problem("Choose a recent commit in this project");
          if (extractKeys(ref.title, new Set([key])).length)
            throw new Problem("This commit already mentions the issue");
        }
        service.link(key, sha, remove);
        return { ok: true };
      }
      case "/api/profile":
        service.rename(z.string().trim().min(1).max(60).parse(input.name));
        return { ok: true };
      case "/api/backup":
        return { path: await snapshot(db) };
      case "/api/clear-examples":
        return service.clearExamples();
    }
  }
  throw new Problem("Not found", 404);
}
const server = createServer(async (req, res) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  try {
    const { host, origin } = req.headers;
    if (
      !host ||
      !origins.has(host) ||
      (origin && origin !== `http://${host}`) ||
      req.headers["sec-fetch-site"] === "cross-site"
    )
      throw new Problem("Local requests only", 403);
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname.startsWith("/api/")) return send(res, await dispatch(req, url));
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    const type = mime[extname(file)];
    if (req.method !== "GET" || !type || !/^\/(assets\/)?[\w.-]+$/.test(file))
      throw new Problem("Not found", 404);
    const buffer = await readFile(join(import.meta.dirname, "web", file)).catch(() => {
      throw new Problem("Not found", 404);
    });
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": file.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(buffer);
  } catch (error) {
    if (error instanceof z.ZodError) return send(res, { error: error.issues[0]?.message }, 400);
    if (error instanceof Problem) return send(res, { error: error.message }, error.status);
    console.error(error);
    send(res, { error: "Local operation failed. Check the Kestrel server log." }, 500);
  }
});
server.listen(port, "127.0.0.1", () => console.log(`Kestrel listening at http://127.0.0.1:${port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => db.close()));
