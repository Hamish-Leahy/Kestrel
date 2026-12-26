import { FolderGit2, GitBranch, RefreshCw, Trash2 } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import type { Project, State, Worktree } from "../shared/model";
import { Dropdown } from "./dropdown";
import { api, CopyButton, Empty, errorText, Modal, Notice, timestamp } from "./ui";

function size(bytes: number | null) {
  if (bytes === null) return "Unknown";
  const power = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${Number((bytes / 1024 ** power).toFixed(1))} ${["B", "KiB", "MiB", "GiB", "TiB"][power]}`;
}

export function Worktrees({
  data,
  selected,
  select,
  edit,
}: {
  data: State;
  selected: string;
  select: (key: string) => void;
  edit: (project: Project) => void;
}) {
  const connected = data.projects.filter((p) => p.path);
  const project = connected.find((p) => p.key === selected) ?? connected[0];
  if (!project)
    return (
      <Empty title="No repository connected">
        <button className="control" onClick={() => edit(data.projects[0])}>
          <FolderGit2 />
          Connect repository
        </button>
      </Empty>
    );
  return (
    <Inventory
      key={JSON.stringify([data.workspace, project.key, project.path])}
      workspace={data.workspace}
      project={project.key}
    >
      <Dropdown aria-label="Repository" value={project.key} onChange={(e) => select(e.target.value)}>
        {connected.map((p) => (
          <option key={p.key} value={p.key}>
            {p.name}
          </option>
        ))}
      </Dropdown>
    </Inventory>
  );
}

function Inventory({
  workspace,
  project,
  children,
}: {
  workspace: State["workspace"];
  project: string;
  children: React.ReactNode;
}) {
  const [trees, setTrees] = useState<Worktree[]>();
  const [revision, refresh] = useState(0);
  const [chosen, choose] = useState<Worktree>();
  const [pending, setPending] = useState(false);
  const [error, fail] = useState("");
  const notice = useContext(Notice);
  useEffect(() => {
    let current = true;
    setTrees(undefined);
    fail("");
    api<Worktree[]>(workspace, `worktrees?project=${project}&refresh=${revision}`)
      .then((rows) => {
        if (current) setTrees(rows.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)));
      })
      .catch((e) => {
        if (current) fail(errorText(e));
      });
    return () => {
      current = false;
    };
  }, [workspace, project, revision]);
  async function remove(tree: Worktree) {
    setPending(true);
    try {
      await api(workspace, "remove-worktree", tree);
      notice(`Removed worktree. Branch ${tree.branch} kept.`);
    } catch (e) {
      notice(errorText(e));
    } finally {
      setPending(false);
      choose(undefined);
      refresh((v) => v + 1);
    }
  }
  const stale = (t: Worktree) =>
    !t.protection && t.activity !== null && Date.now() - t.activity >= 30 * 86400000;
  const candidates = trees?.filter(stale) ?? [];
  const total = (rows: Worktree[]) => size(rows.reduce((sum, t) => sum + (t.bytes ?? 0), 0));
  return (
    <>
      <div className="toolbar wrap">
        {children}
        <button
          className="control push"
          disabled={!trees && !error}
          onClick={() => refresh((v) => v + 1)}
        >
          <RefreshCw />
          Refresh
        </button>
      </div>
      <div className="page-body">
        {error ? (
          <p role="alert">{error}</p>
        ) : !trees ? (
          <p role="status">Checking worktrees and disk usage…</p>
        ) : (
          <section className="repository">
            <div className="repo-title">
              <strong>
                {total(trees)} {trees.some((t) => t.bytes === null) ? "measured" : "on disk"}
              </strong>
              <span>
                {trees.length} worktree{trees.length === 1 ? "" : "s"}
              </span>
              <span className="push">
                {candidates.length} possibly abandoned · {total(candidates)}
              </span>
            </div>
            <div className="helper">
              Clean worktrees with no recorded checkout activity for 30 days are flagged for review. The
              main folder includes shared Git data.
            </div>
            {trees.map((tree) => (
              <div className="ref-row worktree-row" key={tree.path}>
                <GitBranch size={17} />
                <div className="grow">
                  <div className="ref-title">
                    {tree.branch || "Detached HEAD"} · {tree.head.slice(0, 8)}
                  </div>
                  <div>
                    {tree.path} <CopyButton label="Copy path" text={tree.path} />
                  </div>
                  <small>
                    {tree.protection || (stale(tree) ? "Possibly abandoned" : "Clean")}
                    {tree.activity
                      ? ` · Last activity ${timestamp(new Date(tree.activity).toISOString())}`
                      : ""}
                  </small>
                </div>
                <strong>{size(tree.bytes)}</strong>
                <button
                  className="control"
                  disabled={!!tree.protection}
                  title={tree.protection || "Review removal"}
                  onClick={() => choose(tree)}
                >
                  <Trash2 />
                  Remove
                </button>
              </div>
            ))}
          </section>
        )}
      </div>
      {chosen && (
        <Modal
          title="Remove worktree?"
          close={() => {
            if (!pending) choose(undefined);
          }}
          footer={
            <>
              <button className="control" disabled={pending} onClick={() => choose(undefined)}>
                Cancel
              </button>
              <button className="danger" disabled={pending} onClick={() => remove(chosen)}>
                {pending ? "Removing…" : "Remove worktree"}
              </button>
            </>
          }
        >
          <p className="ref-title">{chosen.path}</p>
          <p>
            This permanently deletes the checkout ({size(chosen.bytes)}). Git keeps the branch{" "}
            <strong>{chosen.branch}</strong> and its commits. Check that no editor or process is using
            this folder.
          </p>
        </Modal>
      )}
    </>
  );
}
