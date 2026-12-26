import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const home = mkdtempSync(join(tmpdir(), "kestrel-ui-"));
const baseURL = "http://127.0.0.1:4393";
export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  timeout: 18000,
  use: { baseURL, channel: process.env.CI ? "chromium" : "chrome", trace: "retain-on-failure" },
  webServer: {
    command: "node --import tsx tests/e2e/seed.ts && node dist/server.mjs",
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    env: {
      KESTREL_HOME: home,
      T3CODE_HOME: join(home, "t3"),
      CODEX_HOME: join(home, "codex"),
      KESTREL_CODE_ROOT: home,
      KESTREL_NAME: "Local Tester",
      KESTREL_PORT: "4393",
      KESTREL_AUTO: "0",
      KESTREL_GITHUB: "0",
      KESTREL_EXAMPLES: "0",
      KESTREL_REPO: "",
    },
  },
});
