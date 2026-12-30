import { Bot, Building2, Database, GitBranch, ListTodo, Palette, RefreshCw } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import {
  assignees,
  type BackupSchedule,
  type BackupStatus,
  type Options,
  priorities,
  providers,
  type State,
  type SyncReport,
  statuses,
} from "../shared/model";
import { ChooseFolder } from "./discovery";
import { Dropdown } from "./dropdown";
import { LogoPicker } from "./logos";
import { api, CopyButton, errorText, initials, Modal, Notice, timestamp } from "./ui";

type SettingsProps = {
  data: State;
  close: () => void;
  refresh: () => Promise<void>;
};

export function Profile({ data, close, refresh }: SettingsProps) {
  const [name, setName] = useState(data.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notice = useContext(Notice);
  const trimmed = name.trim();
  const canSave = !busy && trimmed !== "" && trimmed !== data.name;

  async function save() {
    if (!canSave) return;
    setBusy(true);
    setError("");
    try {
      await api(data.workspace, "profile", { name: trimmed });
      await refresh();
      close();
      notice("Profile saved");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={
        <>
          <span className="avatar me" aria-hidden="true">
            {initials(trimmed || data.name)}
          </span>
          My profile
        </>
      }
      close={close}
      footer={
        <>
          <button className="control push" onClick={close}>
            Cancel
          </button>
          <button className="primary" type="submit" form="profile-form" disabled={!canSave}>
            Save changes
          </button>
        </>
      }
    >
      <form
        id="profile-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          Display name
          <input data-focus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="helper">Your name and initials appear across all workspaces on this Mac.</p>
        {error && <p role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

const tabs = {
  Workspace: Building2,
  Appearance: Palette,
  Issues: ListTodo,
  "Git & sync": GitBranch,
  "AI agents": Bot,
  Data: Database,
};
export type SettingsTab = keyof typeof tabs;
const units = ["B", "KB", "MB", "GB", "TB"];
function size(bytes: number) {
  const power = Math.min(units.length - 1, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toFixed(power ? 1 : 0)} ${units[power]}`;
}
function ScheduledBackups({
  value,
  saved,
  status,
  change,
}: {
  value: BackupSchedule;
  saved: BackupSchedule;
  status?: BackupStatus;
  change: (value: BackupSchedule) => void;
}) {
  const { retention } = value;
  const keep = retention.kind === "count" ? retention.count : retention.days;
  const last = status?.last;
  return (
    <>
      <h3>Scheduled backups</h3>
      <label className="toggle">
        <span>
          Back up automatically
          <small>Saves a snapshot to the backups folder while Kestrel is running.</small>
        </span>
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(e) => change({ ...value, enabled: e.target.checked })}
        />
      </label>
      <div className="pair">
        <label>
          Interval (hours)
          <input
            type="number"
            min={1}
            max={720}
            value={value.intervalHours || ""}
            onChange={(e) => change({ ...value, intervalHours: Number(e.target.value) })}
          />
        </label>
        <label>
          Retention
          <Dropdown
            aria-label="Retention"
            value={retention.kind}
            onChange={(e) =>
              change({
                ...value,
                retention:
                  e.target.value === "days" ? { kind: "days", days: 30 } : { kind: "count", count: 14 },
              })
            }
          >
            <option value="count">Keep a number of snapshots</option>
            <option value="days">Keep snapshots for some days</option>
          </Dropdown>
        </label>
      </div>
      <label>
        {retention.kind === "count" ? "Snapshots to keep (1–1000)" : "Days to keep (1–3650)"}
        <input
          type="number"
          min={1}
          max={retention.kind === "count" ? 1000 : 3650}
          value={keep || ""}
          onChange={(e) => {
            const n = Number(e.target.value);
            change({
              ...value,
              retention:
                retention.kind === "count" ? { kind: "count", count: n } : { kind: "days", days: n },
            });
          }}
        />
      </label>
      <p>
        After each scheduled backup, Kestrel removes older snapshots named <code>kestrel-*.sqlite</code>,
        including manual ones. Other files and folders in the backups folder are never removed.
      </p>
      {status && (
        <>
          <p>
            Schedule ·{" "}
            {saved.enabled
              ? `Every ${saved.intervalHours} ${saved.intervalHours === 1 ? "hour" : "hours"}, keeping ${
                  saved.retention.kind === "count"
                    ? `the latest ${saved.retention.count}`
                    : `${saved.retention.days} days`
                }`
              : "Off"}
            {status.next && ` · Next ${timestamp(status.next)}`}
          </p>
          {last?.state === "failed" ? (
            <p role="alert">
              Last scheduled backup failed {timestamp(last.finishedAt)} · {last.error}
            </p>
          ) : (
            <p>
              Last scheduled backup ·{" "}
              {!last ? (
                "None yet"
              ) : last.state === "running" ? (
                `Started ${timestamp(last.startedAt)}, still running`
              ) : (
                <>
                  {timestamp(last.finishedAt)} · <code>{last.path}</code>
                </>
              )}
            </p>
          )}
          <p>
            Backups folder · {size(status.bytes)} · {status.snapshots}{" "}
            {status.snapshots === 1 ? "snapshot" : "snapshots"} · <code>{status.folder}</code>{" "}
            <CopyButton text={status.folder} />
          </p>
        </>
      )}
    </>
  );
}
export function SettingsBody({
  data,
  close,
  refresh,
  initial = "Workspace",
  children,
}: SettingsProps & { initial?: SettingsTab; children: React.ReactNode }) {
  const [tab, select] = useState<SettingsTab>(initial);
  const space = data.spaces.find((w) => w.id === data.workspace);
  const [workspace, setWorkspace] = useState(space?.name ?? "");
  const [logo, setLogo] = useState(space?.logo ?? null);
  const [values, setValues] = useState(data.options);
  const provider = providers.find((p) => values.defaultModel.startsWith(`${p.id}/`)) ?? providers[0];
  const [folders, setFolders] = useState(data.options.roots.join("\n"));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<SyncReport>();
  const [backups, setBackups] = useState<BackupStatus>();
  const notice = useContext(Notice);
  useEffect(() => {
    if (tab === "Git & sync")
      api<SyncReport>(data.workspace, "sync")
        .then(setReport)
        .catch((e) => setError(errorText(e)));
  }, [data.workspace, tab]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new revision can follow a scheduled run
  useEffect(() => {
    if (tab === "Data")
      api<BackupStatus>(data.workspace, "backup")
        .then(setBackups)
        .catch((e) => setError(errorText(e)));
  }, [data.workspace, data.revision, tab]);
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
        name: data.name,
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
          {(Object.keys(tabs) as SettingsTab[]).map((t) => {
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
              <p>Appearance, issue defaults, sync and agent preferences apply across workspaces.</p>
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
              <ChooseFolder
                kind="discovery"
                pick={(path) =>
                  setFolders((old) =>
                    [...new Set([...old.split("\n").filter(Boolean), path])].join("\n"),
                  )
                }
              />
              <p>
                Click Allow if macOS asks for access to a folder or external drive you’ve selected. You
                can change access in System Settings → Privacy &amp; Security → Files &amp; Folders.
              </p>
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
              <div className="pair">
                <label>
                  Model provider
                  <Dropdown
                    aria-label="Model provider"
                    value={provider.id}
                    onChange={(e) => {
                      const next = providers.find((p) => p.id === e.target.value);
                      if (next) set({ defaultModel: `${next.id}/${next.models[0]}` });
                    }}
                  >
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Dropdown>
                </label>
                <label>
                  Default model
                  <Dropdown
                    aria-label="Default model"
                    value={values.defaultModel}
                    onChange={(e) => set({ defaultModel: e.target.value })}
                  >
                    {provider.models.map((m) => (
                      <option key={m} value={`${provider.id}/${m}`}>
                        {m}
                      </option>
                    ))}
                  </Dropdown>
                </label>
              </div>
              <p>Choose a model available in T3 Code. You can override it in issue details.</p>
              {toggle(
                "t3Enabled",
                "Enable Resolve with AI",
                "Starts a T3 session when you confirm an issue. Each session uses a separate worktree.",
              )}
              {toggle(
                "autoStart",
                "Start T3 on AI assignment",
                "Assigning an open issue to AI in Kestrel starts the selected model. Blocked issues wait until their blockers are resolved.",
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
              <p>{data.name} is the default reviewer. Notifications appear on this Mac in Kestrel.</p>
              <p>
                Mark reviewed pushes the reviewed T3 changes to GitHub and opens a PR into main. Kestrel
                waits for checks and approvals, merges the approved commit, then moves the issue to Done.
              </p>
              {pick("effort", "Codex reasoning effort", ["low", "medium", "high", "xhigh", "max"])}
              <h3>Local MCP access</h3>
              {toggle(
                "aiWrites",
                "Allow agents to update plans and issues",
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
          {tab === "Data" && (
            <>
              <ScheduledBackups
                value={values.backups}
                saved={data.options.backups}
                status={backups}
                change={(next) => set({ backups: next })}
              />
              {children}
            </>
          )}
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
