import {
  Archive,
  ArchiveRestore,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Columns3,
  CornerDownRight,
  GitBranch,
  GripVertical,
  List,
  ListFilter,
  LockKeyhole,
  MessageSquare,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  assignees,
  type Changes,
  closed,
  type Draft,
  type Issue,
  priorities,
  type Repository,
  type State,
  type Status,
  statuses,
} from "../shared/model";
import { Dropdown } from "./dropdown";
import { useIssueSelection } from "./issue-selection";
import {
  AgentStatus,
  Avatar,
  Choice,
  Empty,
  Label,
  Popup,
  PriorityIcon,
  ProjectIcon,
  prettyDate,
  StatusIcon,
} from "./ui";

type Props = {
  data: State;
  issues: Issue[];
  page: string;
  git: Repository[];
  open: (key: string) => void;
  create: (initial?: Partial<Draft>) => void;
  update: (i: Issue, v: Changes) => void;
  refresh: () => Promise<void>;
  archiveDone: (issues: Issue[]) => void;
};
type Group = "Status" | "Priority" | "Project" | "Assignee" | "None";
type Sort = "Priority" | "Updated" | "Due date" | "Title" | "Created";
const viewGroups: Group[] = ["Status", "Priority", "Project", "Assignee", "None"];
const sortOptions: Sort[] = ["Created", "Updated", "Priority", "Due date", "Title"];
type Field = "project" | "assignee" | "status" | "priority" | "label";
const labels: Record<Field, string> = {
  status: "Status",
  priority: "Priority",
  assignee: "Assignee",
  project: "Project",
  label: "Label",
};

