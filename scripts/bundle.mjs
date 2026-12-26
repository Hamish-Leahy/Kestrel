import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";

await build({
  entryPoints: [
    "src/server/bridge.ts",
    "src/server/server.ts",
    "src/server/mcp.ts",
    "src/server/backup.ts",
    "src/server/update.ts",
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  banner: {
    js: "import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);",
  },
  logLevel: "info",
});

const require = createRequire(import.meta.url);
const { getPrebuildPath } = require(
  join(require.resolve("better-sqlite3-multiple-ciphers"), "../binding.js"),
);
copyFileSync(getPrebuildPath(), "dist/sqlite.node");
