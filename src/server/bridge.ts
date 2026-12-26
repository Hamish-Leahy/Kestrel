import { createConnection } from "node:net";

// Keep the socket path short even for long macOS account and folder names.
function unavailable() {
  console.error("Open Kestrel, unlock the database and enable MCP access.");
  process.exit(1);
}
try {
  process.chdir(process.argv[2]);
} catch {
  unavailable();
}
const socket = createConnection("kestrel.sock");
socket.on("error", unavailable);
socket.on("close", () => process.stdin.destroy());
process.stdout.on("error", () => socket.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
