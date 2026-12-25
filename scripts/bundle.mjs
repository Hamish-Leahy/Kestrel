import { build } from "esbuild";

await build({
  entryPoints: ["src/server/server.ts", "src/server/mcp.ts", "src/server/backup.ts"],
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
