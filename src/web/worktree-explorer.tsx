import {
  CircleCheck,
  Clock3,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  HardDrive,
  Info,
  List,
  ListFilter,
  LockKeyhole,
  Network,
  SearchX,
  Trash2,
} from "lucide-react";
import { type ReactNode, useContext, useEffect, useState } from "react";
import type { GitRef, Project, Repository, Workspace, Worktree } from "../shared/model";
import { Dropdown } from "./dropdown";
import { GitSearch, GitToolbar } from "./git-controls";
import { api, CopyButton, errorText, Modal, Notice, Popup, timestamp } from "./ui";
import { WorktreeMap } from "./worktree-map";
import "./worktrees.css";

function size(bytes: number | null) {
  if (bytes === null) return "Unknown";
  const power = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${Number((bytes / 1024 ** power).toFixed(1))} ${["B", "KiB", "MiB", "GiB", "TiB"][power]}`;
}
function total(rows: Worktree[]) {
  return size(rows.reduce((sum, t) => sum + (t.bytes ?? 0), 0));
}

function stale(tree: Worktree) {
  return !tree.protection && tree.activity !== null && Date.now() - tree.activity >= 30 * 86400000;
}

function status(tree: Worktree) {
  return tree.protection || (stale(tree) ? "Possibly abandoned" : "Clean");
}

function TreeStatus({ tree }: { tree: Worktree }) {
  const Icon = tree.protection ? LockKeyhole : stale(tree) ? Clock3 : CircleCheck;
  return (
    <span
      className="git-status"
      title={status(tree)}
      data-tone={tree.protection ? "neutral" : stale(tree) ? "warning" : "clean"}
    >
      <Icon size={13} />
      <span className="truncate">{status(tree)}</span>
    </span>
  );
}

function lastActivity(tree: Worktree) {
  return tree.activity === null ? "Unknown" : timestamp(new Date(tree.activity).toISOString());
}

type Props = {
  children: ReactNode;
  workspace: Workspace;
  project: Project;
  repo?: Repository;
  lookup?: GitRef;
  edit: () => void;
  open: (key: string) => void;
  activity: (sha?: string) => void;
  refreshGit: () => void;
};

export function Worktrees({
  workspace,
  project,
  repo,
  children,
  lookup,
  edit,
  open,
  activity,
  refreshGit,
}: Props) {
  const [trees, setTrees] = useState<Worktree[]>();
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [chosen, choose] = useState<Worktree>();
  const [detail, inspect] = useState<Worktree>();
  const [pending, setPending] = useState(false);
  const [error, fail] = useState("");
  const initialQuery = lookup?.type === "commit" ? lookup.id : (lookup?.title ?? "");
  const [query, search] = useState(initialQuery);
  const [filter, setFilter] = useState("All states");
  const [map, setMap] = useState(true);
  const notice = useContext(Notice);
  useEffect(() => {
    let current = true;
    setBusy(true);
    fail("");
    api<Worktree[]>(workspace, `worktrees?project=${project.key}&refresh=${revision}`)
      .then((rows) => {
        if (current) setTrees(rows.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)));
      })
      .catch((e) => {
        if (current) fail(errorText(e));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [workspace, project.key, revision]);
  function scan() {
    refresh((v) => v + 1);
    refreshGit();
  }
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
      setTrees(undefined);
      scan();
    }
  }
  const candidates = trees?.filter(stale) ?? [];
  const needle = query.trim().toLowerCase();
  const exact = lookup && query === initialQuery;
  const shown =
    trees?.filter((tree) => {
      if (filter === "Protected" ? !tree.protection : filter !== "All states" && status(tree) !== filter)
        return false;
      if (exact)
        return lookup.type === "commit" ? tree.head === lookup.id : tree.branch === lookup.title;
      return [tree.branch || "Detached HEAD", tree.head, tree.path, status(tree)].some((v) =>
        v.toLowerCase().includes(needle),
      );
    }) ?? [];

  function removeButton(tree: Worktree, full = false) {
    return (
      <button
        className={full ? "control" : "icon"}
        aria-label="Remove"
        disabled={!!tree.protection || busy || !!error}
        title={tree.protection || "Review removal"}
        onClick={() => {
          inspect(undefined);
          choose(tree);
        }}
      >
        <Trash2 />
        {full && "Remove"}
      </button>
    );
  }

  return (
    <>
      <GitToolbar refresh={scan} busy={busy}>
        {children}
      </GitToolbar>
      {error && (
        <div className="git-alert" role="alert">
          {error} {trees && "Showing the last successful scan."}
          <button className="git-link" onClick={edit}>
            Edit repository
          </button>
        </div>
      )}
      {!trees ? (
        busy && (
          <div className="git-placeholder" role="status">
            <Network />
            Checking worktrees and disk usage…
          </div>
        )
      ) : (
        <>
          <div className="tree-tools">
            <div className="tree-metrics">
              <span>
                <Network size={16} />
                <strong>{trees.length}</strong> worktree{trees.length === 1 ? "" : "s"}
              </span>
              <span>
                <HardDrive size={16} />
                <strong>{total(trees)}</strong>{" "}
                {trees.some((t) => t.bytes === null) ? "measured" : "on disk"}
              </span>
              <button
                aria-pressed={filter === "Possibly abandoned"}
                onClick={() =>
                  setFilter(filter === "Possibly abandoned" ? "All states" : "Possibly abandoned")
                }
              >
                <Clock3 size={15} />
                {candidates.length} to review
              </button>
              <Popup label="About disk usage and review" className="icon" trigger={<Info />}>
                {() => (
                  <div className="tree-info">
                    <strong>
                      {candidates.length} possibly abandoned · {total(candidates)}
                    </strong>
                    <p>
                      Clean worktrees with no recorded checkout activity for 30 days are flagged for
                      review.
                    </p>
                    <p>
                      The main folder includes shared Git data. Nested folders can count toward both
                      totals.
                    </p>
                  </div>
                )}
              </Popup>
            </div>
            <GitSearch label="Search worktrees" value={query} change={search} />
            <Dropdown
              aria-label="Worktree status"
              icon={<ListFilter size={15} />}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              {["All states", "Protected", "Clean", "Possibly abandoned"].map((value) => (
                <option key={value}>{value}</option>
              ))}
            </Dropdown>
            <fieldset className="segments" aria-label="Worktree layout">
              <button aria-label="Map" title="Map" aria-pressed={map} onClick={() => setMap(true)}>
                <Network />
                <span>Map</span>
              </button>
              <button aria-label="List" title="List" aria-pressed={!map} onClick={() => setMap(false)}>
                <List />
                <span>List</span>
              </button>
            </fieldset>
          </div>
          {!shown.length ? (
            <div className="git-placeholder">
              <SearchX />
              <h2>{trees.length ? "No matching worktrees" : "No worktrees found"}</h2>
              {exact && filter === "All states" && (
                <p>
                  {lookup.type === "commit"
                    ? "No worktree has this commit checked out."
                    : "This branch isn’t checked out in a worktree."}
                </p>
              )}
              {trees.length > 0 && (
                <button
                  className="control"
                  onClick={() => {
                    search("");
                    setFilter("All states");
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          ) : map ? (
            <WorktreeMap
              project={project}
              repo={repo}
              trees={shown}
              edit={edit}
              activity={activity}
              open={open}
              renderTree={(tree) => (
                <div className="tree-card-body worktree-row">
                  <div>
                    <button
                      className="tree-name"
                      title={tree.branch || "Detached HEAD"}
                      onClick={() => inspect(tree)}
                    >
                      <span className="truncate">{tree.branch || "Detached HEAD"}</span>
                    </button>
                  </div>
                  <div className="tree-directory">
                    <span className="truncate" dir="rtl" title={tree.path}>
                      <bdi dir="ltr">{tree.path}</bdi>
                    </span>
                    <CopyButton label="Copy path" text={tree.path} />
                  </div>
                  <div>
                    <TreeStatus tree={tree} />
                    <span className="tree-size">
                      <HardDrive size={14} />
                      {size(tree.bytes)}
                    </span>
                  </div>
                  <div className="tree-card-foot">
                    <button className="git-link" onClick={() => inspect(tree)}>
                      View details
                    </button>
                    {tree.activity !== null && (
                      <time title="Last activity" dateTime={new Date(tree.activity).toISOString()}>
                        <Clock3 size={12} />
                        {lastActivity(tree)}
                      </time>
                    )}
                    {removeButton(tree)}
                  </div>
                </div>
              )}
            />
          ) : (
            <div className="tree-list">
              {shown.map((tree) => (
                <div className="worktree-row" key={tree.path}>
                  <GitBranch size={18} />
                  <div className="grow">
                    <div>
                      <button className="tree-name" onClick={() => inspect(tree)}>
                        {tree.branch || "Detached HEAD"}
                      </button>
                      <code>{tree.head.slice(0, 8)}</code>
                    </div>
                    <div className="git-path">
                      <span>{tree.path}</span>
                      <CopyButton label="Copy path" text={tree.path} />
                    </div>
                    <small>Last activity · {lastActivity(tree)}</small>
                  </div>
                  <TreeStatus tree={tree} />
                  <strong className="tree-size">{size(tree.bytes)}</strong>
                  {removeButton(tree, true)}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {detail && (
        <Modal
          title="Worktree details"
          close={() => inspect(undefined)}
          footer={
            <>
              {removeButton(detail, true)}
              <button className="control push" onClick={() => inspect(undefined)}>
                Close
              </button>
            </>
          }
        >
          <div className="tree-detail">
            <div>
              <GitBranch size={17} />
              <strong>{detail.branch || "Detached HEAD"}</strong>
              {detail.branch && <CopyButton label="Copy branch" text={detail.branch} />}
            </div>
            <div>
              <FolderGit2 size={17} />
              {detail.path}
              <CopyButton label="Copy path" text={detail.path} />
            </div>
            <div>
              <GitCommitHorizontal size={17} />
              <code>{detail.head}</code>
              <CopyButton label="Copy SHA" text={detail.head} />
            </div>
            <div>
              <HardDrive size={17} />
              {size(detail.bytes)} on disk
            </div>
            <div>
              <Clock3 size={17} />
              Last activity · {lastActivity(detail)}
            </div>
            <div>
              <TreeStatus tree={detail} />
            </div>
            {detail.protection && <p>Removal is blocked because this checkout is protected.</p>}
          </div>
        </Modal>
      )}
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
          <p className="tree-remove-path">{chosen.path}</p>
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
