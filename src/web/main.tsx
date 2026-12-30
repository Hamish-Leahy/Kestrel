import { defaultWorkspace } from "../shared/model";
import { NewWorkspace } from "./management";
import "@fontsource-variable/inter";
import "./style.css";
import {
  Archive,
  Check,
  ChevronRight,
  ChevronsUpDown,
  CircleUserRound,
  ClipboardCheck,
  Coins,
  Factory,
  FolderKanban,
  GitBranch,
  House,
  Layers3,
  PanelLeft,
  PanelLeftOpen,
  Pencil,
  PlugZap,
  Plus,
  Search,
  Settings,
  Sparkles,
  UserRound,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  Changes,
  Draft,
  Issue,
  ItemType,
  Plan,
  PlanDraft,
  Project,
  Repository,
  State,
  Workspace,
} from "../shared/model";
import { desktopEnabled } from "./desktop";
import { FactoryView } from "./factory";
import { IssueDetail } from "./issue";
import { collections } from "./item-types";
import { CreateItem, NewItem } from "./new-item";
import { Notifications } from "./notifications";
import { Onboarding } from "./onboarding";
import { Home, type HubView, PlanEditor } from "./planning";
import { Profile, type SettingsTab } from "./settings";
import { Tokens, UsagePeriod } from "./tokens";
import {
  Avatar,
  api,
  desktopSession,
  errorText,
  Modal,
  Name,
  Notice,
  type NoticeOptions,
  type NoticeUndo,
  Popup,
  ProjectIcon,
  timestamp,
} from "./ui";
import { IssueViews } from "./views";
import { inWorkView } from "./work";
import {
  CommandMenu,
  Preferences,
  ProjectForm,
  Projects,
  GitActivity as StandardGitActivity,
} from "./workspace";

const GitActivity =
  import.meta.env.MODE === "git-preview" ? lazy(() => import("./git-activity")) : StandardGitActivity;

const navigation = {
  home: { name: "Home", icon: House },
  ...collections,
  reviews: { name: "AI review", icon: ClipboardCheck },
  mine: { name: "My work", icon: CircleUserRound },
  ai: { name: "AI queue", icon: Sparkles },
  factory: { name: "Factory", icon: Factory },
  issues: { name: "All issues", icon: Layers3 },
  projects: { name: "Projects", icon: FolderKanban },
  git: { name: "Git activity", icon: GitBranch },
  archive: { name: "Archive", icon: Archive },
  tokens: { name: "Tokens", icon: Coins },
};
type Page = keyof typeof navigation;
type Overlay =
  | { kind: "search" | "profile" | "mcp" | "workspace" }
  | { kind: "settings"; tab?: SettingsTab }
  | { kind: "archiveDone"; issues: Issue[] }
  | { kind: "project"; project?: Project }
  | { kind: "plan"; initial: Partial<PlanDraft> }
  | { kind: "create"; initial: Partial<Draft> };