export function IssueViews({
  issues,
  data,
  page,
  git,
  open,
  create,
  update,
  refresh,
  archiveDone,
}: Props) {
  const archive = page === "archive";
  const [board, setBoard] = useState(
    !archive && localStorage.getItem(`view-${data.workspace}`) === "board",
  );
  const [group, setGroup] = useState<Group>("Status");
  const [sort, setSort] = useState<Sort>("Created");
  const [filters, setFilters] = useState<Partial<Record<Field, string>>>({});
  const [hideDone, setHideDone] = useState(!archive && data.options.hideDone);
  const [compact, setCompact] = useState(data.options.compact);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [drag, setDrag] = useState("");
  const [over, setOver] = useState("");
  const [field, setField] = useState<Field>();
  const projects = data.projects;
  const project = (id: string) => projects.find((p) => p.key === id);
  const options = {
    status: statuses,
    priority: priorities,
    assignee: assignees,
    project: projects.map((p) => p.key),
    label: [...new Set(issues.flatMap((i) => i.labels))].sort(),
  };
  const applied = Object.entries(filters) as [Field, string][];
  const filtered = issues.filter(
    (i) =>
      (!hideDone || !closed(i)) &&
      applied.every(([f, v]) => (f === "label" ? i.labels.includes(v) : i[f] === v)),
  );
  const sorted = [...filtered].sort((a, b) => {
    if (sort === "Priority") return priorities.indexOf(a.priority) - priorities.indexOf(b.priority);
    if (sort === "Title") return a.title.localeCompare(b.title);
    if (sort === "Due date") return (a.due ?? "9999").localeCompare(b.due ?? "9999");
    if (sort === "Updated") return b.updated.localeCompare(a.updated);
    return b.created.localeCompare(a.created) || a.key.localeCompare(b.key);
  });
  const activeGroup = board ? "Status" : group;
  const selection = useIssueSelection(sorted, data.workspace, archive, refresh);
  const selectable = page === "issues" || archive;
  const keys: readonly string[] =
    activeGroup === "Status"
      ? statuses
      : activeGroup === "Priority"
        ? priorities
        : activeGroup === "Project"
          ? options.project
          : activeGroup === "Assignee"
            ? assignees
            : ["All issues"];
  const groups = keys
    .map((value) => {
      const items = sorted.filter(
        (i) =>
          activeGroup === "None" || i[activeGroup.toLowerCase() as Exclude<Field, "label">] === value,
      );
      const icon =
        activeGroup === "Status" ? (
          <StatusIcon key={value} value={value as Status} />
        ) : activeGroup === "Priority" ? (
          <PriorityIcon key={value} value={value as Issue["priority"]} />
        ) : activeGroup === "Project" ? (
          <ProjectIcon key={value} logo={project(value)?.logo} icon={project(value)?.icon ?? "box"} />
        ) : activeGroup === "Assignee" ? (
          <Avatar key={value} who={value as Issue["assignee"]} />
        ) : null;
      const title = activeGroup === "Project" ? project(value)?.name : value;
      return { value, items, icon, title };
    })
    .filter(
      (g) => g.items.length || (board && (!hideDone || (g.value !== "Done" && g.value !== "Canceled"))),
    );
  function setMode(value: boolean) {
    setBoard(value);
    localStorage.setItem(`view-${data.workspace}`, value ? "board" : "list");
  }
  function removeFilter(f: Field) {
    const next = { ...filters };
    delete next[f];
    setFilters(next);
  }
  const refs = git.flatMap((r) => r.refs);
  function row(i: Issue) {
    const checkbox = selectable && selection.checkbox([i], `Select ${i.key}`);
    const linked = refs.filter((r) => r.keys.includes(i.key));
    const blocked =
      !!i.blockedBy && data.issues.some((item) => item.key === i.blockedBy && !closed(item));
    const session =
      i.sessionStatus === "Waiting for input"
        ? i.sessionStatus
        : i.prStatus === "Waiting"
          ? "Merge pending"
          : i.prStatus ||
            (blocked && i.jobStatus === "Queued" ? "Blocked" : i.sessionStatus || i.jobStatus) ||
            (i.agent && "MCP claimed");
    const meta = (
      <>
        {i.assignee === "AI" && session && (
          <AgentStatus state={session} title={i.jobError || i.prMessage || i.agent || i.reviewer} />
        )}
        {blocked && session !== "Blocked" && <LockKeyhole size={14} className="danger-text" />}
        {i.parent && <CornerDownRight size={14} />}
        {linked.length > 0 && (
          <span title="Linked Git activity">
            <GitBranch />
            {linked.length}
          </span>
        )}
        {i.comments > 0 && (
          <span title="Comments">
            <MessageSquare />
            {i.comments}
          </span>
        )}
      </>
    );
    const pill = data.options.showLabels && i.labels.length > 0 && (
      <div className="pills" title={i.labels.join(", ")}>
        <Label text={i.labels[0]} />
        {i.labels.length > 1 && <small>+{i.labels.length - 1}</small>}
      </div>
    );
    const due = i.due ? (
      <span
        title={`Due ${i.due}`}
        className={`due ${!closed(i) && new Date(`${i.due}T23:59:59`) < new Date() ? "late" : ""}`}
      >
        <CalendarDays />
        {prettyDate(i.due)}
      </span>
    ) : null;
    const trigger = (
      name: string,
      button: ReactNode,
      children: (hide: () => void) => ReactNode,
      className: string,
    ) => (
      <Popup label={`${name} for ${i.key}`} trigger={button} className={className}>
        {children}
      </Popup>
    );
    const priority = trigger(
      "Priority",
      <PriorityIcon value={i.priority} />,
      (hide) => (
        <>
          <small>Priority</small>
          {priorities.map((p) => (
            <Choice
              key={p}
              active={p === i.priority}
              onClick={() => {
                update(i, { priority: p });
                hide();
              }}
            >
              <PriorityIcon value={p} />
              {p}
            </Choice>
          ))}
        </>
      ),
      "quick priority-button",
    );
    const person = trigger(
      "Assignee",
      <Avatar who={i.assignee} />,
      (hide) => (
        <>
          <small>Assignee</small>
          {assignees.map((a) => (
            <Choice
              key={a}
              active={a === i.assignee}
              onClick={() => {
                update(i, { assignee: a });
                hide();
              }}
            >
              <Avatar who={a} />
              {a === "Me" ? data.name : a}
            </Choice>
          ))}
        </>
      ),
      "quick avatar-button",
    );
    const status = trigger(
      "Status",
      <StatusIcon value={i.status} />,
      (hide) => (
        <>
          <small>Status</small>
          {statuses.map((s) => (
            <Choice
              key={s}
              active={s === i.status}
              onClick={() => {
                update(i, { status: s });
                hide();
              }}
            >
              <StatusIcon value={s} />
              {s}
            </Choice>
          ))}
        </>
      ),
      "quick status-button",
    );
    const titleButton = (
      <button className="issue-title" onClick={() => open(i.key)}>
        <span>{i.title}</span>
        {meta}
      </button>
    );
    const projectItem = (
      <span className="issue-project">
        <ProjectIcon logo={project(i.project)?.logo} icon={project(i.project)?.icon ?? "box"} />
        <span className="truncate">{project(i.project)?.name}</span>
      </span>
    );
    const id = (
      <button onClick={() => open(i.key)} className="key">
        {i.key}
      </button>
    );
    if (board)
      return (
        <article
          key={i.key}
          className={`card ${drag === i.key ? "dragging" : ""}`}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData("text/plain", i.key);
            setDrag(i.key);
          }}
          onDragEnd={() => {
            setDrag("");
            setOver("");
          }}
        >
          <div className="card-top">
            {checkbox}
            {priority}
            {id}
            <GripVertical className="push muted" size={15} />
          </div>
          {titleButton}
          <div className="card-tags">
            {pill}
            {due}
          </div>
          <div className="card-bottom">
            {projectItem}
            <div className="push" />
            {status}
            {person}
          </div>
        </article>
      );
    return (
      <div className="issue-row" key={i.key}>
        {checkbox}
        {priority}
        {id}
        {activeGroup !== "Status" && status}
        {titleButton}
        <div className="row-details">
          {pill}
          {data.options.showProject && page !== i.project && projectItem}
          {due}
          {person}
          {archive && (
            <button
              className="icon"
              onClick={() => update(i, { archived: false })}
              aria-label={`Restore ${i.key}`}
            >
              <ArchiveRestore />
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="toolbar">
        {!archive && (
          <div className="segments">
            <button aria-pressed={!board} onClick={() => setMode(false)}>
              <List />
              List
            </button>
            <button aria-pressed={board} onClick={() => setMode(true)}>
              <Columns3 />
              Board
            </button>
          </div>
        )}
        {archive && (
          <div className="caption">
            <Archive size={16} />
            Archived issues
          </div>
        )}
        <div className="push" />
        <Popup
          label="Filter"
          align="right"
          className={`control filter ${applied.length ? "selected" : ""}`}
          trigger={
            <>
              <ListFilter />
              Filter{applied.length > 0 ? ` ${applied.length}` : ""}
            </>
          }
        >
          {(hide) => (
            <>
              {field ? (
                <>
                  <button onClick={() => setField(undefined)}>‹ All filters</button>
                  <small>{labels[field]}</small>
                  {options[field].map((opt) => (
                    <Choice
                      key={opt}
                      active={filters[field] === opt}
                      onClick={() => {
                        if (filters[field] === opt) removeFilter(field);
                        else setFilters({ ...filters, [field]: opt });
                        setField(undefined);
                        hide();
                      }}
                    >
                      {field === "project" ? project(opt)?.name : opt}
                    </Choice>
                  ))}
                  {!options[field].length && <small>No labels yet</small>}
                </>
              ) : (
                <>
                  <small>Filter by</small>
                  {(Object.keys(labels) as Field[]).map((f) => (
                    <button key={f} onClick={() => setField(f)}>
                      {labels[f]}
                      <ChevronRight className="push" size={14} />
                    </button>
                  ))}
                </>
              )}
            </>
          )}
        </Popup>
        <Popup
          label="Display"
          align="right"
          trigger={
            <>
              <SlidersHorizontal />
              Display
            </>
          }
        >
          {() => (
            <div className="display-settings">
              {!board && (
                <label>
                  Group by
                  <Dropdown
                    value={group}
                    onChange={(e) => {
                      setGroup(e.target.value as Group);
                      setCollapsed([]);
                    }}
                  >
                    {viewGroups.map((g) => (
                      <option key={g}>{g}</option>
                    ))}
                  </Dropdown>
                </label>
              )}
              <label>
                Sort by
                <Dropdown value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                  {sortOptions.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </Dropdown>
              </label>
              <label>
                <input type="checkbox" checked={hideDone} onChange={() => setHideDone(!hideDone)} />
                Hide completed
              </label>
              {!board && (
                <label>
                  <input type="checkbox" checked={compact} onChange={() => setCompact(!compact)} />
                  Compact rows
                </label>
              )}
            </div>
          )}
        </Popup>
      </div>
      {applied.length > 0 && (
        <div className="filter-strip">
          {applied.map(([f, v]) => (
            <button key={f} className="control" onClick={() => removeFilter(f)}>
              {labels[f]} · {v}
              <X />
            </button>
          ))}
          <button className="text-button" onClick={() => setFilters({})}>
            Clear all
          </button>
        </div>
      )}
      {page === "ai" && (
        <div className="info-line">
          {data.options.t3Enabled && data.options.autoStart
            ? "Assign an issue to AI to start T3 Code. Completed sessions move to In review."
            : "Agents can claim unblocked Todo issues assigned to AI. Examples are skipped."}
        </div>
      )}
      {selectable && selection.bar}
      {filtered.length || board ? (
        <div className={board ? "board" : `issue-list ${compact ? "compact" : ""}`}>
          {groups.map(({ value, items, icon, title }) => {
            const hidden = !board && collapsed.includes(value);
            const toggle = () =>
              setCollapsed(hidden ? collapsed.filter((v) => v !== value) : [...collapsed, value]);
            const add = () =>
              create(activeGroup === "None" ? {} : { [activeGroup.toLowerCase()]: value });
            return (
              <section
                aria-label={title}
                key={value}
                className={`group ${over === value ? "over" : ""}`}
                onDragOver={(e) => {
                  if (board && drag) {
                    e.preventDefault();
                    setOver(value);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const item = issues.find((i) => i.key === drag);
                  if (board && item && item.status !== value) update(item, { status: value as Status });
                  setDrag("");
                  setOver("");
                }}
              >
                <div className="group-head">
                  {selectable && items.length > 0 && selection.checkbox(items, `Select all in ${title}`)}
                  {!board && (
                    <button
                      className="icon collapse-group"
                      onClick={toggle}
                      aria-label={(hidden ? "Expand " : "Collapse ") + value}
                    >
                      {hidden ? <ChevronRight /> : <ChevronDown />}
                    </button>
                  )}
                  {icon}
                  <h3>{title}</h3>
                  <span>{items.length}</span>
                  {!archive && (
                    <button className="icon push" onClick={add} aria-label={`Add issue to ${title}`}>
                      <Plus />
                    </button>
                  )}
                  {page === "issues" &&
                    !selection.active &&
                    !board &&
                    activeGroup === "Status" &&
                    value === "Done" && (
                      <button
                        className="text-button"
                        aria-haspopup="dialog"
                        onClick={() => archiveDone(items)}
                      >
                        <Archive size={15} />
                        Archive all
                      </button>
                    )}
                </div>
                {!hidden && items.slice(0, limits[value] ?? 75).map(row)}
                {!hidden && items.length > (limits[value] ?? 75) && (
                  <button
                    className="load-more"
                    onClick={() => setLimits({ ...limits, [value]: (limits[value] ?? 75) + 75 })}
                  >
                    Show more · {items.length - (limits[value] ?? 75)} remaining
                  </button>
                )}
                {board && (
                  <button className="add-card" onClick={add}>
                    <Plus size={16} />
                    Add issue
                  </button>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <Empty
          title={
            applied.length || hideDone
              ? "No matching issues"
              : archive
                ? "Archive is empty"
                : "No issues yet"
          }
        >
          {applied.length || hideDone ? (
            <button
              className="control"
              onClick={() => {
                setFilters({});
                setHideDone(false);
              }}
            >
              Reset filters
            </button>
          ) : (
            !archive && (
              <button className="control" onClick={() => create()}>
                <Plus />
                New issue
              </button>
            )
          )}
        </Empty>
      )}
    </>
  );
}
