import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mcpServer } from "./mcp-tools";
import { openDatabase } from "./storage";

process.umask(0o077);
await mcpServer(openDatabase()).connect(new StdioServerTransport());
