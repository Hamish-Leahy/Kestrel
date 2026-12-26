import {
  Activity,
  CalendarDays,
  ChevronDown,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Link2,
  Network,
  PanelRight,
  PenLine,
  SearchX,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { GitRef, Project, Repository, State } from "../shared/model";
import { Dropdown } from "./dropdown";
import { GitSearch, GitToolbar, RepoStatus } from "./git-controls";
import { CopyButton, ProjectIcon, timestamp } from "./ui";
import { Worktrees } from "./worktree-explorer";
import "./git.css";

type Props = {
  data: State;
  git: Repository[];
  busy: boolean;
  refresh: () => void;
  edit: (project: Project) => void;
  open: (key: string) => void;
};

const types = ["All", "Commits", "Branches", "Linked"] as const;
type Filter = (typeof types)[number];
type Selection = { query: string; filter: Filter; day?: string };
const all: Selection = { query: "", filter: "All" };

export default function GitActivity({ data, git, busy, refresh, edit, open }: Props) {
  const [trees, setTrees] = useState(false);
  const [key, setKey] = useState("");
  const [selection, setSelection] = useState(all);
  const [lookup, setLookup] = useState<GitRef>();
  const connected = data.projects.filter((p) => p.path);
  const project = data.projects.find((p) => p.key === key);
  const selected = trees && !project?.path ? connected[0] : project;
  function showMap(project: string, ref?: GitRef) {
    setKey(project);
    setLookup(ref);
    setTrees(true);
  }
  const navigation = (
    <>
      <div className="git-tabs">
        <button aria-pressed={!trees} onClick={() => setTrees(false)}>
          <Activity size={17} />
          Activity
        </button>
        <button
          aria-pressed={trees}
          onClick={() => {
            if (!trees) showMap(key);
          }}
        >
          <Network size={17} />
          Worktrees
        </button>
      </div>
      {(trees ? connected : data.projects).length > 0 && (
        <Dropdown
          aria-label="Repository"
          icon={
            selected ? (
              <ProjectIcon logo={selected.logo} icon={selected.icon} />
            ) : (
              <FolderGit2 size={16} />
            )
          }
          value={selected?.key ?? ""}
          onChange={(e) => {
            setKey(e.target.value);
            setLookup(undefined);
          }}
        >
          {!trees && <option value="">All repositories</option>}
          {(trees ? connected : data.projects).map((p) => (
            <option key={p.key} value={p.key}>
              {p.name}
            </option>
          ))}
        </Dropdown>
      )}
    </>
  );
  return (
    <section className="git-view" aria-label="Git activity">
      {trees && selected ? (
        <Worktrees
          key={JSON.stringify([selected.key, selected.path])}
          workspace={data.workspace}
          project={selected}
          repo={git.find((r) => r.project === selected.key)}
          lookup={lookup}
          edit={() => edit(selected)}
          open={open}
          activity={(sha) => {
            setKey(selected.key);
            setSelection(sha ? { filter: "Commits", query: sha } : all);
            setTrees(false);
          }}
          refreshGit={refresh}
        >
          {navigation}
        </Worktrees>
      ) : (
        <>
          <GitToolbar refresh={refresh} busy={busy}>
            {navigation}
          </GitToolbar>
          {!connected.length || (selected && !selected.path) ? (
            <div className="git-placeholder">
              <FolderGit2 />
              <h2>No repository connected</h2>
              <p>Choose a local Git folder to explore its branches, commits and worktrees.</p>
              <button className="control" onClick={() => edit(selected ?? data.projects[0])}>
                Connect repository
              </button>
            </div>
          ) : (
            <ActivityFeed
              git={git}
              projects={data.projects}
              project={selected}
              busy={busy}
              edit={edit}
              open={open}
              showMap={showMap}
              selection={selection}
              select={setSelection}
            />
          )}
        </>
      )}
    </section>
  );
}

type Repo = { project: Project; repo: Repository };
type FeedProps = Pick<Props, "git" | "busy" | "edit" | "open"> & {
  projects: Project[];
  project?: Project;
  showMap: (project: string, ref?: GitRef) => void;
  selection: Selection;
  select: (selection: Selection) => void;
};

const shortDay = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short" });
const longDay = new Intl.DateTimeFormat("en-AU", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});
const clock = new Intl.DateTimeFormat("en-AU", { hour: "numeric", minute: "2-digit" });

function activityDay(time: number) {
  return Number.isFinite(time) ? longDay.format(time) : "Unknown date";
}

