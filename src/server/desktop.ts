import { existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultWorkspace, type SetupState, setupAction } from "../shared/model";
import { installClient } from "./clients";
import { mcpServer } from "./mcp-tools";
import { type Database, databaseFile, home } from "./storage";
import { Problem, Tracker } from "./tracker";
import { openVault } from "./vault";

export class Desktop {
  private db?: Database;
  private clients = new Map<Socket, string>();
  private socket = createServer((socket) => {
    if (!this.db || !new Tracker(this.db, defaultWorkspace).options().desktopMcp) {
      socket.destroy();
      return;
    }
    const mcp = mcpServer(this.db);
    this.clients.set(socket, "");
    mcp.server.oninitialized = () => {
      if (!socket.destroyed)
        this.clients.set(socket, mcp.server.getClientVersion()?.name.slice(0, 64) || "MCP client");
    };
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      this.clients.delete(socket);
      void mcp.close();
    });
    void mcp.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
  });

  async listen() {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    process.chdir(home);
    const path = "kestrel.sock";
    if (existsSync(path)) {
      if (!lstatSync(path).isSocket()) throw new Error("The MCP socket path is occupied.");
      // Only clear a stale socket left by an unclean shutdown.
      await new Promise<void>((resolve, reject) => {
        const check = createConnection(path);
        check.on("connect", () => {
          check.destroy();
          reject(new Error("Kestrel is already running."));
        });
        check.on("error", (e) => {
          if ((e as NodeJS.ErrnoException).code !== "ECONNREFUSED") return reject(e);
          resolve();
        });
      });
      unlinkSync(path);
    }
    await new Promise<void>((resolve, reject) => {
      this.socket.once("error", reject);
      this.socket.listen(path, () => resolve());
    });
  }
  close() {
    this.socket.close();
    this.disconnect();
    this.db?.close();
  }
  private disconnect() {
    for (const socket of this.clients.keys()) socket.destroy();
    this.clients.clear();
  }
  get config() {
    return { command: process.execPath, args: [join(import.meta.dirname, "bridge.mjs"), home] };
  }
  state(): SetupState {
    const service = this.db && new Tracker(this.db, defaultWorkspace);
    return {
      stage: service
        ? service.settings().name
          ? "ready"
          : "profile"
        : existsSync(databaseFile)
          ? "unlock"
          : "create",
      database: databaseFile,
      enabled: service?.options().desktopMcp ?? false,
      clients: [...new Set(this.clients.values())].filter(Boolean),
      config: service ? this.config : undefined,
    };
  }
  apply(input: unknown) {
    const change = setupAction.parse(input);
    if (change.action === "create" || change.action === "unlock") {
      if (this.db || this.state().stage !== change.action)
        throw new Problem("Database state changed. Reload Kestrel.", 409);
      this.db = openVault(
        databaseFile,
        change.password,
        change.action === "create",
        change.action === "create" && change.examples,
      );
    } else {
      if (!this.db) throw new Problem("Unlock Kestrel first.", 423);
      const service = new Tracker(this.db, defaultWorkspace);
      if (change.action === "finish") {
        service.finishSetup(change.name);
      } else if (change.action === "access") {
        service.setDesktopMcp(change.enabled);
        if (!change.enabled) this.disconnect();
      } else {
        if (!service.options().desktopMcp) throw new Problem("Enable MCP access first.", 403);
        installClient(homedir(), change.client, this.config);
      }
    }
    return this.state();
  }
  ready() {
    if (this.db && new Tracker(this.db, defaultWorkspace).settings().name) return this.db;
  }
}
