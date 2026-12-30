import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { z } from "zod";
import { nextCronRun } from "../shared/cron-schedule";
import {
  approval,
  comment,
  createIssue,
  cronJobInput,
  cronJobUpdate,
  deconflict,
  defaultWorkspace,
  diffRequest,
  displayName,
  factoryConfigInput,
  factoryEnqueueInput,
  factoryModeInput,
  factoryRunActionInput,
  issueBatch,
  issueKey,
  itemType,
  preferences,
  project,
  projectKey,
  spaceInfo,
  updateIssue,
  type Workspace,
  workspace,
} from "../shared/model";
import { BackupScheduler } from "./backup-schedule";
import { CronScheduler } from "./cron";
import { Desktop } from "./desktop";
import { discovery } from "./discovery";
import { documentDraft } from "./documentation";
import { FactoryEngine, readWorkspaceUsageLimits } from "./factory";
import { FactoryEventHub } from "./factory-sse";
import { extractKeys, linkedDiff, repoLogos, repoRoot, repositories } from "./git";
import { Reviews } from "./reviews";
import { stopIssues } from "./stop";
import { type Database, desktop, home, openDatabase, snapshot } from "./storage";
import { Synchronizer } from "./sync";
import {
  checkSession,
  checkSessions,
  initSessions,
  launch,
  session,
  startAssigned,
  t3Endpoint,
} from "./t3";
import { T3Access } from "./t3-access";
import { Problem, Tracker } from "./tracker";
import { removeWorktree, worktrees } from "./worktrees";

process.umask(0o077);
const app = desktop ? new Desktop() : undefined;
const token = app ? randomBytes(32).toString("base64url") : undefined;
if (app) await app.listen();
let services = app ? undefined : start(openDatabase());

