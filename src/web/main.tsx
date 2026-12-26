import { NewWorkspace } from "./management";
import "@fontsource-variable/inter";
import "./style.css";
import {
  Archive,
  Bell,
  Check,
  ChevronRight,
  ChevronsUpDown,
  CircleUserRound,
  ClipboardCheck,
  Coins,
  Ellipsis,
  FolderKanban,
  GitBranch,
  Layers3,
  PanelLeft,
  PanelLeftOpen,
  PlugZap,
  Plus,
  Search,
  Settings,
  Sparkles,
  UserRound,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Changes, Draft, Issue, Project, Repository, State, Workspace } from "../shared/model";
import { Editor, IssueDetail } from "./editor";
import { Tokens, UsagePeriod } from "./tokens";
import { Avatar, api, errorText, Name, Notice, Popup, ProjectIcon } from "./ui";
import { IssueViews } from "./views";
import { CommandMenu, GitActivity, Preferences, ProjectForm, Projects } from "./workspace";

const navigation = {
  reviews: { name: "Reviews", icon: ClipboardCheck },
  mine: { name: "My issues", icon: CircleUserRound },
  ai: { name: "AI queue", icon: Sparkles },
  issues: { name: "All issues", icon: Layers3 },
  projects: { name: "Projects", icon: FolderKanban },
  git: { name: "Git activity", icon: GitBranch },
  archive: { name: "Archive", icon: Archive },
  tokens: { name: "Tokens", icon: Coins },
};
type Page = keyof typeof navigation;
type Overlay =
  | { kind: "search" | "settings" | "mcp" | "workspace" }
  | { kind: "project"; project?: Project }
  | { kind: "create"; initial: Partial<Draft> };
