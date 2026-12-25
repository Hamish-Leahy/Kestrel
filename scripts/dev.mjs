import { spawn } from "node:child_process";
import { createServer } from "vite";

const child = spawn(process.execPath, ["--watch", "--import", "tsx", "src/server/server.ts"], {
  stdio: "inherit",
  env: {
    ...process.env,
    KESTREL_PORT: "4318",
    KESTREL_DEV: "1",
    KESTREL_HOME: process.env.KESTREL_HOME || ".local/dev",
  },
});
const web = await createServer();
child.on("exit", async (code) => {
  await web.close();
  process.exit(code ?? 0);
});
process.on("exit", () => child.kill());
await web.listen();
web.printUrls();
