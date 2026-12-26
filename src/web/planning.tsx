import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  CircleDashed,
  CircleDot,
  CircleDotDashed,
  FolderKanban,
  GripVertical,
  List,
  ListFilter,
  Plus,
  Map as Roadmap,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { type ReactNode, useContext, useState } from "react";
import {
  closed,
  type Horizon,
  horizons,
  type Issue,
  type ItemType,
  issueStage,
  type Plan,
  type PlanDraft,
  type PlanKind,
  planDescription,
  planKinds,
  priorities,
  roadmapKinds,
  type State,
} from "../shared/model";
import { DocumentEditor } from "./documentation";
import { Dropdown } from "./dropdown";
import { collections, ItemTypes, KindIcon, kinds } from "./item-types";
import { ArchivedProjects } from "./management";
import { PlanAssignee, PlanReview } from "./plan-controls";
import {
  Avatar,
  api,
  CopyButton,
  Empty,
  errorText,
  Modal,
  Notice,
  PriorityIcon,
  ProjectIcon,
  prettyDate,
  StatusIcon,
  timestamp,
} from "./ui";
import { inWorkView, needsReview, type WorkView } from "./work";
import "./planning.css";

const lanes = {
  Now: { icon: CircleDot, hint: "In progress and in review" },
  Next: { icon: CircleDotDashed, hint: "Ready to pick up" },
  Later: { icon: CircleDashed, hint: "Ideas and backlog" },
};
const issueHorizon = (issue: Issue) =>
  issue.status === "Backlog" ? "Later" : issue.status === "Todo" ? "Next" : "Now";
const emptyViews = {
  mine: ["No work assigned to you", "Choose your name in the assignee menu on any item to see it here."],
  ai: [
    "AI queue is empty",
    "Assign an item to AI to add it here. Connected agents can pick up plans and documents through MCP.",
  ],
  reviews: [
    "All caught up",
    "AI drafts, generated documentation and issues ready for your review will appear here.",
  ],
  archive: ["Archive is empty", "Archived items and projects will appear here."],
};
export type HubView = "all" | "projects" | "roadmap" | "archive" | "issues";
type HubProps = {
  view: HubView;
  setView: (view: HubView) => void;
  workView?: WorkView;
  issueTools: ReactNode;
  collection?: PlanKind;
  project: string;
  filterProject: (key: string) => void;
  data: State;
  create: (initial: Partial<PlanDraft>) => void;
  createIssue: (project?: string) => void;
  openPlan: (plan: Plan) => void;
  openIssue: (key: string) => void;
  refresh: () => Promise<void>;
};

