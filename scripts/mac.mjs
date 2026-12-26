import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (process.platform !== "darwin") throw new Error("The desktop installer requires macOS");
process.umask(0o077);
const action = process.argv[2];
const label = "local.kestrel.tracker";
const domain = `gui/${process.getuid()}`;
const home = join(homedir(), "Library", "Application Support", "Kestrel");
const runtime = join(home, "runtime");
const marker = join(home, ".installed-by-kestrel");
const app = join(homedir(), "Applications", "Kestrel.app");
const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const cmd = (program, ...args) => execFileSync(program, args, { stdio: "inherit" });
const read = (program, ...args) => spawnSync(program, args, { encoding: "utf8" }).stdout?.trim();
const stop = () => {
  if (spawnSync("launchctl", ["print", `${domain}/${label}`]).status === 0)
    cmd("launchctl", "bootout", `${domain}/${label}`);
};
if (
  existsSync(app) &&
  read("plutil", "-extract", "CFBundleIdentifier", "raw", join(app, "Contents", "Info.plist")) !== label
)
  throw new Error("A different Kestrel.app already exists");
if (existsSync(plist) && !readFileSync(plist, "utf8").includes(join(runtime, "server.mjs")))
  throw new Error("An unrelated launch agent already exists");
if ((existsSync(runtime) || action === "uninstall") && !existsSync(marker))
  throw new Error("No Kestrel installation marker found");
if (action === "uninstall") {
  stop();
  for (const path of [app, runtime, plist, marker]) rmSync(path, { force: true, recursive: true });
  console.log("Kestrel uninstalled. Database and backups retained in", home);
} else if (action === "install") {
  const bundle = "dist/Kestrel.app/Contents";
  const icons = "dist/Kestrel.iconset";
  for (const path of [
    icons,
    join(bundle, "Resources"),
    join(bundle, "MacOS"),
    home,
    dirname(app),
    dirname(plist),
  ])
    mkdirSync(path, { recursive: true });
  cmd(
    "swiftc",
    "-O",
    "-swift-version",
    "6",
    "-warnings-as-errors",
    "macos/main.swift",
    "-o",
    join(bundle, "MacOS", "Kestrel"),
  );
  cmd("swift", "macos/icon.swift", icons);
  cmd("iconutil", "-c", "icns", icons, "-o", join(bundle, "Resources", "Kestrel.icns"));
  cpSync("macos/Info.plist", join(bundle, "Info.plist"));
  cmd("codesign", "--force", "--sign", "-", "dist/Kestrel.app");
  const node =
    process.env.npm_node_execpath && existsSync(process.env.npm_node_execpath)
      ? process.env.npm_node_execpath
      : process.execPath;
  const stable = read("which", "node") || node;
  const installation = crypto.randomUUID();
  const agent = {
    Label: label,
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 5,
    ProgramArguments: [stable, join(runtime, "server.mjs")],
    WorkingDirectory: runtime,
    StandardOutPath: join(home, "server.log"),
    StandardErrorPath: join(home, "error.log"),
    EnvironmentVariables: {
      PATH: [dirname(stable), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      KESTREL_NODE: stable,
      KESTREL_INSTALLATION: installation,
      KESTREL_NAME: read("git", "config", "user.name") || process.env.USER,
      KESTREL_REPO: process.env.KESTREL_REPO ?? process.cwd(),
      KESTREL_EXAMPLES: process.env.KESTREL_EXAMPLES ?? "0",
    },
  };
  writeFileSync("dist/agent.json", JSON.stringify(agent));
  cmd("plutil", "-convert", "xml1", "-o", "dist/agent.plist", "dist/agent.json");
  if (!existsSync(marker)) {
    const occupied = await fetch("http://127.0.0.1:4317/api/health", {
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (occupied)
      throw new Error("Port 4317 is already in use. Stop the running server before installing.");
  }
  process.env.KESTREL_HOME = home;
  const { authorize, prepareUpdate, schemaVersion } = await import("../dist/update.mjs");
  const lock = join(home, ".installing");
  mkdirSync(lock);
  let completed = false;
  try {
    authorize(home, (message) => {
      const dialog = spawnSync(
        "/usr/bin/osascript",
        [
          "-e",
          `text returned of (display dialog "${message}" with title "Kestrel" default answer "" with hidden answer buttons {"Cancel", "Continue"} default button "Continue" cancel button "Cancel")`,
        ],
        { encoding: "utf8" },
      );
      if (dialog.status !== 0) throw new Error("Kestrel installation canceled");
      return dialog.stdout.replace(/\n$/, "");
    });
    const staged = join(lock, "runtime");
    mkdirSync(staged);
    for (const file of ["web", "server.mjs", "mcp.mjs", "backup.mjs"])
      cpSync(join("dist", file), join(staged, file), { recursive: true });
    cpSync("scripts/update.sh", join(staged, "update.sh"));
    cpSync("dist/Kestrel.app", join(lock, "app"), { recursive: true });
    cpSync("dist/agent.plist", join(lock, "agent"));
    writeFileSync(join(lock, "marker"), "Kestrel desktop installation\n");
    const running = spawnSync("launchctl", ["print", `${domain}/${label}`]).status === 0;
    const undo = [];
    let backup;
    stop();
    try {
      backup = await prepareUpdate();
      if (backup) console.log("Verified pre-update backup:", backup);
      for (const [name, target] of [
        ["runtime", runtime],
        ["app", app],
        ["agent", plist],
        ["marker", marker],
      ]) {
        const old = join(lock, `${name}.previous`);
        if (existsSync(target)) {
          renameSync(target, old);
          undo.push(() => renameSync(old, target));
        }
        renameSync(join(lock, name), target);
        undo.push(() => rmSync(target, { recursive: true, force: true }));
      }
      await start(installation);
      completed = true;
    } catch (error) {
      stop();
      if (backup && schemaVersion(backup) !== schemaVersion()) {
        const recovery = join(home, `previous-${installation}`);
        renameSync(lock, recovery);
        throw new Error(
          `Startup failed after migration. Service stopped. Previous files: ${recovery}. Database backup: ${backup}`,
          { cause: error },
        );
      }
      for (const restore of undo.reverse()) restore();
      if (running) await start();
      throw error;
    }
    console.log(`Installed ${app}\nhttp://127.0.0.1:4317/\nMCP: ${join(runtime, "mcp.mjs")}`);
  } finally {
    if (existsSync(lock) && (completed || !readdirSync(lock).some((name) => name.endsWith(".previous"))))
      rmSync(lock, { recursive: true, force: true });
  }
} else throw new Error("Use install or uninstall");

async function start(expected) {
  // bootout may return before launchd has finished removing the old job.
  for (let attempt = 0; attempt < 10; attempt++) {
    await delay(350);
    const job = spawnSync("launchctl", ["bootstrap", domain, plist], { encoding: "utf8" });
    if (job.status === 0) break;
    if (attempt === 9) throw new Error(job.stderr);
  }
  let ready = false;
  for (let attempt = 0; attempt < 32 && !ready; attempt++) {
    await delay(250);
    ready = await fetch("http://127.0.0.1:4317/api/health", { signal: AbortSignal.timeout(1000) })
      .then((r) => r.json())
      .then((data) => data.service === "kestrel" && (!expected || data.installation === expected))
      .catch(() => false);
  }
  if (!ready) throw new Error(`Kestrel did not start. See ${home}/error.log`);
}
