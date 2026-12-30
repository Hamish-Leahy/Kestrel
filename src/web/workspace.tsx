import {
  Archive,
  ChevronRight,
  DatabaseBackup,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { Fragment, useContext, useEffect, useRef, useState } from "react";
import {
  closed,
  type Issue,
  icons,
  matchEnd,
  matchStart,
  type Plan,
  type Project,
  type Repository,
  type SearchMatch,
  type State,
} from "../shared/model";
import { Connections } from "./connections";
import { ChooseFolder, DiscoveredRepos, RepositoryPicker } from "./discovery";
import { Dropdown } from "./dropdown";
import { KindIcon } from "./item-types";
import { LogoPicker } from "./logos";
import { ProjectActions } from "./management";
import { SettingsBody, type SettingsTab } from "./settings";
import {
  api,
  CopyButton,
  desktopSession,
  Empty,
  errorText,
  Modal,
  Notice,
  ProjectIcon,
  StatusIcon,
  timestamp,
} from "./ui";
import { Worktrees } from "./worktrees";

type WorkspaceProps = {
  data: State;
  git: Repository[];
  edit: (p: Project) => void;
  open: (key: string) => void;
};
export function Projects({
  data,
  git,
  edit,
  open,
  complete,
}: WorkspaceProps & { complete: () => Promise<void> }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [batch, setBatch] = useState<"archive" | "delete">();
  const [confirmation, setConfirmation] = useState("");
  const [error, fail] = useState("");
  const [working, wait] = useState(false);
  const notice = useContext(Notice);
  const selected = data.projects.filter((p) => chosen.includes(p.key));
  const keys = selected.map((p) => p.key);
  function cancel() {
    setConfirmation("");
    fail("");
    setBatch(undefined);
  }
  async function apply() {
    if (working) return;
    wait(true);
    try {
      await api(data.workspace, "project-batch", { keys, confirmation, action: batch });
      await complete();
      setChosen([]);
      cancel();
      notice(`${keys.length} projects ${batch === "archive" ? "archived" : "deleted"}`);
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div className="page-body">
      {data.projects.length > 0 && (
        <div className="bulk-tools">
          <label>
            <input
              aria-label="Select all projects"
              type="checkbox"
              checked={keys.length === data.projects.length}
              onChange={(e) => setChosen(e.target.checked ? data.projects.map((p) => p.key) : [])}
            />
            {keys.length ? `${keys.length} selected` : "Select all"}
          </label>
          {keys.length > 0 && (
            <>
              <button className="text-button" onClick={() => setChosen([])}>
                Clear
              </button>
              <button className="control push" onClick={() => setBatch("archive")}>
                <Archive />
                Archive selected
              </button>
              <button className="control destructive" onClick={() => setBatch("delete")}>
                <Trash2 />
                Delete selected
              </button>
            </>
          )}
        </div>
      )}
      {batch && (
        <Modal
          title={`${batch === "archive" ? "Archive" : "Delete"} ${keys.length} projects?`}
          close={cancel}
          kind="confirm-project"
          footer={
            <>
              <button disabled={working} className="control push" onClick={cancel}>
                Cancel
              </button>
              <button
                className={batch === "delete" ? "danger" : "primary"}
                disabled={
                  working ||
                  !keys.length ||
                  (batch === "delete" && confirmation !== `DELETE ${keys.length}`)
                }
                onClick={apply}
              >
                {batch === "delete" ? "Delete projects" : "Archive projects"}
              </button>
            </>
          }
        >
          <p>
            {batch === "delete"
              ? "Kestrel will save a backup, delete these projects and their local issues, and exclude their folders from discovery. Local repositories and GitHub data will be untouched."
              : "These projects and issues will be hidden until you restore them."}
          </p>
          <ul>
            {selected.map((p) => (
              <li key={p.key}>
                {p.name} · {p.key}
              </li>
            ))}
          </ul>
          {batch === "delete" && (
            <label>
              Type DELETE {keys.length} to confirm
              <input
                data-focus
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                placeholder={`DELETE ${keys.length}`}
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
        </Modal>
      )}
      {data.projects.map((p) => {
        const issues = data.issues.filter((i) => i.project === p.key && !i.archived);
        const done = issues.filter((i) => closed(i)).length;
        const repo = git.find((r) => r.project === p.key);
        return (
          <section className="project-row" key={p.key}>
            <input
              type="checkbox"
              className="project-select"
              aria-label={`Select ${p.name}`}
              checked={keys.includes(p.key)}
              onChange={(e) =>
                setChosen(e.target.checked ? [...keys, p.key] : keys.filter((id) => id !== p.key))
              }
            />
            <button onClick={() => open(p.key)} className="project-name">
              <ProjectIcon logo={p.logo} icon={p.icon} />
              {p.name}
              <span>{p.key}</span>
              <ChevronRight size={15} />
            </button>
            <div className="progress-line">
              <progress value={done} max={issues.length || 1} />
              <span>
                {done} of {issues.length} closed
              </span>
            </div>
            <button className="control" onClick={() => edit(p)}>
              <PenLine />
              Edit project
            </button>
            <ProjectActions p={p} data={data} complete={complete} />
            <button className={`repo-path ${repo?.error ? "danger-text" : ""}`} onClick={() => edit(p)}>
              <FolderGit2 size={16} />
              {repo?.error || p.path || "Connect repository"}
            </button>
          </section>
        );
      })}
      {data.archivedProjects.length > 0 && (
        <section className="archived-projects">
          <h2>Archived projects</h2>
          {data.archivedProjects.map((p) => (
            <div key={p.key} className="archived-row">
              <ProjectIcon logo={p.logo} icon={p.icon} />
              <strong>{p.name}</strong>
              <small>{p.key}</small>
              <ProjectActions archived p={p} data={data} complete={complete} />
            </div>
          ))}
        </section>
      )}
      <DiscoveredRepos key={data.workspace} data={data} complete={complete} />
    </div>
  );
}
export function ProjectForm({
  project: p,
  data,
  close,
  complete,
}: {
  project?: Project;
  data: State;
  close: () => void;
  complete: () => void;
}) {
  const [value, set] = useState<Project>(p ?? { name: "", icon: "box", key: "", path: null });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api(data.workspace, "projects", { ...value, edit: !!p });
      complete();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={p ? "Edit project" : "New project"}
      close={close}
      footer={
        <>
          <button className="text-button push" onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={busy} onClick={submit}>
            {p ? "Save changes" : "Create project"}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label>
          Project name
          <input
            data-focus
            placeholder="Project name"
            value={value.name}
            maxLength={60}
            onChange={(e) => set({ ...value, name: e.target.value })}
          />
        </label>
        <label>
          Issue prefix
          <input
            disabled={!!p}
            maxLength={10}
            placeholder="APP"
            value={value.key}
            onChange={(e) => set({ ...value, key: e.target.value.toUpperCase() })}
          />
        </label>
        <LogoPicker
          data={data}
          project={p?.key ?? "new"}
          value={value.logo}
          change={(logo) => set({ ...value, logo })}
        />
        <div className="icon-picker">
          {icons.map((icon) => (
            <button
              type="button"
              key={icon}
              aria-label={icon}
              aria-pressed={value.icon === icon}
              onClick={() => set({ ...value, icon, logo: null })}
            >
              <ProjectIcon icon={icon} />
            </button>
          ))}
        </div>
        <RepositoryPicker data={data} pick={(path) => set({ ...value, path })} />
        <label>
          Local Git repository
          <input
            placeholder="/Users/you/Code/project"
            value={value.path ?? ""}
            onChange={(e) => set({ ...value, path: e.target.value || null })}
          />
        </label>
        <ChooseFolder kind="repository" pick={(path) => set((old) => ({ ...old, path }))} />
        <p className="helper">
          Use the absolute path to the repository root. Branch names, commit subjects and authors become
          available to connected MCP clients. Leave blank to disconnect.
        </p>
        {error && <p role="alert">{error}</p>}
      </form>
      {p && <ProjectActions data={data} p={p} complete={complete} />}
    </Modal>
  );
}
export function GitActivity({
  data,
  git,
  busy,
  refresh,
  open,
  edit,
}: WorkspaceProps & { refresh: () => void; busy: boolean }) {
  const [filter, setFilter] = useState("All");
  const [query, setQuery] = useState("");
  const [key, setKey] = useState("");
  const project = data.projects.find((p) => p.key === key);
  const [tab, setTab] = useState("Activity");
  const visible = git.filter((r) => !key || r.project === key);
  return (
    <>
      <div className="toolbar">
        <div className="segments">
          {["Activity", "Worktrees"].map((name) => (
            <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
              {name}
            </button>
          ))}
        </div>
      </div>
      {tab === "Worktrees" ? (
        <Worktrees data={data} selected={key} select={setKey} edit={edit} />
      ) : (
        <>
          <div className="toolbar wrap">
            <Dropdown aria-label="Repository" value={key} onChange={(e) => setKey(e.target.value)}>
              <option value="">All projects</option>
              {data.projects.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.name}
                </option>
              ))}
            </Dropdown>
            <Dropdown aria-label="Ref type" value={filter} onChange={(e) => setFilter(e.target.value)}>
              {["All", "Branches", "Commits", "Linked"].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </Dropdown>
            <input
              className="git-search"
              placeholder="Search Git…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="control push" onClick={refresh} disabled={busy}>
              <RefreshCw />
              Refresh
            </button>
          </div>
          <div className="page-body git-body">
            {visible.map((r) => {
              const p = data.projects.find((proj) => proj.key === r.project);
              if (!p) return null;
              const refs = r.refs.filter(
                (ref) =>
                  (filter === "All" ||
                    (filter === "Branches" && ref.type === "branch") ||
                    (filter === "Commits" && ref.type === "commit") ||
                    (filter === "Linked" && ref.keys.length)) &&
                  [ref.id, ref.title, ref.author, ...ref.keys]
                    .join(" ")
                    .toLowerCase()
                    .includes(query.toLowerCase()),
              );
              return (
                <section className="repository" key={r.project}>
                  <div className="repo-title">
                    <ProjectIcon logo={p.logo} icon={p.icon} />
                    <strong>{p.name}</strong>
                    {r.branch && (
                      <>
                        <GitBranch size={15} />
                        {r.branch}
                        {!r.error && <span>{r.dirty ? `${r.dirty} changed` : "Clean"}</span>}
                      </>
                    )}
                    <button className="icon push" aria-label="Edit repository" onClick={() => edit(p)}>
                      <PenLine />
                    </button>
                  </div>
                  <div className="helper">{p.path}</div>
                  {r.error && <p role="alert">{r.error}</p>}
                  {refs.map((ref) => (
                    <div key={ref.type + ref.id + ref.title} className="ref-row">
                      {ref.type === "branch" ? (
                        <GitBranch size={17} />
                      ) : (
                        <GitCommitHorizontal size={17} />
                      )}
                      <div className="grow">
                        <div className="ref-title">{ref.title}</div>
                        <small>
                          {ref.author && `${ref.author} · `}
                          {timestamp(ref.date)}
                        </small>
                      </div>
                      {ref.keys.map((id) => (
                        <button key={id} className="ref-issue" onClick={() => open(id)}>
                          {id}
                        </button>
                      ))}
                      <code>{ref.id.slice(0, 7)}</code>
                      <CopyButton label="Copy SHA" text={ref.id} />
                    </div>
                  ))}
                  {!refs.length && !r.error && <Empty title="No matching branches or commits" />}
                </section>
              );
            })}
            {!visible.length && !busy && (
              <Empty title="No repository connected">
                <button className="control" onClick={() => edit(project ?? data.projects[0])}>
                  <FolderGit2 />
                  Connect repository
                </button>
              </Empty>
            )}
          </div>
        </>
      )}
    </>
  );
}
function Highlighted({ text }: { text: string }) {
  let offset = 0;
  return text.split(matchStart).map((part, index) => {
    const key = offset;
    offset += part.length + 1;
    const end = index ? part.indexOf(matchEnd) : -1;
    if (end < 0) return part;
    return (
      <Fragment key={key}>
        <mark>{part.slice(0, end)}</mark>
        {part.slice(end + 1)}
      </Fragment>
    );
  });
}
function MatchText({ title, match }: { title: string; match?: SearchMatch }) {
  return (
    <span className="match-text">
      <span className="truncate">{match ? <Highlighted text={match.title} /> : title}</span>
      {match?.excerpt.includes(matchStart) && (
        <span className="match-excerpt truncate">
          <Highlighted text={match.excerpt} />
        </span>
      )}
    </span>
  );
}
export function CommandMenu({
  data,
  open,
  openPlan,
  newPlan,
  create,
  close,
  project,
}: {
  data: State;
  open: (id: string) => void;
  openPlan: (plan: Plan) => void;
  newPlan: () => void;
  create: () => void;
  close: () => void;
  project: (p: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<{ query: string; matches: SearchMatch[]; error?: string }>();
  const openWhenReady = useRef(false);
  const text = query.trim();
  const q = text.toLowerCase();
  const ready = !text || found?.query === text;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new revision can change the matches
  useEffect(() => {
    if (!text) return;
    let current = true;
    api<{ matches: SearchMatch[] }>(data.workspace, "search", { query: text })
      .then(({ matches }) => current && setFound({ query: text, matches }))
      .catch((e) => current && setFound({ query: text, matches: [], error: errorText(e) }));
    return () => {
      current = false;
    };
  }, [text, data.workspace, data.revision]);
  useEffect(() => {
    if (!ready || !openWhenReady.current) return;
    openWhenReady.current = false;
    if (!text || !found?.error) results[active]?.run();
  });
  const planResult = (p: Plan, match?: SearchMatch) => ({
    id: `plan-${p.id}`,
    render: (
      <>
        <KindIcon kind={p.kind} />
        <small>{p.kind}</small>
        <MatchText title={p.title} match={match} />
        <small>{p.archived ? "Archived" : p.kind === "Documentation" ? "" : p.horizon}</small>
      </>
    ),
    run: () => openPlan(p),
  });
  const issueResult = (i: Issue, match?: SearchMatch) => ({
    id: i.key,
    render: (
      <>
        <StatusIcon value={i.status} />
        <small>{i.key}</small>
        <MatchText title={i.title} match={match} />
        {i.archived && <small>Archived</small>}
      </>
    ),
    run: () => open(i.key),
  });
  const items = text
    ? (found?.matches ?? []).flatMap((match) => {
        if (match.issue !== null) {
          const issue = data.issues.find((i) => i.key === match.issue);
          return issue ? [issueResult(issue, match)] : [];
        }
        const plan = data.plans.find((p) => p.id === match.plan);
        return plan ? [planResult(plan, match)] : [];
      })
    : [
        ...[...data.plans]
          .sort((a, b) => Number(a.archived) - Number(b.archived))
          .slice(0, 30)
          .map((p) => planResult(p)),
        ...[...data.issues]
          .sort((a, b) => Number(a.archived) - Number(b.archived) || b.updated.localeCompare(a.updated))
          .slice(0, 60)
          .map((i) => issueResult(i)),
      ];
  const results = [
    ...items,
    ...data.projects
      .filter((p) => [p.name, p.key].join(" ").toLowerCase().includes(q))
      .map((p) => ({
        id: p.key,
        render: (
          <>
            <ProjectIcon logo={p.logo} icon={p.icon} />
            {p.name}
          </>
        ),
        run: () => project(p.key),
      })),
    {
      id: "new-plan",
      render: (
        <>
          <Plus size={16} />
          New planning item
        </>
      ),
      run: newPlan,
    },
    {
      id: "create",
      render: (
        <>
          <Plus size={16} />
          New issue
        </>
      ),
      run: create,
    },
  ];
  return (
    <Modal
      title={`Search ${data.spaces.find((w) => w.id === data.workspace)?.name}`}
      close={close}
      kind="command"
    >
      <div className="search-box">
        <Search size={18} />
        <input
          data-focus
          aria-label="Search issues"
          value={query}
          maxLength={300}
          placeholder="Search plans, issues, labels and projects…"
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            openWhenReady.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (ready) results[active]?.run();
              else openWhenReady.current = true;
            }
            if (["ArrowDown", "ArrowUp"].includes(e.key)) {
              e.preventDefault();
              const index =
                (active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
              setActive(index);
              document.getElementById(`match-${index}`)?.scrollIntoView({ block: "nearest" });
            }
          }}
        />
      </div>
      <div className="results">
        {ready && results.length === 2 && <p>{(text && found?.error) || "No matches"}</p>}
        {results.map((r, idx) => (
          <button
            id={`match-${idx}`}
            key={r.id}
            className={idx === active ? "highlight" : ""}
            onClick={r.run}
          >
            {r.render}
          </button>
        ))}
      </div>
    </Modal>
  );
}
export function Preferences({
  data,
  mcp,
  tab,
  refresh,
  close,
}: {
  data: State;
  mcp: boolean;
  tab?: SettingsTab;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [config, setConfig] = useState("");
  const [backup, setBackup] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const notice = useContext(Notice);
  const count = data.issues.filter((i) => i.example).length;
  useEffect(() => {
    if (mcp && !desktopSession)
      api(data.workspace, "config")
        .then((v) => setConfig(JSON.stringify(v, null, 2)))
        .catch((e) => setError(errorText(e)));
  }, [mcp, data.workspace]);
  async function snapshot() {
    try {
      const result = await api<{ path: string }>(data.workspace, "backup", {});
      setBackup(result.path);
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function clear() {
    try {
      await api(data.workspace, "clear-examples", {});
      await refresh();
      setConfirm(false);
      notice("Examples cleared");
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <Modal
      title={mcp ? "Local MCP server" : "Settings"}
      close={close}
      kind={mcp ? "preferences" : "preferences advanced"}
    >
      {mcp && desktopSession ? (
        <Connections changed={refresh} />
      ) : mcp ? (
        <>
          <h3>Connect a coding agent</h3>
          <p>
            Use this stdio configuration in your MCP client. Each client starts its own local process and
            can read and update all workspaces. Only connect clients you trust.
          </p>
          <div className="config">
            <CopyButton text={config} label="Copy MCP configuration" />
            <pre>{config}</pre>
          </div>
          <h3>Queue work for AI</h3>
          <p>
            Assigning an issue to AI starts T3 when automatic sessions are enabled. To use an MCP agent
            instead, turn off Start T3 on AI assignment, assign a Todo to AI, then ask your agent to call{" "}
            <code>claim_next</code> in <strong>{data.workspace}</strong>.
          </p>
          <p>
            Agents can organize plans, turn them into issues, comment on issues, read Git metadata and
            follow activity. They cannot connect a repository or execute Git commands through Kestrel.
          </p>
        </>
      ) : (
        <SettingsBody data={data} close={close} refresh={refresh} initial={tab}>
          <h3>Local database</h3>
          <p>
            Save a consistent SQLite snapshot of all workspaces on this Mac.{" "}
            {desktopSession &&
              "Backups use your database password. Quit Kestrel to lock the database and disconnect MCP clients."}
          </p>
          <button className="control" onClick={snapshot}>
            <DatabaseBackup />
            Back up now
          </button>
          {backup && (
            <p>
              Backup saved to <code>{backup}</code> <CopyButton text={backup} />
            </p>
          )}
          {count > 0 && (
            <>
              <h3>Example issues · {data.spaces.find((w) => w.id === data.workspace)?.name}</h3>
              <p>
                Remove {count} untouched examples. Issues you edited, commented on or linked manually are
                kept.
              </p>
              {confirm ? (
                <div className="actions">
                  <button className="control" onClick={() => setConfirm(false)}>
                    Cancel
                  </button>
                  <button className="danger" onClick={clear}>
                    Confirm removal
                  </button>
                </div>
              ) : (
                <button className="control" onClick={() => setConfirm(true)}>
                  Clear examples
                </button>
              )}
            </>
          )}
          <h3>Keyboard shortcuts</h3>
          <p>
            <kbd>N</kbd> New item　 <kbd>C</kbd> New issue　 <kbd>⌘ K</kbd> Search　 <kbd>Esc</kbd> Close
          </p>
        </SettingsBody>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