function start(db: Database) {
  initSessions(db);
  const syncer = new Synchronizer(db);
  const reviews = new Reviews(db);
  const factoryHub = new FactoryEventHub();
  const notifyFactory = (target: Workspace | "all") => {
    factoryHub.notify(target, (ws) => factory.snapshot(new Tracker(db, ws)));
  };
  const crons = new CronScheduler(db, {
    pollReviews: () => reviews.poll(),
  });
  const factory = new FactoryEngine(db, {
    stopSessions: (tracker, targets) =>
      stopIssues(tracker, targets, async () => t3Access.connect(await t3Endpoint())),
    readUsageLimits: (ws) => readWorkspaceUsageLimits(db, ws),
    runDueCrons: async () => {
      const report = await crons.tick();
      if (report.executed > 0 || report.failed > 0) notifyFactory("all");
    },
    onChange: (target) => notifyFactory(target),
  });
  const pollReviews = () =>
    void reviews
      .poll()
      .then(() => notifyFactory("all"))
      .catch((error) => console.error("PR sync failed", error.message));
  const runJobs = () => {
    void startAssigned(db)
      .then(() => notifyFactory("all"))
      .catch((error) => console.error("Assignment dispatch failed", error.message));
  };
  const pollSessions = () =>
    void checkSessions(db)
      .then(() => notifyFactory("all"))
      .catch(() => {});
  const runFactoryTick = () => {
    void factory.tick().catch((error) => console.error("Factory tick failed", error.message));
  };
  const backups = new BackupScheduler(db, () => new Tracker(db, defaultWorkspace).options().backups);
  const runBackups = () =>
    void backups.tick().catch((error) => console.error("Scheduled backup failed", error.message));

  let factoryDelay: ReturnType<typeof setTimeout> | undefined;
  let factoryInterval: ReturnType<typeof setInterval> | undefined;

  if (process.env.KESTREL_DEV !== "1") {
    db.exec(
      "UPDATE ai_jobs SET status='Queued' WHERE status='Starting' AND NOT EXISTS(SELECT 1 FROM resolution_sessions s WHERE s.key=ai_jobs.key)",
    );
    setTimeout(runJobs, 900).unref();
    setInterval(runJobs, 10000).unref();
    setInterval(pollSessions, 30000).unref();
    setTimeout(pollSessions, 1500).unref();
    setTimeout(pollReviews, 2500).unref();
    setInterval(pollReviews, 30000).unref();
    factoryDelay = setTimeout(runFactoryTick, 1500);
    factoryDelay.unref();
    factoryInterval = setInterval(runFactoryTick, 5000);
    factoryInterval.unref();
    const scheduled = () => {
      const o = new Tracker(db, defaultWorkspace).options();
      if (
        (o.autoConnect || o.github) &&
        (!syncer.report.checked || Date.now() - Date.parse(syncer.report.checked) >= o.interval * 60000)
      )
        void syncer.sync();
    };
    setTimeout(scheduled, 1200).unref();
    setInterval(scheduled, 30000).unref();
    setTimeout(runBackups, 3000).unref();
    setInterval(runBackups, 60000).unref();
  }
  const stopFactoryTimers = () => {
    if (factoryDelay) clearTimeout(factoryDelay);
    if (factoryInterval) clearInterval(factoryInterval);
  };
  return {
    db,
    backups,
    runJobs,
    syncer,
    reviews,
    pollReviews,
    factory,
    crons,
    factoryHub,
    notifyFactory,
    runFactoryTick,
    stopFactoryTimers,
  };
}
function requireWorkspace(service: Tracker) {
  if (!service.spaces().some((s) => s.id === service.space))
    throw new Problem("Workspace not found", 404);
}
const cronMutationInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), job: cronJobInput }),
  z.strictObject({ action: z.literal("update"), job: cronJobUpdate }),
  z.strictObject({ action: z.literal("delete"), id: z.number().int().positive() }),
]);
function computeNextCronRun(schedule: string) {
  try {
    return nextCronRun(schedule).toISOString();
  } catch (error) {
    throw new Problem(error instanceof Error ? error.message : "Invalid cron schedule", 400);
  }
}
let t3Access: T3Access;
const origins = new Set<string>();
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
  if (path === "/api/health" && req.method === "GET")
    return { service: "kestrel", version: 1, installation: process.env.KESTREL_INSTALLATION };
  if (app && req.headers["x-kestrel-session"] !== token)
    throw new Problem("Open this workspace from Kestrel.", 403);
  if (app && path === "/api/setup") {
    if (req.method === "GET") return app.state();
    if (req.method === "POST") {
      const state = app.apply(await body(req));
      const ready = app.ready();
      if (!services && ready) services = start(ready);
      return state;
    }
  }
  if (!services) throw new Problem("Unlock Kestrel and finish setup first.", 423);
  const {
    db,
    backups,
    syncer,
    reviews,
    pollReviews,
    runJobs,
    factory,
    crons,
    notifyFactory,
    runFactoryTick,
  } = services;
  const service = new Tracker(db, workspace.parse(url.searchParams.get("workspace")));
  if (req.method === "GET") {
    switch (path) {
      case "/api/factory/state": {
        requireWorkspace(service);
        const projectParam = url.searchParams.get("project");
        const base = factory.snapshot(service);
        if (!projectParam) return base;
        return service.factorySnapshot(
          { providers: base.telemetry.providers },
          projectKey.parse(projectParam),
        );
      }
      case "/api/session": {
        const issue = service.get(issueKey.parse(url.searchParams.get("key")));
        return session(service, issue.resolvingKey || issue.key) ?? null;
      }
      case "/api/sync":
        return syncer.report;
      case "/api/backup":
        return backups.status();
      case "/api/state":
        return service.state();
      case "/api/usage":
        return service.usage({
          project: url.searchParams.get("project") ?? undefined,
          days: url.searchParams.has("days") ? Number(url.searchParams.get("days")) : undefined,
        });
      case "/api/plan":
        return service.plan(Number(url.searchParams.get("id")));
      case "/api/revision":
        return service.settings();
      case "/api/issue":
        return service.detail(issueKey.parse(url.searchParams.get("key")));
      case "/api/discovery":
        return discovery(service, url.searchParams.has("refresh"));
      case "/api/worktrees":
        return worktrees(service, projectKey.parse(url.searchParams.get("project")));
      case "/api/git":
        return repositories(service, undefined, { refresh: url.searchParams.has("refresh") });
      case "/api/config":
        return {
          mcpServers: {
            kestrel: app?.config ?? {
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
      case "/api/factory/config": {
        const config = service.saveFactory(factoryConfigInput.parse(input));
        notifyFactory(service.space);
        if (config.mode === "running") runFactoryTick();
        return config;
      }
      case "/api/factory/mode": {
        const { project: targetProject, mode } = factoryModeInput.parse(input);
        const config = service.setFactoryMode(targetProject ?? null, mode);
        notifyFactory(service.space);
        if (config.mode === "running") runFactoryTick();
        return config;
      }
      case "/api/factory/enqueue": {
        const runs = service.enqueueFactoryRuns(factoryEnqueueInput.parse(input));
        notifyFactory(service.space);
        runFactoryTick();
        return { runs };
      }
      case "/api/factory/run-action": {
        const snap = await factory.performAction(service, factoryRunActionInput.parse(input));
        notifyFactory(service.space);
        return snap;
      }
      case "/api/factory/stop-all": {
        const { project: targetProject } = z
          .strictObject({ project: projectKey.nullable().optional() })
          .parse(input);
        const result = await factory.stopAll(service, targetProject ?? null);
        notifyFactory(service.space);
        return result;
      }
      case "/api/factory/crons": {
        const parsed = cronMutationInput.parse(input);
        if (parsed.action === "create") {
          const cron = service.createCronJob(parsed.job, computeNextCronRun(parsed.job.schedule));
          notifyFactory(service.space);
          return { cron };
        }
        if (parsed.action === "update") {
          const nextRunAt =
            parsed.job.schedule !== undefined ? computeNextCronRun(parsed.job.schedule) : undefined;
          const cron = service.updateCronJob(parsed.job, nextRunAt);
          notifyFactory(service.space);
          return { cron };
        }
        const result = service.deleteCronJob(parsed.id);
        notifyFactory(service.space);
        return result;
      }
      case "/api/factory/cron-run": {
        const { id } = z.strictObject({ id: z.number().int().positive() }).parse(input);
        const run = await crons.runNow(service, id);
        notifyFactory(service.space);
        return { run };
      }
      case "/api/review": {
        const reviewed = await reviews.approve(service, approval.parse(input));
        notifyFactory(service.space);
        return reviewed;
      }
      case "/api/deconflict": {
        const deconflicted = await reviews.deconflict(service, deconflict.parse(input));
        notifyFactory(service.space);
        return deconflicted;
      }
      case "/api/pause-merge": {
        const paused = reviews.pause(service, issueKey.parse(input.key));
        notifyFactory(service.space);
        return paused;
      }
      case "/api/resolve": {
        const { key, version } = z
          .object({ key: issueKey, version: z.number().int().positive() })
          .parse(input);
        const resolved = await launch(service, key, version);
        notifyFactory(service.space);
        return resolved;
      }
      case "/api/session":
        return checkSession(service, issueKey.parse(input.key));
      case "/api/sessions":
        pollReviews();
        await checkSessions(db, service.space);
        return { ok: true };
      case "/api/read-alert":
        return service.readAlert(input);
      case "/api/create-plan": {
        const { generated, ...draft } = input;
        return service.createPlan(draft, generated === true);
      }
      case "/api/document-draft":
        return documentDraft(service, z.strictObject({ project: projectKey }).parse(input).project);
      case "/api/item-type":
        return service.rememberItemType(z.strictObject({ type: itemType }).parse(input).type);
      case "/api/update-plan": {
        const { generated, ...edit } = input;
        return service.updatePlan(edit, generated === true);
      }
      case "/api/review-plan":
        return service.reviewPlan(input);
      case "/api/promote-plan":
        return service.promotePlan(input);
      case "/api/search":
        return service.searchAll(input);
      case "/api/search-plans":
        return service.searchPlans(input);
      case "/api/settings": {
        const { name, info, options } = z
          .object({ name: displayName, info: spaceInfo, options: preferences })
          .parse(input);
        return service.configure(name, info, options);
      }
      case "/api/logos": {
        const p = service.project(projectKey.parse(input.key));
        if (!p.path) throw new Problem("Connect a Git repo first");
        return repoLogos(p.path).catch((error: unknown) => {
          const fault =
            error && typeof error === "object"
              ? (error as { code?: string; killed?: boolean })
              : undefined;
          if (fault?.killed || fault?.code === "ETIMEDOUT")
            throw new Problem(
              "Git timed out while listing repository images. Check the repository size.",
            );
          if (fault?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
            throw new Problem("The repository file list is too large to scan for images.");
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
        const batchResult = service.batchProjects(keys, action);
        notifyFactory(service.space);
        return batchResult;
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
        const actionResult = service.projectAction(key, action, target);
        notifyFactory("all");
        return actionResult;
      }
      case "/api/create": {
        const i = service.create(createIssue.parse(input));
        runJobs();
        notifyFactory(service.space);
        return i;
      }
      case "/api/update": {
        const i = service.update(updateIssue.parse(input));
        runJobs();
        notifyFactory(service.space);
        return i;
      }
      case "/api/archive-done": {
        const archived = service.archiveDone(input);
        notifyFactory(service.space);
        return archived;
      }
      case "/api/issue-batch": {
        const batch = issueBatch.parse(input);
        if (batch.action === "stop") {
          const stopped = await stopIssues(service, batch.issues, async () =>
            t3Access.connect(await t3Endpoint()),
          );
          notifyFactory(service.space);
          return stopped;
        }
        if (batch.action === "delete") await snapshot(db);
        const result = service.batchIssues(batch);
        notifyFactory(service.space);
        return result;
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
        const imported = service.importProjects(projects);
        notifyFactory(service.space);
        return imported;
      }
      case "/api/projects": {
        const { edit, ...p } = project.extend({ edit: z.boolean() }).parse(input);
        if (p.path) p.path = await repoRoot(p.path);
        const saved = service.saveProject(p, edit);
        notifyFactory(service.space);
        return saved;
      }
      case "/api/link": {
        const { key, sha, remove } = z
          .object({ key: issueKey, sha: z.string().regex(/^[a-f\d]{40,64}$/), remove: z.boolean() })
          .parse(input);
        const issue = service.get(key);
        if (!remove) {
          const [repo] = await repositories(service, issue.project, { status: false });
          const ref = repo?.refs.find((r) => r.type === "commit" && r.id === sha);
          if (!ref) throw new Problem("Choose a recent commit in this project");
          if (extractKeys(ref.title, new Set([key])).length)
            throw new Problem("This commit already mentions the issue");
        }
        service.link(key, sha, remove);
        return { ok: true };
      }
      case "/api/profile":
        service.rename(displayName.parse(input.name));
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
    if (url.pathname === "/api/t3-callback" && req.method === "GET") {
      await t3Access.finish(url.searchParams);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("T3 Code connected. Return to Kestrel and click Force stop again.");
    }
    if (url.pathname === "/api/factory/stream" && req.method === "GET") {
      if (app && req.headers["x-kestrel-session"] !== token)
        throw new Problem("Open this workspace from Kestrel.", 403);
      if (!services) throw new Problem("Unlock Kestrel and finish setup first.", 423);
      const space = workspace.parse(url.searchParams.get("workspace"));
      const service = new Tracker(services.db, space);
      if (!service.spaces().some((s) => s.id === space)) throw new Problem("Workspace not found", 404);
      services.factoryHub.subscribe(space, res, services.factory.snapshot(service));
      return;
    }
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
server.listen(app ? 0 : Number(process.env.KESTREL_PORT || 4317), "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local port");
  const { port } = address;
  t3Access = new T3Access(port);
  for (const host of ["127.0.0.1", "localhost"]) origins.add(`${host}:${port}`);
  const url = `http://127.0.0.1:${port}/`;
  // The app owns stdin and receives a single launch URL over a private pipe.
  if (app) process.stdout.write(`${url}#desktop=${token}\n`);
  else console.log(`Kestrel listening at ${url}`);
});

function stop() {
  services?.stopFactoryTimers();
  services?.factory.shutdown();
  services?.factoryHub.close();
  if (app) {
    // No client can keep the unlocked database alive after the native window closes.
    server.close();
    server.closeAllConnections();
    app.close();
    process.exit(0);
  }
  server.close(() => services?.db.close());
}
if (app) process.stdin.resume().once("end", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
