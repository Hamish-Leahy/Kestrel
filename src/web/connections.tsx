import { Asterisk, Check, Command, Flower, Plug, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import type { SetupAction, SetupState } from "../shared/model";
import { defaultWorkspace } from "../shared/model";
import { api, CopyButton, errorText } from "./ui";

const clients = {
  claude: {
    name: "Claude Desktop",
    icon: Asterisk,
    detail: "Add Kestrel to Claude’s claude_desktop_config.json. Restart Claude and open a new chat.",
    button: "Add to Claude",
  },
  chatgpt: {
    name: "ChatGPT",
    icon: Flower,
    detail:
      "Register Kestrel in your personal plugin directory. Restart ChatGPT desktop, install Kestrel under Plugins and start a local chat.",
    button: "Register plugin",
  },
  t3: {
    name: "T3 Code",
    icon: Command,
    detail:
      "Paste this request into T3 Code to add a local stdio server. Review the paths before approving, then start a new thread.",
    button: "Copy T3 request",
  },
  gemini: {
    name: "Gemini CLI",
    icon: Sparkles,
    detail:
      "Add Kestrel to ~/.gemini/settings.json. Restart Gemini CLI and run /mcp to check the connection.",
    button: "Add to Gemini",
  },
};
type Client = keyof typeof clients;

export function Connections({
  initial,
  changed,
  pending,
}: {
  initial?: SetupState;
  changed?: (state: SetupState) => void;
  pending?: (busy: boolean) => void;
}) {
  const [state, setState] = useState(initial);
  const [selected, select] = useState<Client>("claude");
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState<Client[]>([]);
  const [error, setError] = useState("");
  const enabled = state?.enabled;
  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const value = await api<SetupState>(defaultWorkspace, "setup");
        if (active) setState(value);
      } catch (e) {
        if (active) setError(errorText(e));
      }
    }
    if (enabled === undefined) void refresh();
    const timer = enabled ? setInterval(refresh, 2000) : undefined;
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled]);
  async function apply(change: SetupAction) {
    setError("");
    setBusy(true);
    pending?.(true);
    try {
      const value = await api<SetupState>(defaultWorkspace, "setup", change);
      setState(value);
      changed?.(value);
      if (change.action === "install") setInstalled((old) => [...old, change.client]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      pending?.(false);
    }
  }
  if (!state?.config) return error ? <p role="alert">{error}</p> : <p>Loading connections…</p>;
  const config = JSON.stringify({ mcpServers: { kestrel: state.config } }, null, 2);
  const prompt = `Use t3_mcp_server_update to add the local MCP server named kestrel for this project. If an entry already exists, check with me before replacing it. Use this server configuration exactly: ${JSON.stringify(state.config)}`;
  const item = clients[selected];
  return (
    <div className="connections">
      <label className="setup-check">
        <input
          type="checkbox"
          checked={state.enabled}
          disabled={busy}
          onChange={(e) => apply({ action: "access", enabled: e.target.checked })}
        />
        <span>
          Allow local MCP access
          <small>
            {initial
              ? "Clients can read all workspaces while Kestrel is unlocked."
              : "Clients can access all workspaces while unlocked. Manage writes in Settings → AI agents."}
          </small>
        </span>
      </label>
      <div className="client-grid">
        {(Object.keys(clients) as Client[]).map((key) => {
          const { name, icon: Icon } = clients[key];
          return (
            <button
              key={key}
              type="button"
              aria-pressed={key === selected}
              disabled={busy}
              onClick={() => {
                select(key);
                setError("");
              }}
            >
              <Icon size={18} />
              {name}
              {installed.includes(key) && <Check size={14} className="push" />}
            </button>
          );
        })}
      </div>
      <p>
        {state.enabled
          ? item.detail +
            (selected === "t3"
              ? ""
              : " If macOS asks, click Allow to let Kestrel update this client’s configuration.")
          : "Enable access to configure a client. You can disconnect all clients here at any time."}
      </p>
      {state.enabled && (
        <>
          <div className="connect-actions">
            {selected === "t3" ? (
              <CopyButton text={prompt} showLabel label={item.button} />
            ) : (
              <button
                type="button"
                className="control"
                disabled={busy || installed.includes(selected)}
                onClick={() => apply({ action: "install", client: selected })}
              >
                {installed.includes(selected) ? (
                  <>
                    <Check />
                    Configuration saved
                  </>
                ) : (
                  item.button
                )}
              </button>
            )}
            <CopyButton text={config} showLabel label="Copy JSON" />
          </div>
          <details>
            <summary>Manual configuration</summary>
            {selected === "t3" && <pre>{prompt}</pre>}
            <pre>{config}</pre>
          </details>
          <p role="status" className="client-status">
            <Plug size={14} />
            {state.clients.length
              ? `Connected · ${state.clients.join(", ")}`
              : "Waiting for a client to connect"}
          </p>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