const route = () => {
  const [, space, page, key, alertId] = location.hash.split("/");
  return {
    space: space || defaultWorkspace,
    page: !page || page === "hub" ? "home" : page,
    key,
    alertId: Number(alertId),
  };
};
export const go = (space: Workspace, page = "home", key = "") => {
  location.hash = `/${space}/${page}${key ? `/${key}` : ""}`;
};
function App() {
  const [{ space, page, key, alertId }, setRoute] = useState(route);
  const [data, setData] = useState<State>();
  const [git, setGit] = useState<Repository[]>([]);
  const [hubTab, selectTab] = useState<{ scope: string; view: HubView }>();
  const [showAll, setShowAll] = useState(false);
  const [projectFilters, setProjectFilters] = useState<Record<string, string>>({});
  const [offline, setOffline] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>();
  const [collapsed, collapse] = useState(localStorage.getItem("collapsed") === "1");
  const [mobile, showMobile] = useState(false);
  const [toast, setToast] = useState<{ message: string; undo?: NoticeUndo }>();
  const [gitBusy, setGitBusy] = useState(false);
  const [inlineBusy, setInlineBusy] = useState(false);
  const [usageDays, setUsageDays] = useState(30);
  const lastRequest = useRef(0);
  const latestGit = useRef(0);
  const noticeTimer = useRef<number>(0);
  const notice = useCallback((text: string, options?: NoticeOptions) => {
    setToast({ message: text, undo: options?.undo });
    clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setToast(undefined), options?.undo ? 10_000 : 3800);
  }, []);
  const refresh = useCallback(async () => {
    const n = ++lastRequest.current;
    try {
      const value = await api<State>(space, "state");
      if (!value.spaces.some((w) => w.id === space)) {
        go(defaultWorkspace);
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
  const refreshGit = useCallback(
    async (force = false) => {
      const id = ++latestGit.current;
      setGitBusy(true);
      try {
        const value = await api<Repository[]>(space, force === true ? "git?refresh=1" : "git");
        if (id === latestGit.current) setGit(value);
      } catch (error) {
        notice(errorText(error));
      } finally {
        if (id === latestGit.current) setGitBusy(false);
      }
    },
    [notice, space],
  );
  const undoBatch = useCallback(
    async (undo: NoticeUndo) => {
      setToast(undefined);
      clearTimeout(noticeTimer.current);
      try {
        await api(space, "issue-batch", undo);
        notice(
          undo.action === "archive"
            ? undo.issues.length === 1
              ? "Issue archived"
              : `${undo.issues.length} issues archived`
            : undo.issues.length === 1
              ? "Issue restored"
              : `${undo.issues.length} issues restored`,
        );
      } catch (error) {
        notice(errorText(error));
      }
      await refresh();
    },
    [notice, refresh, space],
  );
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
      if (document.hidden && !desktopEnabled()) return;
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
    document.addEventListener("visibilitychange", poll);
    return () => {
      active = false;
      clearInterval(interval);
      clearInterval(gitInterval);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", poll);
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
  const workView =
    current === "mine" || current === "ai" || current === "reviews" || current === "archive"
      ? current
      : undefined;
  const filtered = (data?.issues ?? []).filter((i) =>
    workView ? inWorkView(i, workView) : !i.archived && (!project || i.project === project.key),
  );
  const selected = key ? data?.issues.find((i) => i.key === key) : undefined;
  const selectedPlan = key?.startsWith("plan-")
    ? data?.plans.find((p) => `plan-${p.id}` === key)
    : undefined;
  useEffect(() => {
    // Notification links from the app, browser and macOS share the same one-time read action.
    if (!alertId || data?.workspace !== space || !key) return;
    history.replaceState(null, "", `#/${space}/${page}/${key}`);
    setRoute(route());
    if (!data.alerts.some((a) => a.id === alertId && a.key === key && a.workspace === space)) return;
    void api(space, "read-alert", { id: alertId })
      .then(() => {
        if (route().space === space) return refresh();
      })
      .catch(() => notice("Couldn't mark the notification as read"));
  }, [alertId, data, key, page, space, refresh, notice]);
  useEffect(() => {
    document.title = `${data?.alerts?.length ? `(${data.alerts.length}) ` : ""}${selected ? `${selected.key} ${selected.title}` : (selectedPlan?.title ?? title)} · ${spaceName} · Kestrel`;
  }, [selected, selectedPlan, title, spaceName, data?.alerts?.length]);
  const collection = Object.hasOwn(collections, current)
    ? collections[current as keyof typeof collections].kind
    : undefined;
  const scopeKey = `${space}/${page}`;
  const tab = hubTab?.scope === scopeKey ? hubTab.view : "all";
  const filter = tab === "issues" ? "" : projectFilters[scopeKey];
  const scope =
    filter === "none" ||
    data?.projects.some((p) => p.key === filter) ||
    (current === "archive" && data?.archivedProjects.some((p) => p.key === filter))
      ? filter
      : "";
  const initialProject =
    project?.key ??
    data?.projects.find((p) => p.key === scope)?.key ??
    (!scope && space === defaultWorkspace
      ? data?.projects.find((p) => p.key === "PER")?.key
      : undefined);
  const issuePage = current === "issues" || tab === "issues";
  const defaultType =
    collection ??
    (issuePage || current === "factory" ? "Issue" : (data?.options.lastItemType ?? "Idea"));
  const remember = useCallback(
    (type: ItemType) => {
      if (data?.options.lastItemType === type) return;
      setData((old) => old && { ...old, options: { ...old.options, lastItemType: type } });
      void api(space, "item-type", { type }).catch(() => {
        notice("Couldn’t save the default item type");
        void refresh();
      });
    },
    [data?.options.lastItemType, space, notice, refresh],
  );
  const issueDefaults = useCallback(
    (): Partial<Draft> => ({
      project: initialProject,
      status: data?.options.defaultStatus,
      priority: data?.options.defaultPriority,
      description: data?.options.template,
      labels: data?.options.defaultLabels
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      assignee: current === "ai" ? "AI" : current === "mine" ? "Me" : data?.options.defaultAssignee,
    }),
    [initialProject, current, data],
  );
  const newIssue = useCallback(
    (initial: Partial<Draft> = {}) => {
      remember("Issue");
      if (!data?.projects.length) return setOverlay({ kind: "project" });
      setOverlay({
        kind: "create",
        initial: {
          ...issueDefaults(),
          ...initial,
        },
      });
    },
    [issueDefaults, data, remember],
  );
  const close = () => setOverlay(undefined);
  const newPlan = useCallback(
    (initial: Partial<PlanDraft> = {}) => {
      remember(initial.kind ?? "Idea");
      setOverlay({
        kind: "plan",
        initial: { project: initialProject, assignee: current === "ai" ? "AI" : "Me", ...initial },
      });
    },
    [initialProject, current, remember],
  );
  const newItem = useCallback(
    (type: ItemType) => {
      if (type === "Issue") newIssue();
      else newPlan({ kind: type });
    },
    [newIssue, newPlan],
  );
  const openPlan = (plan: Plan) => {
    close();
    go(space, workView || collection === plan.kind ? page : "home", `plan-${plan.id}`);
  };
  const openIssue = (id: string) => {
    close();
    go(space, page, id);
  };
  const editProject = (p?: Project) => setOverlay({ kind: "project", project: p });
  const search = () => setOverlay({ kind: "search" });
  useEffect(() => {
    function shortcuts(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.altKey ||
        overlay ||
        selectedPlan ||
        document.querySelector(".popup, dialog[open]")
      )
        return;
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
      if (e.key.toLowerCase() === "n") {
        e.preventDefault();
        newItem(defaultType);
      }
      if (e.key === "/") {
        e.preventDefault();
        setOverlay({ kind: "search" });
      }
      if (e.key === "Escape") showMobile(false);
    }
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [key, overlay, newIssue, newItem, defaultType, selectedPlan]);
  async function saveIssues(action: () => Promise<void>) {
    if (inlineBusy) return;
    setInlineBusy(true);
    try {
      await action();
    } catch (error) {
      notice(errorText(error));
    } finally {
      await refresh();
      setInlineBusy(false);
    }
  }
  function update(issue: Issue, changes: Changes) {
    return saveIssues(async () => {
      await api(space, "update", { key: issue.key, version: issue.version, changes });
      if (changes.assignee === "AI" && issue.assignee !== "AI" && data?.options.autoStart)
        notice(`Assigned ${issue.key} to AI`);
      if ("archived" in changes) notice(changes.archived ? "Issue archived" : "Issue restored");
    });
  }
  function archiveDone(issues: Issue[]) {
    return saveIssues(async () => {
      close();
      const { archived } = await api<{ archived: number }>(space, "archive-done", {
        issues: issues.map(({ key, version }) => ({ key, version })),
      });
      notice(archived === 1 ? "Issue archived" : `${archived} issues archived`);
    });
  }
  if (!data || data.workspace !== space)
    return (
      <div className="splash">
        <img width={50} src="/kestrel.svg" alt="Kestrel" />
        {offline ? "Waiting for the local server…" : "Opening workspace…"}
      </div>
    );
  const mcpOff = desktopSession && !data.options.desktopMcp;
  const items = [...data.plans, ...data.issues];
  function navButton(id: Page) {
    const { icon: Icon, name } = navigation[id];
    const count =
      id === "reviews" || id === "ai" ? items.filter((item) => inWorkView(item, id)).length : undefined;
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
  const issueTools = (
    <IssueViews
      key={space + page + String(data.options.compact) + String(data.options.hideDone)}
      issues={filtered}
      data={data}
      git={git}
      page={page}
      open={openIssue}
      create={newIssue}
      update={update}
      refresh={refresh}
      archiveDone={(issues) => setOverlay({ kind: "archiveDone", issues })}
    />
  );
  const newProject = () => editProject();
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
              <span className="brand-name">Kestrel</span>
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
              {navButton("home")}
              {navButton("mine")}
              {navButton("ai")}
              {navButton("factory")}
              {navButton("reviews")}
              <div className="navhead">Workspace</div>
              {navButton("issues")}
              {(Object.keys(collections) as (keyof typeof collections)[]).map(navButton)}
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
              <button className="navitem" onClick={() => setOverlay({ kind: "mcp" })}>
                <PlugZap />
                MCP server
                <span className={`local push ${offline ? "red" : mcpOff ? "off" : ""}`}>
                  <i />
                  {offline ? "Offline" : mcpOff ? "Off" : "Local"}
                </span>
              </button>
              <button className="navitem" onClick={() => setOverlay({ kind: "settings" })}>
                <Settings />
                Settings
              </button>
            </div>
            <button
              className="profile"
              aria-label={`Edit profile for ${data.name}`}
              aria-haspopup="dialog"
              title="Edit profile"
              onClick={() => setOverlay({ kind: "profile" })}
            >
              <Avatar who="Me" />
              <span className="truncate">{data.name}</span>
              <Pencil className="push" size={15} />
            </button>
          </aside>
          <main>
            {offline && (
              <div role="alert" className="offline">
                Reconnecting to Kestrel…
              </div>
            )}
            {data.options.backups.enabled && data.backup?.state === "failed" && (
              <div role="alert" className="offline">
                Scheduled backup failed {timestamp(data.backup.finishedAt)}. {data.backup.error}{" "}
                <button
                  className="text-button"
                  onClick={() => setOverlay({ kind: "settings", tab: "Data" })}
                >
                  Review backups
                </button>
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
              <Notifications data={data} refresh={refresh} busy={!!overlay || !!key || mobile} />
              {current === "tokens" && <UsagePeriod days={usageDays} setDays={setUsageDays} />}
              {current === "projects" && (
                <button
                  className="control header-secondary"
                  aria-label="Create project"
                  title="New project"
                  onClick={newProject}
                >
                  <Plus />
                  <span>New project</span>
                </button>
              )}
              {current === "git" && (
                <button
                  className="control header-secondary"
                  aria-label="Manage repositories"
                  title="Manage repositories"
                  onClick={() => go(space, "projects")}
                >
                  <span>Manage repositories</span>
                  <ChevronRight />
                </button>
              )}
              <NewItem type={defaultType} create={newItem} />
            </div>
            {current === "home" || collection || workView ? (
              <Home
                collection={collection}
                view={tab}
                setView={(view) => selectTab({ scope: scopeKey, view })}
                workView={workView}
                issueTools={issueTools}
                project={scope}
                filterProject={(value) => setProjectFilters((old) => ({ ...old, [scopeKey]: value }))}
                key={scopeKey}
                data={data}
                create={newPlan}
                createIssue={(project) => newIssue({ project })}
                openPlan={openPlan}
                openIssue={openIssue}
                refresh={refresh}
              />
            ) : current === "factory" ? (
              <FactoryView
                key={space}
                data={data}
                openIssue={openIssue}
                createIssue={newIssue}
                refreshApp={refresh}
              />
            ) : current === "tokens" ? (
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
              <Suspense
                fallback={
                  <div className="empty" role="status">
                    Loading Git activity…
                  </div>
                }
              >
                <GitActivity
                  key={space}
                  data={data}
                  git={git}
                  refresh={() => void refreshGit(true)}
                  busy={gitBusy}
                  open={openIssue}
                  edit={editProject}
                />
              </Suspense>
            ) : (
              issueTools
            )}
          </main>
          {key &&
            !overlay &&
            (selectedPlan ? (
              <PlanEditor
                key={selectedPlan.id}
                existing={selectedPlan}
                data={data}
                close={() => go(space, page)}
                refresh={refresh}
                openIssue={openIssue}
              />
            ) : selected ? (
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
                {key.startsWith("plan-") ? "Plan" : "Issue"} unavailable{" "}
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
          {overlay?.kind === "archiveDone" && (
            <Modal
              title={`Archive ${overlay.issues.length} Done ${overlay.issues.length === 1 ? "issue" : "issues"}?`}
              close={close}
              footer={
                <>
                  <button className="control push" onClick={close}>
                    Cancel
                  </button>
                  <button
                    className="primary"
                    disabled={inlineBusy}
                    onClick={() => archiveDone(overlay.issues)}
                  >
                    Archive all
                  </button>
                </>
              }
            >
              <p>You can restore issues from Archive at any time.</p>
            </Modal>
          )}
          {(overlay?.kind === "plan" || overlay?.kind === "create") && (
            <CreateItem
              data={data}
              initial={overlay}
              defaults={issueDefaults()}
              close={close}
              refresh={refresh}
              openIssue={openIssue}
              remember={remember}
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
              openPlan={openPlan}
              newPlan={() => newPlan()}
              create={() => newIssue()}
              close={close}
              project={(p) => {
                close();
                go(space, p);
              }}
            />
          )}
          {overlay?.kind === "profile" && <Profile data={data} refresh={refresh} close={close} />}
          {(overlay?.kind === "settings" || overlay?.kind === "mcp") && (
            <Preferences
              data={data}
              mcp={overlay.kind === "mcp"}
              tab={overlay.kind === "settings" ? overlay.tab : undefined}
              refresh={refresh}
              close={close}
            />
          )}
          {toast && (
            <div role="status" className="toast">
              {toast.message}
              {toast.undo ? (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    if (toast.undo) void undoBatch(toast.undo);
                  }}
                >
                  Undo
                </button>
              ) : null}
            </div>
          )}
        </div>
      </Notice.Provider>
    </Name.Provider>
  );
}
const root = document.querySelector("#root");
if (root)
  createRoot(root).render(
    desktopSession ? (
      <Onboarding>
        <App />
      </Onboarding>
    ) : (
      <App />
    ),
  );