export function Home({
  data,
  create,
  createIssue,
  openPlan,
  openIssue,
  refresh,
  collection,
  workView,
  view,
  setView,
  issueTools,
  project,
  filterProject,
}: HubProps) {
  const roadmap = view === "roadmap";
  const archived = workView === "archive" || view === "archive";
  const home = !workView && !collection;
  const showProjects = archived && !collection;
  const [folded, fold] = useState<string[]>([]);
  const [limit, setLimit] = useState(60);
  const [query, search] = useState("");
  const [kind, filterKind] = useState<string>(collection ?? "");
  const isDocs = collection === "Documentation";
  const [drag, setDrag] = useState<Plan>();
  const [over, setOver] = useState<Horizon>();
  const notice = useContext(Notice);
  const projectOptions = showProjects ? [...data.projects, ...data.archivedProjects] : data.projects;
  const projects = new Map(projectOptions.map((p) => [p.key, p]));
  const term = query.trim().toLowerCase();
  const match = (key: string | null, fields: (string | null)[]) =>
    (!project || (key ?? "none") === project) &&
    (!term || [...fields, key, key && projects.get(key)?.name].join(" ").toLowerCase().includes(term));
  const archivedProjects = showProjects
    ? data.archivedProjects.flatMap((p) => {
        if (project && p.key !== project) return [];
        const items = data.archivedProjectItems.filter(
          (item) =>
            item.project === p.key &&
            (!kind || kind === item.kind || (kind === "Plans" && item.kind !== "Issue")) &&
            match(item.project, [item.key, item.kind, item.title]),
        );
        return items.length || (!kind && match(p.key, [p.name])) ? [{ project: p, items }] : [];
      })
    : [];
  const visibleItem = (item: Issue | Plan) =>
    workView ? inWorkView(item, workView) : item.archived === archived;
  const plans = data.plans.filter(
    (p) =>
      visibleItem(p) &&
      (!roadmap || p.kind !== "Documentation") &&
      (!kind || kind === "Plans" || p.kind === kind) &&
      match(p.project, [p.kind, p.title, p.description, p.criteria, p.issue]),
  );
  const issues =
    kind === "Plans" || kind === "Documentation"
      ? []
      : data.issues.filter(
          (i) =>
            visibleItem(i) &&
            (archived || !(roadmap || collection || data.options.hideDone) || !closed(i)) &&
            (!kind ||
              kind === "Issue" ||
              i.labels.some((l) => l.toLowerCase() === kind.toLowerCase())) &&
            match(i.project, [i.key, i.title, i.description, i.status, ...i.labels]),
        );
  const all = [...plans, ...issues].sort(
    (a, b) =>
      Number("key" in a && closed(a)) - Number("key" in b && closed(b)) ||
      b.updated.localeCompare(a.updated),
  );
  async function restore(entry: Issue | Plan) {
    try {
      const changes = { archived: false };
      if ("key" in entry)
        await api(data.workspace, "update", { key: entry.key, version: entry.version, changes });
      else await api(data.workspace, "update-plan", { id: entry.id, version: entry.version, changes });
      notice("Item restored");
    } catch (error) {
      notice(errorText(error));
    }
    await refresh();
  }
  function add(horizon?: Horizon, type?: PlanKind, target = project) {
    const key = data.projects.find((p) => p.key === target)?.key ?? null;
    if (!type && kind === "Issue") return createIssue(key ?? undefined);
    create({
      kind: type ?? planKinds.find((k) => k === kind),
      project: key,
      horizon,
    });
  }
  function projectName(key: string | null) {
    const p = key && projects.get(key);
    return (
      p && (
        <span className="plan-project">
          <ProjectIcon icon={p.icon} logo={p.logo} />
          <span className="truncate">{p.name}</span>
        </span>
      )
    );
  }
  function endDrag() {
    setDrag(undefined);
    setOver(undefined);
  }
  async function move(horizon: Horizon) {
    endDrag();
    if (!drag || drag.horizon === horizon) return;
    try {
      await api(data.workspace, "update-plan", {
        id: drag.id,
        version: drag.version,
        changes: { horizon },
      });
      notice(`Moved to ${horizon}`);
    } catch (error) {
      notice(errorText(error));
    }
    await refresh();
  }
  function planCard(p: Plan) {
    return (
      <button
        key={p.id}
        className="plan-card"
        onClick={() => openPlan(p)}
        draggable={!archived}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", p.title);
          setDrag(p);
        }}
        onDragEnd={endDrag}
      >
        <span className="plan-top">
          <KindIcon kind={p.kind} />
          {p.kind}
          {p.priority !== "None" && <PriorityIcon value={p.priority} />}
          {!archived && <GripVertical size={15} className="push grip" />}
        </span>
        <strong>{p.title}</strong>
        {p.description && <span className="plan-excerpt">{p.description.slice(0, 300)}</span>}
        <span className="plan-meta">
          {projectName(p.project)}
          {p.issue ? (
            <span className="plan-origin push">
              {p.issue}
              <ArrowUpRight size={13} />
            </span>
          ) : (
            <time className="push" title={timestamp(p.updated)} dateTime={p.updated}>
              {prettyDate(p.updated)}
            </time>
          )}
        </span>
      </button>
    );
  }
  function itemRow(entry: Plan | Issue) {
    const issue = "key" in entry;
    const type = issue ? "Issue" : entry.kind;
    const row = (
      <button
        className="home-row"
        key={issue ? entry.key : entry.id}
        onClick={() => (issue ? openIssue(entry.key) : openPlan(entry))}
      >
        <span className="home-type">
          {issue ? (
            <>
              <StatusIcon value={entry.status} />
              {entry.key}
            </>
          ) : (
            <>
              <KindIcon kind={entry.kind} />
              {type === "Documentation" ? "Doc" : type}
            </>
          )}
        </span>
        <span className="home-title">
          <strong className="truncate">{entry.title}</strong>
          {workView === "reviews" && !issue && <small className="truncate">{entry.reviewSource}</small>}
          {collection && entry.description && (
            <small className="truncate">
              {entry.description
                .replace(/[#*_`]/g, " ")
                .trim()
                .slice(0, 160)}
            </small>
          )}
        </span>
        <span className="home-project">{projectName(entry.project) || "—"}</span>
        <span className="home-state">
          {!archived && <Avatar who={entry.assignee} />}
          {issue
            ? entry.status
            : (entry.issue ??
              (archived
                ? "Archived"
                : needsReview(entry)
                  ? "In review"
                  : entry.assignee === "AI"
                    ? "Queued"
                    : entry.kind === "Documentation" || entry.kind === "Note"
                      ? "Saved"
                      : entry.horizon))}
        </span>
        <time dateTime={entry.updated} title={timestamp(entry.updated)}>
          {prettyDate(entry.updated)}
        </time>
      </button>
    );
    if (!archived || (!issue && entry.issue)) return row;
    return (
      <div className="restore-row" key={issue ? entry.key : entry.id}>
        {row}
        <button
          className="icon"
          aria-label={`Restore ${issue ? entry.key : entry.title}`}
          title="Restore"
          onClick={() => restore(entry)}
        >
          <ArchiveRestore />
        </button>
      </div>
    );
  }
  function groupedList() {
    const groups = new Map<string, (Issue | Plan)[]>();
    for (const p of data.projects) groups.set(p.key, []);
    groups.set("none", []);
    for (const item of all) groups.get(item.project ?? "none")?.push(item);
    const visible = [...groups].filter(
      ([key, items]) =>
        (!project || project === key) &&
        ((!term && !workView) || items.length) &&
        (kind !== "Issue" || key !== "none"),
    );
    if (!visible.length) return list();
    return (
      <div className="project-groups">
        {visible.map(([key, items]) => {
          const name = projects.get(key)?.name ?? "No project";
          const expanded = !folded.includes(key);
          return (
            <section key={key} aria-label={name}>
              <header>
                <button
                  className="group-toggle"
                  aria-expanded={expanded}
                  onClick={() => fold(expanded ? [...folded, key] : folded.filter((k) => k !== key))}
                >
                  <ChevronRight size={15} />
                  {projectName(key) || name}
                  <span className="badge">{items.length}</span>
                </button>
                {!archived && workView !== "reviews" && (
                  <button
                    className="icon push"
                    title={`Add to ${name}`}
                    aria-label={`Add to ${name}`}
                    onClick={() => add(undefined, collection, key)}
                  >
                    <Plus />
                  </button>
                )}
              </header>
              {expanded && items.slice(0, limit).map(itemRow)}
              {expanded && items.length > limit && (
                <button className="text-button" onClick={() => setLimit(limit + 60)}>
                  Show more
                </button>
              )}
            </section>
          );
        })}
      </div>
    );
  }
  function list() {
    if (!all.length && archivedProjects.length) return null;
    if (!all.length && workView && !term && !project && !kind) {
      const [title, hint] = emptyViews[workView];
      return (
        <Empty title={title}>
          <p>{hint}</p>
        </Empty>
      );
    }
    if (!all.length)
      return (
        <Empty
          title={
            term || project || (!collection && kind)
              ? "No matching items"
              : archived
                ? "No archived items yet"
                : isDocs
                  ? "Document your codebase"
                  : collection
                    ? `No ${Object.values(collections)
                        .find((c) => c.kind === collection)
                        ?.name.toLowerCase()} yet`
                    : "Your workspace is ready"
          }
        >
          {term || project || (!collection && kind) ? (
            <button
              className="control"
              onClick={() => {
                search("");
                filterProject("");
                filterKind(collection ?? "");
              }}
            >
              Clear filters
            </button>
          ) : (
            !archived && (
              <>
                <p>
                  {isDocs
                    ? "Write in Markdown or generate a guide from a connected Git repository."
                    : collection
                      ? kinds[collection].hint
                      : "Capture your first idea or add an issue to get started."}
                </p>
                {collection && (
                  <small>
                    Choose New item or press <kbd>N</kbd> to get started.
                  </small>
                )}
              </>
            )
          )}
        </Empty>
      );
    return (
      <div className="home-list">
        <div className="home-head">
          <span>Item</span>
          <span>Title</span>
          <span>Project</span>
          <span>Status</span>
          <span>Updated</span>
        </div>
        {all.slice(0, limit).map(itemRow)}
        {all.length > limit && (
          <button className="control" onClick={() => setLimit(limit + 60)}>
            Show more
          </button>
        )}
      </div>
    );
  }
  const tabs = (
    <div className="hub-tabs">
      <button aria-pressed={view === "all"} onClick={() => setView("all")}>
        <List />
        {collection ? "All" : "All items"}
      </button>
      <button aria-pressed={view === "projects"} onClick={() => setView("projects")}>
        <FolderKanban />
        By project
      </button>
      {home && (
        <button
          aria-pressed={roadmap}
          onClick={() => {
            setView("roadmap");
            if (kind === "Documentation") filterKind("");
          }}
        >
          <Roadmap /> Roadmap
        </button>
      )}
      {workView ? (
        <button aria-pressed={view === "issues"} onClick={() => setView("issues")}>
          <CircleDot /> Issues
        </button>
      ) : (
        <button aria-pressed={archived} onClick={() => setView("archive")}>
          <Archive /> Archived
        </button>
      )}
    </div>
  );
  if (view === "issues")
    return (
      <>
        <div className="work-issue-tabs">{tabs}</div>
        {issueTools}
      </>
    );
  return (
    <div className="hub-scroll">
      <div className="hub-inner">
        {home && (
          <section className="hub-intro" aria-label="Quick capture">
            <div className="hub-landscape" />
            <h2>What should we build next?</h2>
            <p>Plan features, track issues and prepare AI briefs. All on this Mac.</p>
            <div className="hub-capture">
              <button
                aria-label="New issue"
                onClick={() => createIssue(project && project !== "none" ? project : undefined)}
              >
                <CircleDot className="kind-icon kind-Issue" size={16} />
                Issue
              </button>
              {planKinds.map((k) => (
                <button
                  key={k}
                  aria-label={k === "Documentation" ? "New document" : `New ${k.toLowerCase()}`}
                  onClick={() => add(undefined, k)}
                >
                  <KindIcon kind={k} />
                  {k === "Documentation" ? "Doc" : k}
                </button>
              ))}
            </div>
          </section>
        )}
        <div className="hub-bar">
          {tabs}
          <div className="hub-filters">
            <div className="hub-search">
              <Search size={15} />
              <input
                type="text"
                aria-label={
                  roadmap ? "Search roadmap" : collection ? "Search collection" : "Search all items"
                }
                placeholder="Search…"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              {query && (
                <button aria-label="Clear search" onClick={() => search("")}>
                  <X size={14} />
                </button>
              )}
            </div>
            {!collection && (
              <Dropdown
                aria-label="Filter by type"
                value={kind}
                icon={<ListFilter size={15} />}
                onChange={(e) => filterKind(e.target.value)}
              >
                <option value="">All types</option>
                <option value="Plans">Plans only</option>
                <option value="Issue">Issues only</option>
                {(roadmap ? roadmapKinds : planKinds).map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </Dropdown>
            )}
            <Dropdown
              aria-label="Filter by project"
              value={project}
              onChange={(e) => filterProject(e.target.value)}
            >
              <option value="">All projects</option>
              <option value="none">No project</option>
              {(workView === "archive" ? projectOptions : data.projects).map((p) => (
                <option key={p.key} value={p.key}>
                  {p.name}
                </option>
              ))}
            </Dropdown>
          </div>
        </div>
        {view === "projects" ? (
          groupedList()
        ) : !roadmap ? (
          list()
        ) : (
          <div className="hub-lanes">
            {horizons.map((horizon) => {
              const group = plans.filter((p) => p.horizon === horizon);
              const tickets = issues.filter((i) => issueHorizon(i) === horizon);
              const count = group.length + tickets.length;
              const { icon: Icon, hint } = lanes[horizon];
              return (
                <section
                  key={horizon}
                  className={`hub-lane lane-${horizon}${over === horizon ? " drag-over" : ""}`}
                  aria-label={horizon}
                  onDragOver={(e) => {
                    if (drag) {
                      e.preventDefault();
                      setOver(horizon);
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(undefined);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    void move(horizon);
                  }}
                >
                  <header>
                    <h3>
                      <Icon size={17} />
                      {horizon}
                      <span>{count}</span>
                    </h3>
                    <button
                      className="icon push"
                      aria-label={`Add to ${horizon}`}
                      onClick={() => add(horizon)}
                    >
                      <Plus />
                    </button>
                  </header>
                  {group.map(planCard)}
                  {tickets.map((i) => (
                    <button
                      className="plan-card roadmap-issue"
                      key={i.key}
                      onClick={() => openIssue(i.key)}
                    >
                      <span className="plan-top">
                        <StatusIcon value={i.status} />
                        {i.key}
                        <span className="push">{i.status}</span>
                      </span>
                      <strong>{i.title}</strong>
                      <span className="plan-meta">
                        {projectName(i.project)}
                        <span className="push" />
                        {i.priority !== "None" && <PriorityIcon value={i.priority} />}
                        <Avatar who={i.assignee} />
                      </span>
                    </button>
                  ))}
                  {!count && (
                    <button className="hub-empty" onClick={() => add(horizon)}>
                      <Plus size={18} />
                      {term || project || kind ? "No matching items" : hint}
                    </button>
                  )}
                </section>
              );
            })}
          </div>
        )}
        {!!archivedProjects.length && (
          <ArchivedProjects
            data={data}
            projects={archivedProjects}
            refresh={refresh}
            expanded={!!(term || project || kind)}
          />
        )}
      </div>
    </div>
  );
}

export type PlanEditorProps = {
  data: State;
  initial?: Partial<PlanDraft>;
  existing?: Plan;
  choose?: (type: ItemType, draft: PlanDraft, edited: boolean, generated?: boolean) => void;
  generated?: boolean;
  initialDirty?: boolean;
  close: () => void;
  refresh: () => Promise<void>;
  openIssue: (key: string) => void;
};
export function PlanEditor(props: PlanEditorProps) {
  if ((props.existing ?? props.initial)?.kind === "Documentation") {
    return <DocumentEditor {...props} />;
  }
  return <PlanningEditor {...props} />;
}
function PlanningEditor({
  data,
  initial,
  existing,
  close,
  refresh,
  openIssue,
  choose,
  initialDirty,
}: PlanEditorProps) {
  // Keep the version the user opened, even if a background refresh brings in later edits.
  const [original] = useState(existing);
  const [draft, setDraft] = useState<PlanDraft>(() => {
    const p = original ?? initial;
    return {
      title: p?.title ?? "",
      assignee: p?.assignee ?? "Me",
      kind: p?.kind ?? "Idea",
      description: p?.description ?? "",
      criteria: p?.criteria ?? "",
      priority: p?.priority ?? "None",
      project: p?.project ?? null,
      horizon: p?.horizon ?? "Later",
    };
  });
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [target, setTarget] = useState(original?.project ?? "");
  const notice = useContext(Notice);
  const dirty = original
    ? Object.entries(draft).some(([key, value]) => original[key as keyof PlanDraft] !== value)
    : !!(initialDirty || draft.title.trim() || draft.description.trim() || draft.criteria.trim());
  const archived = !!original?.archived;
  const stale = original && existing?.version !== original.version;
  const kind = draft.kind;
  const change = (patch: Partial<PlanDraft>) => {
    setDraft({ ...draft, ...patch });
    fail("");
    setDiscard(false);
  };
  const project = data.projects.find((p) => p.key === draft.project);
  const brief = [
    `# ${kind} — ${draft.title.trim()}`,
    [
      project && `Project: ${project.name} (${project.key})`,
      `Horizon: ${draft.horizon}`,
      draft.priority !== "None" && `Priority: ${draft.priority}`,
    ]
      .filter(Boolean)
      .join(" · "),
    planDescription(draft).trim(),
    kinds[kind].prompt,
    "List any assumptions or questions. Wait for approval before making changes.",
  ]
    .filter(Boolean)
    .join("\n\n");

  function dismiss() {
    if (busy) return;
    if (confirm) {
      setConfirm(false);
      fail("");
      return;
    }
    if (dirty) setDiscard(true);
    else close();
  }

  async function save(action: "save" | "archive" | "promote") {
    if (busy || stale || discard || !draft.title.trim()) return;
    setBusy(true);
    fail("");
    try {
      if (action === "promote" && original) {
        const { issue } = await api<{ issue: Issue }>(data.workspace, "promote-plan", {
          id: original.id,
          version: original.version,
          project: target,
        });
        await refresh();
        openIssue(issue.key);
        notice(`Created ${issue.key} · Unassigned`);
        return;
      }
      const plan = original
        ? await api<Plan>(data.workspace, "update-plan", {
            id: original.id,
            version: original.version,
            changes: action === "archive" ? { archived: !archived } : draft,
          })
        : await api<Plan>(data.workspace, "create-plan", draft);
      await refresh();
      close();
      notice(
        plan.archived
          ? "Plan archived"
          : `${plan.kind} ${archived ? "restored to" : "saved to"} ${plan.horizon}`,
      );
    } catch (err) {
      fail(errorText(err));
      setBusy(false);
    }
  }
  function projectOptions() {
    return data.projects.map((p) => (
      <option key={p.key} value={p.key}>
        {p.name}
      </option>
    ));
  }
  return (
    <Modal
      kind={original ? "plan-editor" : "plan-editor new-item-editor"}
      close={dismiss}
      title={
        <>
          <KindIcon kind={kind} />
          {confirm
            ? "Turn into issue"
            : `${archived ? "Archived" : original ? "Edit" : "New"} ${kind.toLowerCase()}`}
        </>
      }
      actions={
        original &&
        !confirm &&
        !original.issue && (
          <button
            className="text-button push"
            disabled={busy || dirty || stale}
            title={dirty ? "Save your changes first" : undefined}
            onClick={() => save("archive")}
          >
            {archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
            {archived ? "Restore" : "Archive"}
          </button>
        )
      }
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
        ) : confirm ? (
          <>
            <button className="text-button push" disabled={busy} onClick={dismiss}>
              Back
            </button>
            <button
              className="primary"
              disabled={!target || busy || stale}
              onClick={() => save("promote")}
            >
              Create issue
              <ArrowRight />
            </button>
          </>
        ) : archived ? (
          <>
            <button className="control push" onClick={close}>
              Close
            </button>
            {original?.issue && (
              <button className="primary" onClick={() => openIssue(original.issue as string)}>
                Open {original.issue}
                <ArrowUpRight />
              </button>
            )}
          </>
        ) : (
          <>
            {original && (
              <button
                className="control"
                disabled={busy || dirty || stale}
                title={dirty ? "Save your changes first" : undefined}
                onClick={() => {
                  fail("");
                  setConfirm(true);
                }}
              >
                Turn into issue
                <ArrowRight />
              </button>
            )}
            <button className="text-button push" disabled={busy} onClick={dismiss}>
              Cancel
            </button>
            <button
              className="primary"
              disabled={busy || stale || !draft.title.trim() || (!!original && !dirty)}
              onClick={() => save("save")}
            >
              {original ? "Save changes" : `Save ${kind.toLowerCase()}`}
              <kbd>⌘ ↵</kbd>
            </button>
          </>
        )
      }
    >
      {original?.reviewSource && !archived && !confirm && (
        <PlanReview
          plan={original}
          workspace={data.workspace}
          disabled={!!(dirty || stale || busy || discard)}
          close={close}
          refresh={refresh}
        />
      )}
      {confirm ? (
        <div className="promote-plan">
          <h2>{draft.title}</h2>
          <label>
            Project
            <Dropdown
              aria-label="Issue project"
              value={target}
              disabled={!!original?.project}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">Choose a project…</option>
              {projectOptions()}
            </Dropdown>
          </label>
          {!data.projects.length && <p>Create a project in Projects to continue.</p>}
          <p>
            Kestrel will create an unassigned <strong>{issueStage[draft.horizon]}</strong> issue with the
            description, acceptance criteria and priority, then link the original in Archive. No AI
            session will start.
          </p>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!archived && dirty) void save("save");
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !archived && dirty) {
              e.preventDefault();
              void save("save");
            }
          }}
        >
          <ItemTypes
            value={kind}
            hasProjects={!!data.projects.length}
            editing={!!original}
            disabled={archived || busy || discard}
            choose={(type) => {
              if (choose) choose(type, draft, dirty);
              else if (type !== "Issue") change({ kind: type });
            }}
          />
          <input
            data-focus
            className="title-field"
            aria-label="Plan title"
            placeholder={`${kind} title`}
            maxLength={240}
            value={draft.title}
            readOnly={archived}
            onChange={(e) => change({ title: e.target.value })}
          />
          <label>
            Description
            <textarea
              rows={4}
              maxLength={40000}
              placeholder={kinds[kind].hint}
              value={draft.description}
              readOnly={archived}
              onChange={(e) => change({ description: e.target.value })}
            />
          </label>
          <label>
            Acceptance criteria
            <textarea
              rows={2}
              maxLength={8000}
              placeholder="How will you know it’s done?"
              value={draft.criteria}
              readOnly={archived}
              onChange={(e) => change({ criteria: e.target.value })}
            />
          </label>
          <div className="plan-fields">
            <label>
              Project
              <Dropdown
                aria-label="Project"
                disabled={archived}
                value={draft.project ?? ""}
                onChange={(e) => change({ project: e.target.value || null })}
              >
                <option value="">No project</option>
                {projectOptions()}
              </Dropdown>
            </label>
            <label>
              Horizon
              <Dropdown
                aria-label="Horizon"
                disabled={archived}
                value={draft.horizon}
                onChange={(e) => change({ horizon: e.target.value as Horizon })}
              >
                {horizons.map((h) => (
                  <option key={h}>{h}</option>
                ))}
              </Dropdown>
            </label>
            <label>
              Priority
              <Dropdown
                aria-label="Priority"
                disabled={archived}
                value={draft.priority}
                onChange={(e) => change({ priority: e.target.value as PlanDraft["priority"] })}
              >
                {priorities.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </Dropdown>
            </label>
            <PlanAssignee
              value={draft.assignee}
              disabled={archived}
              change={(assignee) => change({ assignee })}
            />
          </div>
          {!archived && draft.assignee === "AI" && !original?.reviewSource && (
            <p className="helper">
              Adding this item to AI queue makes it available to connected agents. It won't start a T3
              session.
            </p>
          )}
        </form>
      )}
      {!confirm && draft.title.trim() && (
        <details className="plan-brief">
          <summary>
            <Sparkles size={15} />
            AI brief <small>Prepared locally</small>
            <ChevronRight className="push" size={15} />
          </summary>
          <pre>{brief}</pre>
          <CopyButton text={brief} showLabel label="Copy AI brief" />
        </details>
      )}
      {stale && (
        <p role="alert">
          This plan changed elsewhere. Copy any edits, then reopen it to see the latest version.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
