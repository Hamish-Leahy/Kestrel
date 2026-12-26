import { Archive, ArchiveRestore, ArrowRightLeft, Trash2 } from "lucide-react";
import { useContext, useState } from "react";
import type { Project, State } from "../shared/model";
import { Dropdown } from "./dropdown";
import { LogoPicker } from "./logos";
import { api, errorText, Modal, Notice } from "./ui";

type Action = "archive" | "restore" | "move" | "delete";
export function ProjectActions({
  data,
  p,
  complete,
  archived = false,
}: {
  data: State;
  p: Project;
  complete: () => void;
  archived?: boolean;
}) {
  const [action, setAction] = useState<Action>();
  const [confirmation, setConfirmation] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notice = useContext(Notice);
  const label =
    action && { delete: "Delete", move: "Move", restore: "Restore", archive: "Archive" }[action];
  function close() {
    setAction(undefined);
    setConfirmation("");
    setTarget("");
    setError("");
  }
  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      await api(data.workspace, "project-action", {
        key: p.key,
        action,
        confirmation,
        target: target || undefined,
      });
      notice(
        `${p.name} ${action === "delete" ? "deleted" : action === "restore" ? "restored" : action === "archive" ? "archived" : "moved"}`,
      );
      close();
      complete();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="project-actions">
      {!archived && (
        <button
          type="button"
          className="control move-button"
          title="Move project"
          aria-label={`Move ${p.name}`}
          onClick={() => setAction("move")}
        >
          <ArrowRightLeft />
          Move
        </button>
      )}
      <button
        type="button"
        className="control"
        onClick={() => setAction(archived ? "restore" : "archive")}
      >
        {archived ? <ArchiveRestore /> : <Archive />}
        {archived ? "Restore" : "Archive"}
      </button>
      <button type="button" className="control destructive" onClick={() => setAction("delete")}>
        <Trash2 />
        Delete
      </button>
      {action && (
        <Modal
          title={`${label} ${p.name}?`}
          kind="confirm-project"
          close={close}
          footer={
            <>
              <button type="button" className="control push" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className={action === "delete" ? "danger" : "primary"}
                disabled={
                  busy ||
                  (action === "delete" && confirmation !== p.key) ||
                  (action === "move" && !target)
                }
                onClick={submit}
              >
                {label} project
              </button>
            </>
          }
        >
          {action === "delete" ? (
            <>
              <p>
                This permanently removes the project, its issues, comments and links from Kestrel. A
                local backup will be saved first. The Git folder and GitHub issues will stay untouched.
              </p>
              <label>
                Type {p.key} to confirm
                <input
                  data-focus
                  autoComplete="off"
                  value={confirmation}
                  onChange={(e) => setConfirmation(e.target.value)}
                  placeholder={p.key}
                />
              </label>
            </>
          ) : action === "move" ? (
            <label>
              Move this project and its issues to
              <Dropdown value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">Choose a workspace…</option>
                {data.spaces
                  .filter((w) => w.id !== data.workspace)
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
              </Dropdown>
            </label>
          ) : (
            <p>
              {archived
                ? "Return this project and its contents to the workspace. Individually archived items stay in Archive."
                : "Move this project and its contents to Archive and pause repository sync. You can restore it at any time."}
            </p>
          )}
          {error && <p role="alert">{error}</p>}
        </Modal>
      )}
    </div>
  );
}
export function NewWorkspace({
  data,
  close,
  open,
}: {
  data: State;
  close: () => void;
  open: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [logo, setLogo] = useState<string | null>(null);
  const [error, setError] = useState("");
  async function submit() {
    try {
      const result = await api<{ id: string }>(data.workspace, "workspaces", { name, logo });
      open(result.id);
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <Modal
      title="New workspace"
      close={close}
      footer={
        <button className="primary push" disabled={!name.trim()} onClick={submit}>
          Create workspace
        </button>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label>
          Workspace name
          <input
            data-focus
            value={name}
            maxLength={42}
            placeholder="Workspace name"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <LogoPicker data={data} value={logo} change={setLogo} />
        <p className="helper">Includes a General project to get you started.</p>
        {error && <p role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

export function ArchivedProjects({
  data,
  projects,
  refresh,
  expanded,
}: {
  data: State;
  projects: { project: Project; items: State["archivedProjectItems"] }[];
  refresh: () => Promise<void>;
  expanded: boolean;
}) {
  return (
    <section className="archive-projects" aria-label="Archived projects">
      <h2>Archived projects</h2>
      {projects.map(({ project, items }) => (
        <div key={project.key} className="archive-project">
          <details open={expanded}>
            <summary>
              <span className="truncate">{project.name}</span>
              <small>{project.key}</small>
              <span className="badge">{items.length}</span>
            </summary>
            <p>Restore this project to open its contents. Items archived separately stay in Archive.</p>
            {items.map((item, i) => (
              <div key={item.key ?? `${item.kind}-${i}`} className="archive-content">
                <small>{item.key ?? item.kind}</small>
                <span>{item.title}</span>
              </div>
            ))}
          </details>
          <ProjectActions archived p={project} data={data} complete={refresh} />
        </div>
      ))}
    </section>
  );
}
