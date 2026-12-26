import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  CalendarDays,
  ChevronRight,
  CirclePlus,
  GitBranch,
  GitCommitHorizontal,
  Link2,
  PenLine,
  Plus,
  Send,
  X,
} from "lucide-react";
import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import {
  assignees,
  branchName,
  type Changes,
  closed,
  type Detail,
  type DiffRequest,
  type Draft,
  type Event,
  type Issue,
  modelLabel,
  models,
  priorities,
  type Repository,
  type State,
  statuses,
} from "../shared/model";
import { Dropdown } from "./dropdown";
import { Editor, Reviewer } from "./editor";
import { Resolution, useSession } from "./resolution";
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
  timestamp,
} from "./ui";
import "./issue.css";

const Markdown = lazy(() => import("./markdown"));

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

function Properties({
  issue,
  data,
  update,
  edit,
  locked,
}: Pick<DetailProps, "issue" | "data" | "update"> & {
  edit: () => void;
  locked: boolean;
}) {
  return (
    <section className="properties">
      <h3>Details</h3>
      <label>
        Status
        <Dropdown
          icon={<StatusIcon value={issue.status} />}
          aria-label="Status"
          disabled={locked}
          value={issue.status}
          onChange={(e) => update(issue, { status: e.target.value as Issue["status"] })}
        >
          {statuses.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </Dropdown>
      </label>
      <label>
        Priority
        <Dropdown
          icon={<PriorityIcon value={issue.priority} />}
          aria-label="Priority"
          disabled={locked}
          value={issue.priority}
          onChange={(e) => update(issue, { priority: e.target.value as Issue["priority"] })}
        >
          {priorities.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </Dropdown>
      </label>
      <label>
        Model
        <Dropdown
          aria-label="Model"
          selectedLabel={(issue.sessionModel ?? issue.modelOverride)?.split("/")[1] ?? "Default"}
          disabled={locked || !!issue.sessionStatus}
          value={issue.sessionModel ?? issue.modelOverride ?? ""}
          onChange={(e) => update(issue, { modelOverride: e.target.value || null })}
        >
          <option value="">Default · {modelLabel(data.options.defaultModel)}</option>
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </Dropdown>
      </label>
      <label>
        Assignee
        <Dropdown
          icon={<Avatar who={issue.assignee} />}
          aria-label="Assignee"
          disabled={locked}
          value={issue.assignee}
          onChange={(e) => update(issue, { assignee: e.target.value as Issue["assignee"] })}
        >
          {assignees.map((s) => (
            <option key={s} value={s}>
              {s === "Me" ? data.name : s}
            </option>
          ))}
        </Dropdown>
      </label>
      {issue.assignee === "AI" && (
        <Reviewer
          inline
          disabled={locked}
          data={data}
          value={issue.reviewer}
          onChange={(reviewer) => update(issue, { reviewer })}
        />
      )}
      <label>
        Due date
        <span className="issue-date">
          <span>
            <CalendarDays size={16} />
            {issue.due
              ? new Date(`${issue.due}T12:00:00`).toLocaleDateString("en-AU", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })
              : "Set date"}
          </span>
          <input
            type="date"
            disabled={locked}
            aria-label="Due date"
            key={issue.due}
            defaultValue={issue.due ?? ""}
            onBlur={(e) => {
              const due = e.target.value || null;
              if (e.target.validity.valid && due !== issue.due) update(issue, { due });
            }}
          />
        </span>
      </label>
      <div className="property-labels">
        Labels
        <button disabled={locked} aria-label="Edit labels" onClick={edit}>
          {issue.labels.length ? (
            issue.labels.map((label) => <Label key={label} text={label} />)
          ) : (
            <>
              <Plus size={15} /> Add label
            </>
          )}
        </button>
      </div>
      {locked && <p className="helper">Editing is paused while this pull request is pending.</p>}
    </section>
  );
}

function Relationships({
  issue,
  data,
  create,
  open,
}: Pick<DetailProps, "issue" | "data" | "create" | "open">) {
  const children = data.issues.filter((child) => child.parent === issue.key && !child.archived);
  const related = data.issues.filter(
    (item) => item.key === issue.blockedBy || item.key === issue.parent || item.blockedBy === issue.key,
  );
  function row(item: Issue, relation?: string) {
    return (
      <button key={item.key} className="related" onClick={() => open(item.key)}>
        <StatusIcon value={item.status} />
        <span>
          {relation && <>{relation} · </>}
          {item.key}
          <strong>{item.title}</strong>
        </span>
        <ChevronRight className="push" size={14} />
      </button>
    );
  }
  return (
    <>
      {related.length > 0 && (
        <section>
          <h3>Relationships</h3>
          {related.map((r) =>
            row(
              r,
              [
                r.key === issue.parent && "Parent",
                r.key === issue.blockedBy && (closed(r) ? "Resolved" : "Blocked by"),
                r.blockedBy === issue.key && "Blocks",
              ]
                .filter(Boolean)
                .join(" · "),
            ),
          )}
        </section>
      )}
      <section>
        <h3>
          Sub-issues
          {children.length > 0 && (
            <span className="muted">
              {children.filter(closed).length}/{children.length} closed
            </span>
          )}
          <button
            className="icon push"
            aria-label="Add sub-issue"
            title="Add sub-issue"
            onClick={() => create({ project: issue.project, parent: issue.key })}
          >
            <Plus />
          </button>
        </h3>
        {children.map((child) => row(child))}
      </section>
    </>
  );
}

function Development({
  issue,
  data,
  git,
  refresh,
  refreshGit,
  branch,
  showDiff,
}: Pick<DetailProps, "issue" | "data" | "git" | "refresh" | "refreshGit"> & {
  branch?: string;
  showDiff: (request: DiffRequest) => void;
}) {
  const [linkMode, setLinkMode] = useState(false);
  const [error, setError] = useState("");
  const repo = git.find((r) => r.project === issue.project);
  const linked =
    repo?.refs.filter(
      (r) => r.keys.includes(issue.key) && !(r.type === "branch" && r.title === branch),
    ) ?? [];
  const other = repo?.refs.filter((r) => r.type === "commit" && !r.keys.includes(issue.key)) ?? [];
  async function link(sha: string, remove = false) {
    if (!sha) return;
    try {
      await api(data.workspace, "link", { key: issue.key, sha, remove });
      setLinkMode(false);
      setError("");
      await Promise.all([refresh(), refreshGit()]);
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <section className="development">
      <h3>
        Development
        {other.length > 0 && (
          <button
            className="text-button push"
            aria-expanded={linkMode}
            onClick={() => setLinkMode(!linkMode)}
          >
            <Link2 size={14} /> Link commit
          </button>
        )}
      </h3>
      {issue.source && (
        <a className="source-link" href={issue.source} target="_blank" rel="noreferrer">
          GitHub #{issue.source.split("/").at(-1)} <ArrowUpRight size={14} />
        </a>
      )}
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
      {error && <p role="alert">{error}</p>}
      <div className="branch-line">
        <GitBranch size={16} />
        <div className="grow">
          {branch ? "T3 branch" : "Suggested branch"}
          <code>{branch ?? branchName(issue)}</code>
        </div>
        <CopyButton
          label={branch ? "Copy T3 branch" : "Copy suggested branch"}
          text={branch ?? branchName(issue)}
        />
      </div>
      {repo?.error && <p role="alert">{repo.error}</p>}
      {linked.map((r) => (
        <div key={r.type + r.title + r.id} className="git-ref">
          {r.type === "commit" ? <GitCommitHorizontal size={16} /> : <GitBranch size={16} />}
          <div className="grow">
            <code title={r.id}>{r.id.slice(0, 7)}</code> {r.title}
          </div>
          <button
            className="text-button push"
            onClick={() => showDiff({ key: issue.key, type: r.type, id: r.id, title: r.title })}
          >
            View diff
          </button>
          {r.type === "commit" && !r.title.toUpperCase().includes(issue.key) && (
            <button className="icon" onClick={() => link(r.id, true)} aria-label="Unlink commit">
              <X />
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

const isAgent = (event: Event) =>
  event.actor.startsWith("AI · ") || event.actor === "T3 Code" || event.kind === "claimed";
type Filter = "All" | "Comments" | "AI";
function Activity({
  events,
  name,
  filter,
  change,
}: {
  events?: Event[];
  name: string;
  filter: Filter;
  change: (filter: Filter) => void;
}) {
  const visible = events
    ?.filter((e) => (filter === "AI" ? isAgent(e) : filter === "Comments" ? e.kind === "comment" : true))
    .reverse();
  return (
    <section className="activity" aria-label="Issue activity">
      <div className="activity-heading">
        <h3>Activity</h3>
        <div className="activity-filters">
          {(["All", "Comments", "AI"] as const).map((f) => (
            <button key={f} aria-pressed={filter === f} onClick={() => change(f)}>
              {f}
            </button>
          ))}
        </div>
      </div>
      {visible?.length === 0 && (
        <p className="helper">{filter === "AI" ? "No agent updates yet." : "No comments yet."}</p>
      )}
      {visible?.map((event) => (
        <div key={event.id} className={`event ${event.kind}`}>
          {isAgent(event) ? (
            <Avatar who="AI" />
          ) : event.actor === "You" ? (
            <Avatar who="Me" />
          ) : (
            <span className="event-icon">
              {event.kind === "git" ? <GitBranch size={14} /> : <CirclePlus size={14} />}
            </span>
          )}
          <div className="grow">
            <div className="byline">
              <strong>{event.actor === "You" ? name : event.actor}</strong>
              <time dateTime={event.time}>{timestamp(event.time)}</time>
            </div>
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
    </section>
  );
}

const DiffViewer = lazy(() => import("./diff"));

export function IssueDetail(props: DetailProps) {
  const { issue, data, refresh, refreshGit, close, update } = props;
  const [editing, setEditing] = useState<Issue>();
  const [detail, setDetail] = useState<Detail>();
  const [input, setInput] = useState("");
  const [posting, setPosting] = useState(false);
  const [diff, showDiff] = useState<DiffRequest>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const activity = useRef<HTMLDivElement>(null);
  const notice = useContext(Notice);
  const project = data.projects.find((p) => p.key === issue.project);
  const plan = data.plans?.find((p) => p.issue === issue.key);
  const agent = useSession(issue, data.workspace, refresh);
  const locked =
    issue.prStatus === "Publishing" || issue.prStatus === "Waiting" || issue.prStatus === "Resolving";
  const edit = () => setEditing(issue);

  useEffect(() => {
    let active = true;
    api<Detail>(data.workspace, `issue?key=${issue.key}`)
      .then((value) => {
        if (active) setDetail(value);
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [data, issue.key]);

  async function post() {
    if (!input.trim() || posting) return;
    setPosting(true);
    try {
      setDetail(await api(data.workspace, "comment", { key: issue.key, body: input }));
      setInput("");
      if (filter === "AI") setFilter("All");
      setError("");
      requestAnimationFrame(() => activity.current?.scrollIntoView({ block: "start" }));
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPosting(false);
    }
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
      label={`${issue.key} · ${issue.title}`}
      close={close}
      title={
        <>
          <ProjectIcon logo={project?.logo} icon={project?.icon ?? "box"} />
          <span className="truncate">{project?.name}</span>
          <ChevronRight size={14} />
          <span className="detail-key">{issue.key}</span>
          <CopyButton text={location.href} label="Copy issue link" />
        </>
      }
      actions={
        <div className="issue-tools">
          <button className="text-button" disabled={locked} aria-label="Edit" onClick={edit}>
            <PenLine size={15} />
            <span>Edit</span>
          </button>
          <button
            className="text-button"
            disabled={locked}
            aria-label={issue.archived ? "Restore" : "Archive"}
            onClick={() => update(issue, { archived: !issue.archived })}
          >
            {issue.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
            <span>{issue.archived ? "Restore" : "Archive"}</span>
          </button>
        </div>
      }
    >
      <div className="issue-scroll">
        <div className="issue-overview">
          {(issue.example || issue.archived || plan) && (
            <div className="issue-flags">
              {plan && (
                <a href={`#/${data.workspace}/home/plan-${plan.id}`}>
                  Original {plan.kind.toLowerCase()} <ArrowUpRight size={13} />
                </a>
              )}
              {issue.example && <span>Example issue</span>}
              {issue.archived && <span>Archived</span>}
            </div>
          )}
          <h1 data-focus tabIndex={-1}>
            {issue.title}
          </h1>
          <Resolution
            issue={issue}
            data={data}
            agent={agent}
            events={detail?.events}
            update={update}
            open={props.open}
          />
          {diff && (
            <Suspense fallback={<p role="status">Loading viewer…</p>}>
              <DiffViewer
                request={diff}
                workspace={data.workspace}
                events={detail?.events ?? []}
                close={() => showDiff(undefined)}
                post={async (body) => {
                  setDetail(await api(data.workspace, "comment", { key: issue.key, body }));
                  await refresh();
                }}
              />
            </Suspense>
          )}
          <Review
            showDiff={showDiff}
            issue={issue}
            workspace={data.workspace}
            refresh={refresh}
            refreshGit={refreshGit}
          />
          <section className="description">
            <h3>Description</h3>
            {issue.description ? (
              <div className="prose">
                <Suspense fallback={issue.description}>
                  <Markdown>{issue.description}</Markdown>
                </Suspense>
              </div>
            ) : (
              <button disabled={locked} className="text-button" onClick={edit}>
                Add description…
              </button>
            )}
          </section>
        </div>
        <div ref={activity} className="activity-wrap">
          <Activity events={detail?.events} name={data.name} filter={filter} change={setFilter} />
        </div>
      </div>
      <div className="issue-side">
        <Properties {...props} edit={edit} locked={locked} />
        <Relationships {...props} />
        <Development {...props} branch={agent.info?.branch} showDiff={showDiff} />
        <div className="issue-dates">
          <span>
            Created <time dateTime={issue.created}>{timestamp(issue.created)}</time>
          </span>
          <span>
            Updated <time dateTime={issue.updated}>{timestamp(issue.updated)}</time>
          </span>
        </div>
      </div>
      <div className="comment-area">
        {error && <p role="alert">{error}</p>}
        <div className="comment-box">
          <Avatar who="Me" />
          <textarea
            placeholder="Add a comment…"
            aria-label="Comment"
            rows={1}
            maxLength={20000}
            readOnly={posting}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                post();
              }
            }}
          />
          <kbd>⌘ ↵</kbd>
          <button
            className="primary"
            title="Post comment (⌘ Enter)"
            aria-label="Post comment"
            onClick={post}
            disabled={!input.trim() || posting}
          >
            <Send />
          </button>
        </div>
        {(agent.info || issue.sessionStatus) && (
          <p className="comment-hint">Comments stay on this issue. Message the agent in T3 Code.</p>
        )}
      </div>
    </Modal>
  );
}
