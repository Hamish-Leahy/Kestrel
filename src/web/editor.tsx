import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  Link2,
  MessageSquare,
  PenLine,
  Plus,
  Send,
  X,
} from "lucide-react";
import { lazy, Suspense, useContext, useEffect, useState } from "react";
import {
  assignees,
  branchName,
  type Changes,
  closed,
  type Detail,
  type DiffRequest,
  type Draft,
  type Issue,
  priorities,
  type Repository,
  type State,
  statuses,
} from "../shared/model";
import { Dropdown } from "./dropdown";
import { Resolution } from "./resolution";
import { Review } from "./review";
import {
  Avatar,
  api,
  CopyButton,
  errorText,
  Label,
  Modal,
  Notice,
  PriorityIcon,
  ProjectIcon,
  StatusIcon,
  standardLabels,
  timestamp,
} from "./ui";

const Markdown = lazy(() => import("./markdown"));

function Reviewer({
  data,
  value,
  onChange,
}: {
  data: State;
  value?: string | null;
  onChange: (name: string) => void;
}) {
  const choices = [
    ...new Set(
      [data.name, value, ...data.options.reviewers.split(",")].map((n) => n?.trim()).filter(Boolean),
    ),
  ];
  return (
    <label>
      Human reviewer
      <Dropdown
        aria-label="Human reviewer"
        value={value ?? data.name}
        onChange={(e) => onChange(e.target.value)}
      >
        {choices.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </Dropdown>
    </label>
  );
}
interface EditorProps {
  data: State;
  initial: Partial<Draft>;
  existing?: Issue;
  close: () => void;
  complete: (issue: Issue) => void;
}
export function Editor({ data, initial, existing, close, complete }: EditorProps) {
  const [draft, setDraft] = useState<Draft>(() => ({
    title: initial.title ?? "",
    description: initial.description ?? "",
    project: initial.project || data.projects[0].key,
    status: initial.status ?? "Todo",
    priority: initial.priority ?? "None",
    assignee: initial.assignee ?? "Unassigned",
    reviewer: initial.reviewer ?? data.name,
    labels: initial.labels ?? [],
    due: initial.due ?? null,
    parent: initial.parent ?? null,
    blockedBy: initial.blockedBy ?? null,
  }));
  const [labels, setLabels] = useState(draft.labels.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);
  const [dirty, setDirty] = useState(false);
  const patch = (fields: Partial<Draft>) => {
    setDraft({ ...draft, ...fields });
    setDirty(true);
  };
  const dismiss = () => {
    if (dirty && !discard) setDiscard(true);
    else close();
  };
  async function save() {
    if (busy) return;
    if (!draft.title.trim()) {
      setError("Give this issue a title");
      return;
    }
    setBusy(true);
    setError("");
    const { project, ...changes } = {
      ...draft,
      labels: labels
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
    try {
      const issue = existing
        ? await api<Issue>(data.workspace, "update", {
            key: existing.key,
            version: existing.version,
            changes,
          })
        : await api<Issue>(data.workspace, "create", { project, ...changes });
      complete(issue);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  const choices = data.issues.filter((i) => i.key !== existing?.key && !i.archived);
  const presets = [...new Set([...standardLabels, ...data.issues.flatMap((i) => i.labels)])];
  const labelsNow = labels
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  return (
    <Modal
      title={existing ? `Edit ${existing.key}` : "New issue"}
      close={dismiss}
      kind="editor"
      footer={
        discard ? (
          <>
            <span>Discard unsaved changes?</span>
            <button className="control push" onClick={() => setDiscard(false)}>
              Keep editing
            </button>
            <button className="danger" onClick={close}>
              Discard
            </button>
          </>
        ) : (
          <>
            <button className="text-button push" onClick={dismiss}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={save}>
              {existing ? "Save changes" : "Create issue"} <kbd>⌘ ↵</kbd>
            </button>
          </>
        )
      }
    >
      <form
        id="editor"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            save();
          }
        }}
      >
        <input
          data-focus
          aria-label="Issue title"
          placeholder="Issue title"
          maxLength={240}
          className="title-field"
          value={draft.title}
          onChange={(e) => patch({ title: e.target.value })}
        />
        <textarea
          placeholder="Add a description… Markdown supported"
          aria-label="Description"
          rows={5}
          maxLength={50000}
          value={draft.description}
          onChange={(e) => patch({ description: e.target.value })}
        />
        <div className="grid-fields">
          <label>
            Project
            <Dropdown
              disabled={!!existing}
              aria-label="Project"
              value={draft.project}
              onChange={(e) => patch({ project: e.target.value })}
            >
              {data.projects.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.name}
                </option>
              ))}
            </Dropdown>
          </label>
          <label>
            Status
            <Dropdown
              aria-label="Status"
              value={draft.status}
              onChange={(e) => patch({ status: e.target.value as Draft["status"] })}
            >
              {statuses.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Dropdown>
          </label>
          <label>
            Priority
            <Dropdown
              aria-label="Priority"
              value={draft.priority}
              onChange={(e) => patch({ priority: e.target.value as Draft["priority"] })}
            >
              {priorities.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Dropdown>
          </label>
          <label>
            Assignee
            <Dropdown
              aria-label="Assignee"
              value={draft.assignee}
              onChange={(e) => patch({ assignee: e.target.value as Draft["assignee"] })}
            >
              {assignees.map((a) => (
                <option key={a} value={a}>
                  {a === "Me" ? data.name : a}
                </option>
              ))}
            </Dropdown>
          </label>
          {draft.assignee === "AI" && (
            <Reviewer data={data} value={draft.reviewer} onChange={(reviewer) => patch({ reviewer })} />
          )}
          <label>
            Due date
            <input
              type="date"
              value={draft.due ?? ""}
              onChange={(e) => patch({ due: e.target.value || null })}
            />
          </label>
          {(["parent", "blockedBy"] as const).map((f) => (
            <label key={f}>
              {f === "parent" ? "Parent issue" : "Blocked by"}
              <Dropdown value={draft[f] ?? ""} onChange={(e) => patch({ [f]: e.target.value || null })}>
                <option value="">None</option>
                {choices.map((i) => (
                  <option key={i.key} value={i.key}>
                    {i.key} · {i.title}
                  </option>
                ))}
              </Dropdown>
            </label>
          ))}
        </div>
        <label>
          Labels
          <input
            placeholder="Separate labels with commas"
            value={labels}
            onChange={(e) => {
              setLabels(e.target.value);
              setDirty(true);
            }}
          />
        </label>
        <div className="tag-options">
          {presets.slice(0, 8).map((p) => (
            <button
              type="button"
              key={p}
              aria-pressed={labelsNow.includes(p)}
              onClick={() => {
                setLabels(
                  (labelsNow.includes(p) ? labelsNow.filter((l) => l !== p) : [...labelsNow, p]).join(
                    ", ",
                  ),
                );
                setDirty(true);
              }}
            >
              <Label text={p} />
            </button>
          ))}
        </div>
        {draft.assignee === "AI" && existing?.assignee !== "AI" && (
          <p className="helper">
            {data.options.autoStart && data.options.t3Enabled
              ? "Saving an open issue starts GPT-5.6 Luna in T3 Code when the repository is connected and blockers are cleared."
              : "An MCP agent can claim an unblocked Todo issue."}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

const DiffViewer = lazy(() => import("./diff"));
interface DetailProps {
  issue: Issue;
  data: State;
  git: Repository[];
  refresh: () => Promise<void>;
  refreshGit: () => Promise<void>;
  close: () => void;
  open: (id: string) => void;
  create: (initial: Partial<Draft>) => void;
  update: (i: Issue, changes: Changes) => void;
}
export function IssueDetail({
  issue: i,
  data,
  git,
  refresh,
  refreshGit,
  close,
  open,
  create,
  update,
}: DetailProps) {
  const [editing, setEditing] = useState<Issue>();
  const [diff, showDiff] = useState<DiffRequest>();
  const [detail, setDetail] = useState<Detail>();
  const [input, setInput] = useState("");
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState("");
  const [linkMode, setLinkMode] = useState(false);
  const notice = useContext(Notice);
  const repo = git.find((r) => r.project === i.project);
  const project = data.projects.find((p) => p.key === i.project);
  const linked = repo?.refs.filter((r) => r.keys.includes(i.key)) ?? [];
  const other = repo?.refs.filter((r) => r.type === "commit" && !r.keys.includes(i.key)) ?? [];
  const children = data.issues.filter((child) => child.parent === i.key && !child.archived);
  const related = data.issues.filter(
    (item) => item.key === i.blockedBy || item.key === i.parent || item.blockedBy === i.key,
  );
  useEffect(() => {
    let active = true;
    api<Detail>(data.workspace, `issue?key=${i.key}`)
      .then((value) => {
        if (active) setDetail(value);
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [data, i.key]);
  async function post() {
    if (!input.trim() || posting) return;
    setPosting(true);
    try {
      setDetail(await api(data.workspace, "comment", { key: i.key, body: input }));
      setInput("");
      setError("");
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPosting(false);
    }
  }
  async function link(sha: string, remove = false) {
    try {
      await api(data.workspace, "link", { key: i.key, sha, remove });
      setLinkMode(false);
      setError("");
      await Promise.all([refresh(), refreshGit()]);
    } catch (e) {
      setError(errorText(e));
    }
  }
  function relatedButton(item: Issue, relation?: string) {
    return (
      <button key={item.key} className="related" onClick={() => open(item.key)}>
        {relation && <span>{relation}</span>}
        <StatusIcon value={item.status} />
        <span>{item.key}</span>
        <strong className="truncate">{item.title}</strong>
        <ChevronRight className="push" size={14} />
      </button>
    );
  }
  if (editing)
    return (
      <Editor
        data={data}
        initial={editing}
        existing={editing}
        close={() => setEditing(undefined)}
        complete={async () => {
          await refresh();
          setEditing(undefined);
          notice("Changes saved");
        }}
      />
    );
  return (
    <Modal
      kind="drawer"
      close={close}
      title={
        <>
          <ProjectIcon logo={project?.logo} icon={project?.icon ?? "box"} />
          {project?.name}
          <ChevronRight size={14} />
          {i.key}
          <CopyButton text={location.href} label="Copy issue link" />
        </>
      }
      footer={
        <div className="comment-box">
          <textarea
            placeholder="Add a comment…"
            aria-label="Comment"
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) post();
            }}
          />
          <button
            className="primary"
            aria-label="Post comment"
            onClick={post}
            disabled={!input.trim() || posting}
          >
            <Send />
          </button>
        </div>
      }
    >
      <div className="detail-controls">
        {i.example && <span className="example">Example issue</span>}
        {i.archived && <span className="example">Archived</span>}
        <button className="control push" onClick={() => setEditing(i)}>
          <PenLine />
          Edit
        </button>
        <button className="control" onClick={() => update(i, { archived: !i.archived })}>
          {i.archived ? <ArchiveRestore /> : <Archive />}
          {i.archived ? "Restore" : "Archive"}
        </button>
      </div>
      <h1>{i.title}</h1>
      {i.source && (
        <p className="origin-link">
          <a href={i.source} target="_blank" rel="noreferrer">
            GitHub #{i.source.split("/").at(-1)} ↗
          </a>
        </p>
      )}
      <div className="detail-fields">
        <label>
          <StatusIcon value={i.status} />
          <Dropdown
            aria-label="Status"
            value={i.status}
            onChange={(e) => update(i, { status: e.target.value as Issue["status"] })}
          >
            {statuses.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Dropdown>
        </label>
        <label>
          <PriorityIcon value={i.priority} />
          <Dropdown
            aria-label="Priority"
            value={i.priority}
            onChange={(e) => update(i, { priority: e.target.value as Issue["priority"] })}
          >
            {priorities.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Dropdown>
        </label>
        <label>
          <Avatar who={i.assignee} />
          <Dropdown
            aria-label="Assignee"
            value={i.assignee}
            onChange={(e) => update(i, { assignee: e.target.value as Issue["assignee"] })}
          >
            {assignees.map((s) => (
              <option key={s} value={s}>
                {s === "Me" ? data.name : s}
              </option>
            ))}
          </Dropdown>
        </label>
        {i.due && <span>Due {i.due}</span>}
        {i.labels.map((label) => (
          <Label key={label} text={label} />
        ))}
      </div>
      {i.assignee === "AI" && (
        <div className="review-line">
          <Reviewer data={data} value={i.reviewer} onChange={(reviewer) => update(i, { reviewer })} />
          {i.status === "In review" && !i.sessionStatus && !i.archived && (
            <button className="control" onClick={() => update(i, { status: "Done" })}>
              Complete locally
            </button>
          )}
        </div>
      )}
      <Resolution issue={i} data={data} refresh={refresh} />
      {diff && (
        <Suspense fallback={<p role="status">Loading viewer…</p>}>
          <DiffViewer
            request={diff}
            workspace={data.workspace}
            events={detail?.events ?? []}
            close={() => showDiff(undefined)}
            post={async (body) => {
              setDetail(await api(data.workspace, "comment", { key: i.key, body }));
              await refresh();
            }}
          />
        </Suspense>
      )}
      <Review
        showDiff={showDiff}
        issue={i}
        workspace={data.workspace}
        refresh={refresh}
        refreshGit={refreshGit}
      />
      <div className="prose">
        {i.description ? (
          <Suspense fallback={i.description}>
            <Markdown>{i.description}</Markdown>
          </Suspense>
        ) : (
          <button className="text-button" onClick={() => setEditing(i)}>
            Add description…
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {related.length > 0 && (
        <div className="detail-section">
          <h3>Relationships</h3>
          {related.map((r) =>
            relatedButton(
              r,
              r.key === i.parent
                ? "Parent"
                : r.key === i.blockedBy
                  ? closed(r)
                    ? "Resolved"
                    : "Blocked by"
                  : "Blocks",
            ),
          )}
        </div>
      )}
      <div className="detail-section">
        <h3>
          Sub-issues <span className="muted">{children.length}</span>
          <button
            className="icon push"
            aria-label="Add sub-issue"
            onClick={() => create({ project: i.project, parent: i.key })}
          >
            <Plus />
          </button>
        </h3>
        {children.map((r) => relatedButton(r))}
      </div>
      <div className="detail-section">
        <h3>
          Git{" "}
          {other.length > 0 && (
            <button className="text-button push" onClick={() => setLinkMode(!linkMode)}>
              <Link2 size={14} />
              Link commit
            </button>
          )}
        </h3>
        <div className="branch-line">
          <GitBranch size={16} />
          <code className="truncate">{branchName(i)}</code>
          <CopyButton label="Copy suggested branch" text={branchName(i)} />
        </div>
        <p className="helper">
          {repo
            ? repo.error || "Use this issue key in a branch or commit subject to link it automatically."
            : "Connect a local repository in Projects to track this branch."}
        </p>
        {linkMode && (
          <Dropdown aria-label="Link a commit" value="" onChange={(e) => link(e.target.value)}>
            <option value="">Choose a commit…</option>
            {other.map((c) => (
              <option value={c.id} key={c.id}>
                {c.id.slice(0, 7)} · {c.title}
              </option>
            ))}
          </Dropdown>
        )}
        {linked.map((r) => (
          <div key={r.type + r.title + r.id} className="related">
            {r.type === "commit" ? <GitCommitHorizontal size={16} /> : <GitBranch size={16} />}
            <code>{r.id.slice(0, 7)}</code>
            <span className="truncate">{r.title}</span>
            <button
              className="text-button push"
              onClick={() => showDiff({ key: i.key, type: r.type, id: r.id, title: r.title })}
            >
              View diff
            </button>
            {r.type === "commit" && !r.title.toUpperCase().includes(i.key) && (
              <button className="icon" onClick={() => link(r.id, true)} aria-label="Unlink commit">
                <X />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="detail-section">
        <h3>Activity</h3>
        {detail?.events.map((event) => (
          <div key={event.id} className={`event ${event.kind}`}>
            {event.kind === "comment" ? <MessageSquare size={15} /> : <i />}
            <div>
              <strong>{event.actor === "You" ? data.name : event.actor}</strong>{" "}
              <time>{timestamp(event.time)}</time>
              {event.kind === "comment" ? (
                <div className="prose">
                  <Suspense fallback={event.body}>
                    <Markdown>{event.body}</Markdown>
                  </Suspense>
                </div>
              ) : (
                <p>{event.body}</p>
              )}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
