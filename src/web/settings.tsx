import { Bot, CircleUserRound, Database, GitBranch, ListTodo, Palette, RefreshCw } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import {
  assignees,
  type Options,
  priorities,
  type State,
  type SyncReport,
  statuses,
} from "../shared/model";
import { Dropdown } from "./dropdown";
import { LogoPicker } from "./logos";
import { api, errorText, Notice, timestamp } from "./ui";

const tabs = {
  Workspace: CircleUserRound,
  Appearance: Palette,
  Issues: ListTodo,
  "Git & sync": GitBranch,
  "AI agents": Bot,
  Data: Database,
};
type Tab = keyof typeof tabs;
export function SettingsBody({
  data,
  close,
  refresh,
  children,
}: {
  data: State;
  close: () => void;
  refresh: () => Promise<void>;
  children: React.ReactNode;
}) {
  const [tab, select] = useState<Tab>("Workspace");
  const [name, setName] = useState(data.name);
  const space = data.spaces.find((w) => w.id === data.workspace);
  const [workspace, setWorkspace] = useState(space?.name ?? "");
  const [logo, setLogo] = useState(space?.logo ?? null);
  const [values, setValues] = useState(data.options);
  const [folders, setFolders] = useState(data.options.roots.join("\n"));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<SyncReport>();
  const notice = useContext(Notice);
  useEffect(() => {
    if (tab === "Git & sync")
      api<SyncReport>(data.workspace, "sync")
        .then(setReport)
        .catch((e) => setError(errorText(e)));
  }, [data.workspace, tab]);
  const set = (v: Partial<Options>) => setValues((old) => ({ ...old, ...v }));
  async function save(scan = false) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const roots = folders
        .split("\n")
        .map((f) => f.trim())
        .filter(Boolean);
      await api(data.workspace, "settings", {
        name,
        info: { name: workspace, logo },
        options: { ...values, roots },
      });
      if (scan) setReport(await api(data.workspace, "sync", {}));
      await refresh();
      if (!scan) {
        close();
        notice("Settings saved");
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function toggle(field: keyof Options, label: string, hint?: string) {
    return (
      <label className="toggle">
        <span>
          {label}
          {hint && <small>{hint}</small>}
        </span>
        <input
          type="checkbox"
          checked={!!values[field]}
          onChange={(e) => set({ [field]: e.target.checked })}
        />
      </label>
    );
  }
  function pick(field: keyof Options, label: string, items: readonly string[]) {
    return (
      <label>
        {label}
        <Dropdown
          aria-label={label}
          value={String(values[field])}
          onChange={(e) => set({ [field]: e.target.value })}
        >
          {items.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </Dropdown>
      </label>
    );
  }
  function number(field: keyof Options, label: string, min: number, max: number) {
    return (
      <label>
        {label}
        <input
          type="number"
          value={Number(values[field]) || ""}
          min={min}
          max={max}
          onChange={(e) => set({ [field]: Number(e.target.value) })}
        />
      </label>
    );
  }
  return (
    <>
      <div className="settings-layout">
        <div className="settings-tabs">
          {(Object.keys(tabs) as Tab[]).map((t) => {
            const Icon = tabs[t];
            return (
              <button
                key={t}
                aria-pressed={tab === t}
                onClick={() => {
                  select(t);
                  setError("");
                }}
              >
                <Icon size={16} />
                {t}
              </button>
            );
          })}
        </div>
        <div className="settings-fields" key={tab}>
          {tab === "Workspace" && (
            <>
              <h3>Workspace profile</h3>
              <label>
                Workspace name
                <input maxLength={42} value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
              </label>
              <LogoPicker data={data} value={logo} change={setLogo} />
              <p>
                Upload a logo or choose an image tracked in a connected Git repository. Changes apply to
                this workspace.
              </p>
              <h3>Local profile</h3>
              <label>
                Display name
                <input maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <p>
                Profile, appearance, issue defaults, sync and agent preferences apply across workspaces.
              </p>
            </>
          )}
          {tab === "Appearance" && (
            <>
              <h3>Appearance</h3>
              <div className="pair">
                {pick("theme", "Theme", ["Light", "Dark", "System"])}
                {pick("accent", "Accent colour", ["Orange", "Indigo", "Ocean", "Forest", "Rose"])}
              </div>
              {number("sidebarLimit", "Visible sidebar projects (3–100)", 3, 100)}
              <h3>Issue views</h3>
              {toggle("compact", "Compact rows")}
              {toggle("hideDone", "Hide completed issues by default")}
              {toggle("showLabels", "Show labels")}
              {toggle("showProject", "Show project names")}
            </>
          )}
          {tab === "Issues" && (
            <>
              <h3>New issue defaults</h3>
              <div className="pair">
                {pick("defaultStatus", "Starting status", statuses)}
                {pick("defaultPriority", "Priority", priorities)}
              </div>
              {pick("defaultAssignee", "Assignee", assignees)}
              <label>
                Default labels
                <input
                  placeholder="Bug, Design"
                  value={values.defaultLabels}
                  onChange={(e) => set({ defaultLabels: e.target.value })}
                />
              </label>
              <label>
                Description template
                <textarea
                  rows={7}
                  placeholder="Goal, context and acceptance criteria…"
                  maxLength={6000}
                  value={values.template}
                  onChange={(e) => set({ template: e.target.value })}
                />
              </label>
              <p>
                Applies to new issues you create in the app. Imported issues retain their source text.
              </p>
            </>
          )}
          {tab === "Git & sync" && (
            <>
              <h3>Repository discovery</h3>
              <label>
                Folders to scan, one per line
                <textarea
                  rows={3}
                  value={folders}
                  onChange={(e) => setFolders(e.target.value)}
                  placeholder="~/Desktop/Code"
                />
              </label>
              {toggle(
                "autoConnect",
                "Connect new repositories automatically",
                "Connected repositories and issue text are visible to local MCP clients.",
              )}
              <label>
                New repository workspace
                <Dropdown
                  value={values.destination}
                  onChange={(e) => set({ destination: e.target.value })}
                >
                  {data.spaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </Dropdown>
              </label>
              <div className="pair">
                {number("interval", "Sync interval (minutes)", 1, 1440)}
                {number("gitLimit", "Recent commits (10–500)", 10, 500)}
              </div>
              <h3>GitHub import</h3>
              {toggle(
                "github",
                "Read GitHub issues",
                "Imports through GitHub CLI. Only Mark reviewed publishes a branch and pull request.",
              )}
              {toggle("includeClosed", "Include closed GitHub issues")}
              <button className="control" disabled={busy} onClick={() => save(true)}>
                <RefreshCw />
                {busy ? "Syncing…" : "Save and sync now"}
              </button>
              {report && (
                <p>
                  {report.running
                    ? "Syncing…"
                    : report.checked
                      ? `Last sync ${timestamp(report.checked)} · ${report.remotes} remotes · ${report.connected} new projects · ${report.imported} imported · ${report.updated} updated`
                      : "Ready to sync"}
                </p>
              )}
              {report?.errors.map((e) => (
                <span role="alert" key={e}>
                  {e}
                </span>
              ))}
            </>
          )}
          {tab === "AI agents" && (
            <>
              <h3>T3 Code</h3>
              {toggle(
                "t3Enabled",
                "Enable Resolve with AI",
                "Starts a GPT-5.6 Luna session through Codex HLD when you confirm an issue. Each session uses a separate worktree.",
              )}
              {toggle(
                "autoStart",
                "Start T3 on AI assignment",
                "Assigning an open issue to AI in Kestrel sends it to GPT-5.6 Luna. Blocked issues wait until their blockers are resolved.",
              )}
              <label>
                Additional human reviewers
                <input
                  maxLength={1200}
                  placeholder="Names separated by commas"
                  value={values.reviewers}
                  onChange={(e) => set({ reviewers: e.target.value })}
                />
              </label>
              <p>{name} is the default reviewer. Notifications appear on this Mac in Kestrel.</p>
              <p>
                Mark reviewed pushes the reviewed T3 changes to GitHub and opens a PR into main. Kestrel
                waits for checks and approvals, merges the approved commit, then moves the issue to Done.
              </p>
              {pick("effort", "Reasoning effort", ["low", "medium", "high", "xhigh", "max"])}
              <h3>Local MCP access</h3>
              {toggle(
                "aiWrites",
                "Allow agents to update issues",
                "Turn off for read-only access across workspaces.",
              )}
              {toggle(
                "aiClaims",
                "Allow agents to claim Todo issues",
                "Requires write access. Only issues explicitly assigned to AI can be claimed.",
              )}
              <p>MCP agents can claim unblocked work that is not already queued for a T3 session.</p>
            </>
          )}
          {tab === "Data" && children}
        </div>
      </div>
      <div className="settings-footer">
        {error && <span role="alert">{error}</span>}
        <button className="control push" onClick={close}>
          Cancel
        </button>
        <button className="primary" disabled={busy} onClick={() => save()}>
          Save changes
        </button>
      </div>
    </>
  );
}
