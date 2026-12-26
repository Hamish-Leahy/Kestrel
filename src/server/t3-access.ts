import { randomUUID } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Problem } from "./tracker";

// The T3 CLI can inspect a thread, but interrupts require its local MCP server.
// Keep the grant in this process, scoped to the CLI's loopback endpoint.
export class T3Access {
  private endpoint?: string;
  private registration?: OAuthClientInformationMixed;
  private tokens?: OAuthTokens;
  private pending?: { state: string; expires: number; transport: StreamableHTTPClientTransport };

  constructor(private port: number) {}

  async connect(url: URL) {
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp")
      throw new Problem("Expected the local T3 Code MCP endpoint.");
    if (url.href !== this.endpoint) {
      this.endpoint = url.href;
      this.registration = this.tokens = this.pending = undefined;
    }
    const redirectUrl = `http://127.0.0.1:${this.port}/api/t3-callback`;
    const state = randomUUID();
    let verifier = "";
    let authorize = "";
    const provider: OAuthClientProvider = {
      redirectUrl,
      clientMetadata: {
        client_name: "Kestrel",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "orchestration:read orchestration:operate",
      },
      state: () => state,
      clientInformation: () => this.registration,
      saveClientInformation: (info) => {
        this.registration = info;
      },
      tokens: () => this.tokens,
      saveTokens: (tokens) => {
        this.tokens = tokens;
      },
      codeVerifier: () => verifier,
      saveCodeVerifier: (value) => {
        verifier = value;
      },
      redirectToAuthorization: (target) => {
        if (target.origin !== url.origin) throw new Problem("Unexpected T3 authorization server.");
        authorize = target.href;
      },
    };
    const transport = new StreamableHTTPClientTransport(url, {
      authProvider: provider,
      fetch: (input, init) => {
        if (new URL(input instanceof Request ? input.url : input).origin !== url.origin)
          throw new Problem("Unexpected T3 authorization server.");
        return fetch(input, { ...init, redirect: "error" });
      },
    });
    const client = new Client({ name: "kestrel", version: "1.0.0" });
    try {
      await client.connect(transport, { timeout: 15000 });
      return client;
    } catch {
      await client.close();
      if (!authorize) throw new Problem("Could not connect to T3 Code. Open T3 and try again.");
      this.pending = { state, transport, expires: Date.now() + 300000 };
      return { authorize };
    }
  }

  async finish(params: URLSearchParams) {
    const pending = this.pending;
    const code = params.get("code");
    if (
      !pending ||
      pending.state !== params.get("state") ||
      pending.expires < Date.now() ||
      (params.has("iss") && params.get("iss") !== new URL(this.endpoint ?? "").origin) ||
      !code
    )
      throw new Problem("This T3 authorization is invalid or expired. Try again from Kestrel.");
    this.pending = undefined;
    try {
      await pending.transport.finishAuth(code);
    } catch {
      throw new Problem("T3 authorization failed. Try again from Kestrel.");
    }
  }
}