const route = () => {
  const [, space, page, key] = location.hash.split("/");
  return {
    space: space || "hld",
    page: page || "issues",
    key,
  };
};
export const go = (space: Workspace, page = "issues", key = "") => {
  location.hash = `/${space}/${page}${key ? `/${key}` : ""}`;
};
function App() {
  const [{ space, page, key }, setRoute] = useState(route);
  const [data, setData] = useState<State>();
  const [git, setGit] = useState<Repository[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [offline, setOffline] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>();
  const [collapsed, collapse] = useState(localStorage.getItem("collapsed") === "1");
  const [mobile, showMobile] = useState(false);
  const [message, notify] = useState("");
  const [gitBusy, setGitBusy] = useState(false);
  const [inlineBusy, setInlineBusy] = useState(false);
  const [usageDays, setUsageDays] = useState(30);
  const lastRequest = useRef(0);
  const latestGit = useRef(0);
  const noticeTimer = useRef<number>(0);
  const notice = useCallback((text: string) => {
    notify(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => notify(""), 3800);
  }, []);
  const refresh = useCallback(async () => {
    const n = ++lastRequest.current;
    try {
      const value = await api<State>(space, "state");
      if (!value.spaces.some((w) => w.id === space)) {
        go("hld");
        return;
      }
      if (n === lastRequest.current) {
        setData(value);
        setOffline(false);
      }
    } catch {
      if (n === lastRequest.current) setOffline(true);
    }
  }, [space]);
  const refreshGit = useCallback(async () => {
    const id = ++latestGit.current;
    setGitBusy(true);
    try {
      const value = await api<Repository[]>(space, "git");
      if (id === latestGit.current) setGit(value);
    } catch (error) {
      notice(errorText(error));
    } finally {
      if (id === latestGit.current) setGitBusy(false);
    }
  }, [notice, space]);
  useEffect(() => {
    function change() {
      setRoute(route());
      showMobile(false);
      setOverlay(undefined);
    }
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    setGit([]);
    void api(space, "sessions", {}).catch(() => {});
    refresh();
    refreshGit();
  }, [refresh, refreshGit, space]);
  useEffect(() => {
    let active = true;
    async function poll() {
      if (document.hidden) return;
      try {
        const result = await api<{ revision: number }>(space, "revision");
        if (active && (offline || data?.revision !== result.revision)) await refresh();
      } catch {
        if (active) setOffline(true);
      }
    }
    const interval = setInterval(poll, 2500);
    const gitInterval = setInterval(() => {
      if (!document.hidden && data?.projects.some((p) => p.path)) refreshGit();
    }, 30000);
    function check() {
      poll();
      void api(space, "sessions", {}).catch(() => {});
    }
    window.addEventListener("focus", check);
    return () => {
      active = false;
      clearInterval(interval);
      clearInterval(gitInterval);
      window.removeEventListener("focus", check);
    };
  }, [data, refresh, refreshGit, space, offline]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    function apply() {
      const theme = data?.options.theme;
      document.documentElement.dataset.theme =
        theme === "System" ? (media.matches ? "Dark" : "Light") : theme;
      document.documentElement.dataset.accent = data?.options.accent;
    }
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [data?.options]);
  const project = data?.projects.find((p) => p.key === page);
  const current = Object.hasOwn(navigation, page) ? (page as Page) : "issues";
  const spaces = Object.fromEntries((data?.spaces ?? []).map((w) => [w.id, w.name]));
  const currentSpace = data?.spaces?.find((w) => w.id === space);
  const spaceName = currentSpace?.name ?? space;
  const title = project?.name ?? navigation[current].name;
  const active = data?.issues.filter((i) => !i.archived) ?? [];
  const filtered = (data?.issues ?? []).filter((i) => {
    if (current === "archive") return i.archived;
    if (i.archived) return false;
    if (project) return i.project === project.key;
    if (current === "reviews") return i.status === "In review" && !!i.reviewer;
    if (current === "mine") return i.assignee === "Me";
    if (current === "ai") return i.assignee === "AI" && !["Done", "Canceled"].includes(i.status);
    return true;
  });
  const selected = key ? data?.issues.find((i) => i.key === key) : undefined;
  useEffect(() => {
    document.title = `${data?.alerts?.length ? `(${data.alerts.length}) ` : ""}${selected ? `${selected.key} ${selected.title}` : title} · ${spaceName} · Kestrel`;
  }, [selected, title, spaceName, data?.alerts?.length]);
  const newIssue = useCallback(
    (initial: Partial<Draft> = {}) =>
      !data?.projects.length
        ? setOverlay({ kind: "project" })
        : setOverlay({
            kind: "create",
            initial: {
              project: project?.key,
              status: data?.options.defaultStatus,
              priority: data?.options.defaultPriority,
              description: data?.options.template,
              labels: data?.options.defaultLabels
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
              assignee:
                current === "ai" ? "AI" : current === "mine" ? "Me" : data?.options.defaultAssignee,
              ...initial,
            },
          }),
    [project, current, data],
  );
  const close = () => setOverlay(undefined);
  const openIssue = (id: string) => {
    close();
    go(space, page, id);
  };
  const editProject = (p?: Project) => setOverlay({ kind: "project", project: p });
  const preferences = (mcp = false) => setOverlay({ kind: mcp ? "mcp" : "settings" });
  const search = () => setOverlay({ kind: "search" });
  useEffect(() => {
    function shortcuts(e: KeyboardEvent) {
      if (e.defaultPrevented || e.altKey || overlay || document.querySelector(".popup")) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setOverlay({ kind: "search" });
        return;
      }
      if (
        e.ctrlKey ||
        e.metaKey ||
        key ||
        (e.target as Element)?.closest("input,textarea,select,[contenteditable]")
      )
        return;
      if (e.key.toLowerCase() === "c") {
        e.preventDefault();
        newIssue();
      }
      if (e.key === "/") {
        e.preventDefault();
        setOverlay({ kind: "search" });
      }
      if (e.key === "Escape") showMobile(false);
    }
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [key, overlay, newIssue]);
  async function update(issue: Issue, changes: Changes) {
    if (inlineBusy) return;
    setInlineBusy(true);
    try {
      await api(space, "update", { key: issue.key, version: issue.version, changes });
      if (changes.assignee === "AI" && issue.assignee !== "AI" && data?.options.autoStart)
        notice(`Assigned ${issue.key} to AI`);
      if ("archived" in changes) notice(changes.archived ? "Issue archived" : "Issue restored");
    } catch (error) {
      notice(errorText(error));
    } finally {
      await refresh();
      setInlineBusy(false);
    }
  }
  if (!data || data.workspace !== space)
    return (
      <div className="splash">
        <img width={50} src="/kestrel.svg" alt="Kestrel" />
        {offline ? "Waiting for the local server…" : "Opening workspace…"}
      </div>
    );
  function navButton(id: Page) {
    const { icon: Icon, name } = navigation[id];
    const count =
      id === "reviews"
        ? active.filter((i) => i.status === "In review" && !!i.reviewer).length
        : id === "ai"
          ? active.filter((i) => i.assignee === "AI" && !["Done", "Canceled"].includes(i.status)).length
          : undefined;
    return (
      <button
        key={id}
        onClick={() => {
          go(space, id);
          showMobile(false);
        }}
        className={`navitem ${page === id ? "active" : ""}`}
      >
        <Icon />
        {name}
        {!!count && <span className="badge push">{count}</span>}
      </button>
    );
  }
  const newProject = () => editProject();
  const issuePage = current !== "projects" && current !== "git" && current !== "tokens";
  const mobileToggle = (
    <button aria-label="Open sidebar" className="icon mobile-toggle" onClick={() => showMobile(true)}>
      <PanelLeftOpen />
    </button>
  );
  return (
    <Name.Provider value={data.name}>
      <Notice.Provider value={notice}>
        <div className={`app ${collapsed ? "collapsed " : ""}${mobile ? "mobile-open" : ""}`}>
          {mobile && (
            <button
              aria-label="Dismiss navigation"
              className="scrim"
              onClick={() => showMobile(false)}
            />
          )}
          <aside>
            <div className="brand">
              <img src="/kestrel.svg" alt="" />
              Kestrel
              <button
                aria-label="Collapse sidebar"
                className="icon push"
                onClick={() => {
                  if (innerWidth <= 780) showMobile(false);
                  else {
                    collapse(true);
                    localStorage.setItem("collapsed", "1");
                  }
                }}
              >
                <PanelLeft />
              </button>
            </div>
            <Popup
              label="Switch workspace"
              trigger={
                <>
                  <span className={`workspace-icon ${space}`}>
                    {currentSpace?.logo ? (
                      <img className="workspace-logo" src={currentSpace.logo} alt="" />
                    ) : space === "hld" ? (
                      <span className="monogram">
                        <i />
                        <i />
                        <i />
                      </span>
                    ) : (
                      <UserRound size={15} />
                    )}
                  </span>
                  <span className="truncate">{spaces[space]}</span>
                  <ChevronsUpDown size={15} className="push muted" />
                </>
              }
              className="switcher"
            >
              {(hide) => (
                <>
                  <div className="workspace-head">
                    Workspaces
                    <button
                      className="icon push"
                      title="New workspace"
                      aria-label="New workspace"
                      onClick={() => {
                        hide();
                        setOverlay({ kind: "workspace" });
                      }}
                    >
                      <Plus />
                    </button>
                  </div>
                  {(Object.keys(spaces) as Workspace[]).map((id) => (
                    <button
                      key={id}
                      onClick={() => {
                        hide();
                        go(id);
                      }}
                    >
                      {spaces[id]}
                      {id === space && <Check size={16} className="push" />}
                    </button>
                  ))}
                </>
              )}
            </Popup>
            <nav>
              <button className="navitem" onClick={search}>
                <Search />
                Search
                <span className="push shortcut">
                  <kbd>⌘</kbd>
                  <kbd>K</kbd>
                </span>
              </button>
              {navButton("mine")}
              {navButton("ai")}
              {navButton("reviews")}
              <div className="navhead">Workspace</div>
              {navButton("issues")}
              {navButton("projects")}
              {navButton("git")}
              {navButton("archive")}
              <div className="navhead">
                Projects
                <button className="icon push" aria-label="New project" onClick={newProject}>
                  <Plus />
                </button>
              </div>
              {data.projects.slice(0, showAll ? undefined : data.options.sidebarLimit).map((p) => (
                <button
                  className={`navitem project-link ${page === p.key ? "active" : ""}`}
                  key={p.key}
                  onClick={() => {
                    go(space, p.key);
                    showMobile(false);
                  }}
                >
                  <ProjectIcon logo={p.logo} icon={p.icon} />
                  <span className="truncate">{p.name}</span>
                </button>
              ))}
              {data.projects.length > data.options.sidebarLimit && (
                <button className="navitem more-projects" onClick={() => setShowAll(!showAll)}>
                  {showAll ? "Show fewer" : `Show all ${data.projects.length} projects`}
                </button>
              )}
            </nav>
            <div className="aside-bottom">
              {navButton("tokens")}
              <button className="navitem" onClick={() => preferences(true)}>
                <PlugZap />
                MCP server
                <span className={`local push ${offline ? "red" : ""}`}>
                  <i />
                  {offline ? "Offline" : "Local"}
                </span>
              </button>
              <button className="navitem" onClick={() => preferences()}>
                <Settings />
                Settings
              </button>
            </div>
            <button className="profile" onClick={() => preferences()}>
              <Avatar who="Me" />
              <span className="truncate">{data.name}</span>
              <Ellipsis className="push" size={17} />
            </button>
          </aside>
          <main>
            {offline && (
              <div role="alert" className="offline">
                Reconnecting to Kestrel…
              </div>
            )}
            <div className="main-header">
              {mobileToggle}
              {collapsed && (
                <button
                  aria-label="Expand sidebar"
                  className="icon expand"
                  onClick={() => {
                    collapse(false);
                    localStorage.setItem("collapsed", "0");
                  }}
                >
                  <PanelLeftOpen />
                </button>
              )}
              {project && <ProjectIcon logo={project.logo} icon={project.icon} />}
              <h1>{title}</h1>
              {issuePage && <span className="total">{filtered.length}</span>}
              {project && (
                <button
                  className="icon"
                  aria-label="Project settings"
                  onClick={() => editProject(project)}
                >
                  <Settings />
                </button>
              )}
              <div className="push" />
              {data.alerts?.length > 0 && (
                <Popup
                  label="Notifications"
                  align="right"
                  className="control notifications"
                  trigger={
                    <>
                      <Bell />
                      {data.alerts.length}
                    </>
                  }
                >
                  {(hide) => (
                    <>
                      <small>Reviewer notifications</small>
                      {data.alerts.map((a) => (
                        <button
                          key={a.id}
                          onClick={async () => {
                            hide();
                            await api(space, "read-alert", { id: a.id });
                            go(a.workspace, "reviews", a.key);
                            refresh();
                          }}
                        >
                          {a.message}
                        </button>
                      ))}
                    </>
                  )}
                </Popup>
              )}
              {current === "tokens" ? (
                <UsagePeriod days={usageDays} setDays={setUsageDays} />
              ) : current === "projects" ? (
                <button className="primary" onClick={newProject}>
                  <Plus />
                  New project
                </button>
              ) : current === "git" ? (
                <button className="control" onClick={() => go(space, "projects")}>
                  Manage repositories
                  <ChevronRight />
                </button>
              ) : (
                current !== "archive" && (
                  <button className="primary" onClick={() => newIssue()}>
                    <Plus />
                    New issue<kbd>C</kbd>
                  </button>
                )
              )}
            </div>
            {current === "tokens" ? (
              <Tokens
                key={space}
                data={data}
                days={usageDays}
                open={openIssue}
                manage={() => go(space, "projects")}
              />
            ) : current === "projects" ? (
              <Projects
                complete={async () => {
                  await refresh();
                  refreshGit();
                }}
                data={data}
                git={git}
                edit={editProject}
                open={(p) => go(space, p)}
              />
            ) : current === "git" ? (
              <GitActivity
                data={data}
                git={git}
                refresh={refreshGit}
                busy={gitBusy}
                open={openIssue}
                edit={editProject}
              />
            ) : (
              <IssueViews
                key={space + page + String(data.options.compact) + String(data.options.hideDone)}
                issues={filtered}
                data={data}
                git={git}
                page={page}
                open={openIssue}
                create={newIssue}
                update={update}
              />
            )}
          </main>
          {key &&
            !overlay &&
            (selected ? (
              <IssueDetail
                key={selected.key}
                issue={selected}
                data={data}
                git={git}
                refresh={refresh}
                refreshGit={refreshGit}
                close={() => go(space, page)}
                open={openIssue}
                create={newIssue}
                update={update}
              />
            ) : (
              <div className="missing">
                Issue unavailable{" "}
                <button className="control" onClick={() => go(space, page)}>
                  Back
                </button>
              </div>
            ))}
          {overlay?.kind === "workspace" && (
            <NewWorkspace
              data={data}
              close={close}
              open={(id) => {
                close();
                go(id);
              }}
            />
          )}
          {overlay?.kind === "create" && (
            <Editor
              data={data}
              initial={overlay.initial}
              close={close}
              complete={async (i) => {
                await refresh();
                openIssue(i.key);
              }}
            />
          )}
          {overlay?.kind === "project" && (
            <ProjectForm
              key={overlay.project?.key}
              project={overlay.project}
              data={data}
              close={close}
              complete={async () => {
                await refresh();
                refreshGit();
                if (overlay.project && page === overlay.project.key) go(space, "projects");
                close();
              }}
            />
          )}
          {overlay?.kind === "search" && (
            <CommandMenu
              data={data}
              open={openIssue}
              create={() => newIssue()}
              close={close}
              project={(p) => {
                close();
                go(space, p);
              }}
            />
          )}
          {(overlay?.kind === "settings" || overlay?.kind === "mcp") && (
            <Preferences data={data} mcp={overlay.kind === "mcp"} refresh={refresh} close={close} />
          )}
          {message && (
            <div role="status" className="toast">
              {message}
            </div>
          )}
        </div>
      </Notice.Provider>
    </Name.Provider>
  );
}
const root = document.querySelector("#root");
if (root) createRoot(root).render(<App />);
