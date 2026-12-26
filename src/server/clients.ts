import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { McpConfig } from "../shared/model";
import { Problem } from "./tracker";

const object = z.record(z.string(), z.unknown());
function read(path: string) {
  if (!existsSync(path)) return {};
  try {
    if (!lstatSync(path).isFile()) throw new Error();
    return object.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Problem("Couldn’t read the existing configuration. Check its JSON or use manual setup.");
  }
}

function save(path: string, value: object, previous?: object) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    if (!previous) {
      linkSync(temp, path);
      return;
    }
    if (!isDeepStrictEqual(read(path), previous))
      throw new Problem("The configuration changed. Reopen setup and try again.", 409);
    if (isDeepStrictEqual(previous, value)) return;
    writeFileSync(`${path}.kestrel-${randomUUID()}.bak`, readFileSync(path), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
function conflict() {
  throw new Problem(
    "There’s already a different Kestrel entry. Review it in your client before replacing it.",
    409,
  );
}

// Paths are fixed by the provider. No client-supplied paths or commands.
export function installClient(root: string, client: "claude" | "gemini" | "chatgpt", config: McpConfig) {
  if (client !== "chatgpt") {
    const path = join(
      root,
      client === "claude"
        ? "Library/Application Support/Claude/claude_desktop_config.json"
        : ".gemini/settings.json",
    );
    const previous = existsSync(path) ? read(path) : undefined;
    const existing = previous ?? {};
    const servers = object.parse(existing.mcpServers === undefined ? {} : existing.mcpServers);
    if (Object.hasOwn(servers, "kestrel") && !isDeepStrictEqual(servers.kestrel, config)) conflict();
    save(path, { ...existing, mcpServers: { ...servers, kestrel: config } }, previous);
    return;
  }

  const market = join(root, ".agents/plugins/marketplace.json");
  const plugin = join(root, ".codex/plugins/kestrel");
  const manifest = join(plugin, ".codex-plugin/plugin.json");
  const mcp = join(plugin, ".mcp.json");
  const metadata = {
    name: "kestrel",
    version: "1.0.0",
    mcpServers: "./.mcp.json",
    interface: { displayName: "Kestrel", shortDescription: "Connect your local plans and issues." },
    description: "Work with your local Kestrel plans and issues.",
  };
  const tools = { mcpServers: { kestrel: config } };
  const entry = {
    name: "kestrel",
    source: { source: "local", path: "./.codex/plugins/kestrel" },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    category: "Productivity",
  };
  const previous = existsSync(market) ? read(market) : undefined;
  const catalog = previous ?? { name: "personal", plugins: [] };
  const plugins = z.array(object).parse(catalog.plugins);
  const current = plugins.find((p) => p.name === "kestrel");
  if (current && !isDeepStrictEqual(current, entry)) conflict();
  if (
    existsSync(plugin) &&
    (!isDeepStrictEqual(read(manifest), metadata) || !isDeepStrictEqual(read(mcp), tools))
  )
    conflict();
  if (!existsSync(plugin)) {
    mkdirSync(dirname(plugin), { recursive: true, mode: 0o700 });
    const stage = mkdtempSync(`${plugin}-`);
    try {
      save(join(stage, ".codex-plugin/plugin.json"), metadata);
      save(join(stage, ".mcp.json"), tools);
      renameSync(stage, plugin);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  if (!current) save(market, { ...catalog, plugins: [...plugins, entry] }, previous);
}