function ActivityFeed({
  git,
  projects,
  project,
  busy,
  edit,
  open,
  showMap,
  selection,
  select,
}: FeedProps) {
  const [overview, setOverview] = useState(false);
  const [limit, setLimit] = useState(60);
  const { query, filter, day } = selection;
  const repos = useMemo(
    () =>
      git.flatMap((repo) => {
        const p = projects.find((p) => p.key === repo.project);
        return p?.path && (!project || project.key === p.key) ? [{ project: p, repo }] : [];
      }),
    [git, projects, project],
  );
  const scoped = useMemo(
    () =>
      repos
        .flatMap((source) =>
          source.repo.refs.map((ref) => {
            const time = Date.parse(ref.date);
            return { ref, source, time, date: activityDay(time) };
          }),
        )
        .sort((a, b) => (b.time || 0) - (a.time || 0)),
    [repos],
  );
  const needle = query.trim().toLowerCase();
  const matches = scoped.filter(
    ({ ref, source, date }) =>
      (filter === "All" ||
        (filter === "Branches" && ref.type === "branch") ||
        (filter === "Commits" && ref.type === "commit") ||
        (filter === "Linked" && ref.keys.length)) &&
      (!day || date === day) &&
      (!needle ||
        [ref.id, ref.title, ref.author, source.project.name, ...ref.keys]
          .join(" ")
          .toLowerCase()
          .includes(needle)),
  );
  const groups = new Map<string, typeof matches>();
  for (const item of matches.slice(0, limit)) {
    const { date } = item;
    const group = groups.get(date);
    if (group) group.push(item);
    else groups.set(date, [item]);
  }
  const today = longDay.format(new Date());
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const filtered = !!needle || !!day || filter !== "All";
  function update(next: Selection) {
    setOverview(false);
    select(next);
    setLimit(60);
  }
  return (
    <div className="git-activity" data-overview={overview}>
      <div className="git-tools">
        <GitSearch
          label="Search Git"
          value={query}
          change={(query) => update({ ...selection, query })}
        />
        <fieldset className="segments" aria-label="Ref type">
          {types.map((type) => (
            <button
              key={type}
              aria-pressed={filter === type}
              onClick={() => update({ ...selection, filter: type })}
            >
              {type === "Linked" && <Link2 />}
              {type}
            </button>
          ))}
        </fieldset>
        <button
          className="control git-toggle"
          aria-label="Repository overview"
          title="Repository overview"
          aria-pressed={overview}
          onClick={() => setOverview(!overview)}
        >
          <PanelRight />
        </button>
      </div>
      <div className="git-feed" key={JSON.stringify([project?.key, selection])}>
        {filtered && (
          <div className="git-results">
            {day && (
              <button onClick={() => update({ ...selection, day: undefined })}>
                <CalendarDays size={14} />
                {day}
                <X size={13} />
              </button>
            )}
            <span role="status">
              {matches.length} result{matches.length === 1 ? "" : "s"}
            </span>
            <button className="git-link push" onClick={() => update(all)}>
              Clear filters
            </button>
          </div>
        )}
        {repos.map(
          ({ project, repo }) =>
            repo.error && (
              <div className="git-alert" role="alert" key={project.key}>
                <b>{project.name}</b> {repo.error}
                <button className="git-link" onClick={() => edit(project)}>
                  Edit repository
                </button>
              </div>
            ),
        )}
        {[...groups].map(([date, items]) => (
          <section key={date} className="git-day">
            <h3>{date === today ? "Today" : date === longDay.format(yesterday) ? "Yesterday" : date}</h3>
            {items.map(({ ref, time, source }) => (
              <FeedRow
                key={JSON.stringify([ref.project, ref.type, ref.id, ref.title])}
                entry={ref}
                time={time}
                source={source}
                selected={ref.id === needle}
                open={open}
                find={() => showMap(ref.project, ref)}
              />
            ))}
          </section>
        ))}
        {matches.length > limit && (
          <button className="control git-more" onClick={() => setLimit(limit + 60)}>
            Show more <ChevronDown />
          </button>
        )}
        {!matches.length &&
          (busy && !repos.length ? (
            <div className="git-placeholder" role="status">
              Reading Git activity…
            </div>
          ) : filtered || !repos.some(({ repo }) => repo.error) ? (
            <div className="git-placeholder">
              <SearchX />
              <h2>{filtered ? "No matching branches or commits" : "No Git activity yet"}</h2>
              {filtered ? (
                <p>Try a different date, author, branch, issue key or SHA.</p>
              ) : (
                <p>Refresh to check for new branches and commits.</p>
              )}
            </div>
          ) : null)}
      </div>
      <div className="git-summary">
        <CommitChart
          commits={scoped.filter(({ ref }) => ref.type === "commit")}
          day={day}
          choose={(day) => {
            update(day ? { ...all, day, filter: "Commits" } : all);
          }}
        />
        <section className="git-repos">
          <h3>
            Repositories <span>{repos.length}</span>
          </h3>
          {repos.map(({ repo, project: p }) => (
            <div className="git-repo" key={p.key}>
              <div>
                <ProjectIcon logo={p.logo} icon={p.icon} />
                <strong className="truncate" title={p.name}>
                  {p.name}
                </strong>
                <button
                  className="icon push"
                  aria-label="Edit repository"
                  title="Edit repository"
                  onClick={() => edit(p)}
                >
                  <PenLine />
                </button>
              </div>
              <div className="git-path">
                <bdi className="truncate" title={p.path ?? ""}>
                  {p.path}
                </bdi>
                {p.path && <CopyButton label="Copy path" text={p.path} />}
              </div>
              <div>
                <GitBranch size={15} />
                <span className="truncate" title={repo.branch}>
                  {repo.branch || "Unknown branch"}
                </span>
                <RepoStatus repo={repo} />
              </div>
              <button className="git-link" onClick={() => showMap(p.key)}>
                <Network size={14} />
                View worktree map
              </button>
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}

function FeedRow({
  entry,
  time,
  source,
  selected,
  open,
  find,
}: {
  entry: GitRef;
  time: number;
  source: Repo;
  selected: boolean;
  open: Props["open"];
  find: () => void;
}) {
  const [expanded, expand] = useState(selected);
  const { project, repo } = source;
  const branch = entry.type === "branch";
  const Icon = branch ? GitBranch : GitCommitHorizontal;
  return (
    <div className="git-entry" data-type={entry.type}>
      <span className="git-marker" title={branch ? "Branch" : "Commit"}>
        <Icon size={16} />
      </span>
      <div className="grow">
        <div className="git-entry-line">
          <button className="git-subject" aria-expanded={expanded} onClick={() => expand(!expanded)}>
            <span className={expanded ? "" : "truncate"}>{entry.title || "Untitled commit"}</span>
            <ChevronDown size={14} />
          </button>
          {branch && repo.branch === entry.title && <span className="git-current">Current</span>}
        </div>
        <div className="git-byline">
          <ProjectIcon logo={project.logo} icon={project.icon} />
          <span className="truncate">{project.name}</span>
          {entry.author && (
            <>
              <i />
              <span className="truncate">{entry.author}</span>
            </>
          )}
          <i />
          {Number.isFinite(time) ? (
            <time dateTime={entry.date} title={timestamp(entry.date)}>
              {clock.format(time)}
            </time>
          ) : (
            "Unknown time"
          )}
          {entry.keys.map((id) => (
            <button className="git-issue" key={id} onClick={() => open(id)}>
              {id}
            </button>
          ))}
        </div>
        {expanded && (
          <div className="git-detail">
            <code>{entry.id}</code>
            <div>
              {branch && <CopyButton label="Copy branch" showLabel text={entry.title} />}
              <button className="control" onClick={find}>
                <Network />
                Find on map
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="git-sha">
        <code>{entry.id.slice(0, 8)}</code>
        <CopyButton label="Copy SHA" text={entry.id} />
      </div>
    </div>
  );
}

function CommitChart({
  commits,
  day,
  choose,
}: {
  commits: { date: string }[];
  day?: string;
  choose: (day?: string) => void;
}) {
  const days = Array.from({ length: 14 }, (_, index) => {
    const d = new Date();
    d.setDate(d.getDate() + index - 13);
    return { label: shortDay.format(d), date: longDay.format(d), count: 0 };
  });
  for (const { date } of commits) {
    const item = days.find((item) => item.date === date);
    if (item) item.count++;
  }
  const total = days.reduce((n, d) => n + d.count, 0);
  const max = Math.max(1, ...days.map((d) => d.count));
  return (
    <section className="git-chart">
      <div>
        <h3>Commit activity</h3>
        <span>Last 14 days</span>
      </div>
      <strong>{total}</strong> {total === 1 ? "commit" : "commits"} in loaded history
      <fieldset className="git-bars" aria-label="Filter by commit date">
        {days.map(({ date, count }) => {
          const label = `${date} · ${count} commit${count === 1 ? "" : "s"}`;
          return (
            <button
              key={date}
              title={label}
              aria-label={label}
              aria-pressed={day === date}
              disabled={!count}
              onClick={() => choose(day === date ? undefined : date)}
            >
              <i style={{ height: `${(100 * count) / max}%` }} />
            </button>
          );
        })}
      </fieldset>
      <div>
        <span>{days[0].label}</span>
        <span>Today</span>
      </div>
    </section>
  );
}
