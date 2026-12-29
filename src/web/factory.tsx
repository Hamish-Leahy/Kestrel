import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Ban,
  CalendarClock,
  Clock,
  Cpu,
  GitMerge,
  GripVertical,
  LockKeyhole,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  SquareStop,
  Timer,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  activeRunStatuses,
  type CronJob,
  type CronKind,
  type CronRun,
  type CronRunStatus,
  cronKinds,
  type Draft,
  type FactoryAutonomy,
  type FactoryCard,
  type FactoryConfig,
  type FactoryLane,
  type FactoryMode,
  type FactoryRun,
  type FactoryRunAction,
  type FactoryRunStatus,
  type FactorySnapshot,
  type FactoryStage,
  factoryAutonomies,
  factoryLanes,
  factoryModes,
  modelLabel,
  models,
  type Priority,
  type Project,
  priorities,
  providers,
  runningRunStatuses,
  type State,
  type Workspace,
} from "../shared/model";
import { Dropdown } from "./dropdown";
import {
  api,
  desktopSession,
  Empty,
  errorText,
  Modal,
  Notice,
  PriorityIcon,
  ProjectIcon,
  timestamp,
} from "./ui";
import "./factory.css";

export interface FactoryViewProps {
  data: State;
  openIssue: (key: string) => void;
  createIssue: (initial?: Partial<Draft>) => void;
  refreshApp: () => Promise<void>;
}

type Tone = "neutral" | "active" | "success" | "warn" | "danger" | "blue";

const laneMeta: Record<FactoryLane, { label: string; dot: Tone; empty: string }> = {
  queue: { label: "Queue", dot: "neutral", empty: "No queued issues" },
  implementing: { label: "Implementing", dot: "active", empty: "No active workers" },
  verifying: { label: "Verifying & review", dot: "warn", empty: "Nothing verifying" },
  needs_human: { label: "Needs human", dot: "danger", empty: "No blocked items" },
  merge_queue: { label: "Merge queue", dot: "blue", empty: "Merge queue empty" },
  shipped: { label: "Shipped", dot: "success", empty: "No shipped issues" },
};

const modeMeta: Record<FactoryMode, { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "success" },
  draining: { label: "Draining", tone: "warn" },
  paused: { label: "Paused", tone: "neutral" },
};

const autonomyMeta: Record<FactoryAutonomy, { label: string; description: string }> = {
  supervised: {
    label: "Supervised",
    description: "Implements and verifies locally, then pauses in Needs human for review.",
  },
  auto_pr: {
    label: "Auto PR",
    description: "Opens pull requests automatically after verification and review pass.",
  },
  auto_merge: {
    label: "Auto Merge",
    description: "Publishes and merges verified pull requests into the default branch.",
  },
};

const stageLabels: Record<FactoryStage, string> = {
  implement: "Implement",
  verify: "Verify",
  review: "Review",
  integrate: "Integrate",
  deconflict: "Deconflict",
};

const runStatusMeta: Record<FactoryRunStatus, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "neutral" },
  leased: { label: "Leased", tone: "active" },
  running: { label: "Running", tone: "active" },
  passed: { label: "Passed", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  retry_wait: { label: "Retry wait", tone: "warn" },
  needs_human: { label: "Needs human", tone: "danger" },
  canceled: { label: "Canceled", tone: "neutral" },
};

const cronKindMeta: Record<CronKind, { label: string; description: string; usesPrompt: boolean }> = {
  dispatch_sweep: {
    label: "Dispatch sweep",
    description: "Queues eligible AI issues into the factory worker pool.",
    usesPrompt: false,
  },
  worktree_gc: {
    label: "Worktree GC",
    description: "Prunes clean merged or canceled git worktrees.",
    usesPrompt: false,
  },
  pr_integrate: {
    label: "PR integrate",
    description: "Advances approved pull requests through the merge queue.",
    usesPrompt: false,
  },
  repo_audit: {
    label: "Repo audit",
    description: "Runs a scheduled agent audit across the target repository.",
    usesPrompt: true,
  },
  custom_agent: {
    label: "Custom agent",
    description: "Runs a custom prompt-driven agent job on schedule.",
    usesPrompt: true,
  },
};

const cronStatusTone: Record<CronRunStatus, Tone> = {
  running: "active",
  ok: "success",
  failed: "danger",
  skipped: "neutral",
};

const schedulePresets = [
  { label: "Every 5m", value: "@every 5m" },
  { label: "Every 15m", value: "*/15 * * * *" },
  { label: "Hourly", value: "0 * * * *" },
  { label: "Daily 02:00", value: "0 2 * * *" },
];

const BULK_ENQUEUE_CHUNK_SIZE = 200;
const POLL_INTERVAL_MS = 3_000;
const SSE_RECONNECT_DELAYS_MS = [5_000, 15_000, 30_000] as const;

type StopAllResponse = {
  stopped: number;
  authorize?: string;
  failures: { key: string; message: string }[];
};

interface SnapshotState {
  data: FactorySnapshot | null;
  scope: string | null;
  gen: number;
}

function defaultFactoryConfig(workspace: Workspace, project: string | null): FactoryConfig {
  return {
    id: project ? `${workspace}:${project}` : `${workspace}:default`,
    workspace,
    project,
    mode: "paused",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    reviewModel: null,
    maxAttempts: 3,
    dailyBudgetUsd: null,
    allowImportedAutoMerge: false,
    updated: "",
  };
}

function resolveConfig(
  configs: FactoryConfig[],
  workspace: Workspace,
  scopeProject: string | null,
): { config: FactoryConfig; inherited: boolean } {
  const workspaceDefault =
    configs.find((c) => c.project === null) ?? defaultFactoryConfig(workspace, null);
  if (!scopeProject) return { config: workspaceDefault, inherited: false };
  const specific = configs.find((c) => c.project === scopeProject);
  if (specific) return { config: specific, inherited: false };
  return {
    config: {
      ...workspaceDefault,
      id: `${workspace}:${scopeProject}`,
      project: scopeProject,
    },
    inherited: true,
  };
}

function formatElapsed(startIso: string | null, nowMs: number): string {
  if (!startIso) return "0s";
  const started = Date.parse(startIso);
  if (Number.isNaN(started)) return "0s";
  const totalSec = Math.max(0, Math.floor((nowMs - started) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  return `${secs}s`;
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function safeTimestamp(value: string | null): string {
  if (!value) return "—";
  if (Number.isNaN(Date.parse(value))) return value;
  return timestamp(value);
}

function providerName(id: string): string {
  return providers.find((p) => p.id === id)?.name ?? id;
}

function formatRunModel(run: Pick<FactoryRun, "provider" | "model">): string {
  if (run.model?.includes("/")) return modelLabel(run.model);
  if (run.provider && run.model) return modelLabel(`${run.provider}/${run.model}`);
  if (run.model) return run.model;
  if (run.provider) return providerName(run.provider);
  return "";
}

function isRunActive(run: FactoryRun | null): boolean {
  return Boolean(run && activeRunStatuses.includes(run.status));
}

function isRunLive(run: FactoryRun | null): boolean {
  return Boolean(run && runningRunStatuses.includes(run.status));
}

function canPromoteMerge(card: FactoryCard): boolean {
  const { issue, latestRun } = card;
  return (
    issue.status === "In review" ||
    issue.sessionStatus === "completed" ||
    issue.prStatus === "Needs attention" ||
    Boolean(issue.prNumber) ||
    latestRun?.status === "passed" ||
    Boolean(latestRun?.headSha)
  );
}

function dropActionFor(key: string, lane: FactoryLane): FactoryRunAction {
  if (lane === "implementing") return { action: "dispatch_now", key };
  if (lane === "merge_queue") return { action: "promote_merge", key };
  return { action: "move_lane", key, lane };
}

export function FactoryView({ data, openIssue, createIssue, refreshApp }: FactoryViewProps) {
  const notice = useContext(Notice);
  const space = data.workspace;
  const [snapshotState, setSnapshotState] = useState<SnapshotState>({
    data: null,
    scope: null,
    gen: 0,
  });
  const snapshot = snapshotState.data;
  const snapshotScope = snapshotState.scope;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [streamLive, setStreamLive] = useState(false);
  const [scopeProject, setScopeProject] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [priorityFilter, setPriorityFilter] = useState<Priority | "">("");
  const [showShipped, setShowShipped] = useState(true);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [modeBusy, setModeBusy] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [dragKey, setDragKey] = useState("");
  const [dropLane, setDropLane] = useState<FactoryLane | "">("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [cronOpen, setCronOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const activeSpace = useRef(space);
  const activeScopeRef = useRef<string | null>(null);
  const prevScopeRef = useRef<string | null>(null);
  const scopeGenRef = useRef(0);
  const inFlightRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const pendingSilentFetchRef = useRef(false);
  const mountedRef = useRef(true);

  const activeScope =
    scopeProject && data.projects.some((p) => p.key === scopeProject) ? scopeProject : null;
  const projectMap = useMemo(() => new Map(data.projects.map((p) => [p.key, p])), [data.projects]);
  const scopeLabel = activeScope ? (projectMap.get(activeScope)?.name ?? activeScope) : "All projects";

  const applySnapshot = useCallback(
    (next: FactorySnapshot, sourceScope: string | null = null, gen = scopeGenRef.current) => {
      if (next.workspace !== activeSpace.current) return;
      setSnapshotState((prev) => {
        if (prev.data && prev.data.workspace === next.workspace && prev.gen === gen) {
          if (next.revision < prev.data.revision) return prev;
          if (
            next.revision === prev.data.revision &&
            activeScopeRef.current !== null &&
            prev.scope === activeScopeRef.current &&
            sourceScope !== activeScopeRef.current
          ) {
            return prev;
          }
        }
        return { data: next, scope: sourceScope, gen };
      });
    },
    [],
  );

  const fetchSnapshot = useCallback(
    async (silent = false): Promise<void> => {
      if (inFlightRef.current > 0 && silent) {
        pendingSilentFetchRef.current = true;
        return;
      }
      const reqSpace = space;
      const reqScope = activeScopeRef.current;
      const reqGen = scopeGenRef.current;
      const fetchSeq = ++fetchSeqRef.current;
      const path = reqScope ? `factory/state?project=${encodeURIComponent(reqScope)}` : "factory/state";
      inFlightRef.current += 1;
      try {
        const next = await api<FactorySnapshot>(reqSpace, path);
        if (
          !mountedRef.current ||
          activeSpace.current !== reqSpace ||
          scopeGenRef.current !== reqGen ||
          fetchSeqRef.current !== fetchSeq
        ) {
          return;
        }
        applySnapshot(next, reqScope, reqGen);
        setLoadError("");
        setLoading(false);
      } catch (error) {
        if (
          !mountedRef.current ||
          activeSpace.current !== reqSpace ||
          scopeGenRef.current !== reqGen ||
          fetchSeqRef.current !== fetchSeq
        ) {
          return;
        }
        setLoadError(errorText(error));
        setLoading(false);
      } finally {
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        if (
          inFlightRef.current === 0 &&
          pendingSilentFetchRef.current &&
          mountedRef.current &&
          activeSpace.current === reqSpace
        ) {
          pendingSilentFetchRef.current = false;
          void fetchSnapshot(true);
        }
      }
    },
    [space, applySnapshot],
  );

  useEffect(() => {
    mountedRef.current = true;
    activeSpace.current = space;
    activeScopeRef.current = null;
    prevScopeRef.current = null;
    scopeGenRef.current += 1;
    const initialGen = scopeGenRef.current;
    pendingSilentFetchRef.current = false;
    setScopeProject(null);
    setSnapshotState({ data: null, scope: null, gen: initialGen });
    setLoading(true);
    setLoadError("");
    setStreamLive(false);
    setSelectedKeys(new Set());
    setSettingsOpen(false);
    setStopOpen(false);
    setCronOpen(false);

    let disposed = false;
    let source: EventSource | null = null;
    let pollTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let reconnectAttempt = 0;

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const startPolling = () => {
      if (disposed || pollTimer !== null) return;
      setStreamLive(false);
      pollTimer = window.setInterval(() => {
        if (document.hidden && !desktopSession) return;
        void fetchSnapshot(true);
      }, POLL_INTERVAL_MS);
    };

    const scheduleReconnect = () => {
      if (disposed || desktopSession || typeof EventSource === "undefined") return;
      if (reconnectTimer !== null) return;
      const delay =
        SSE_RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, SSE_RECONNECT_DELAYS_MS.length - 1)];
      reconnectAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (disposed || (document.hidden && !desktopSession)) return;
        connectStream();
      }, delay);
    };

    const connectStream = () => {
      if (disposed || desktopSession || typeof EventSource === "undefined") return;
      clearReconnect();
      source?.close();
      const nextSource = new EventSource(`/api/factory/stream?workspace=${encodeURIComponent(space)}`);
      source = nextSource;

      const onSnapshot = (event: Event) => {
        if (
          disposed ||
          source !== nextSource ||
          !(event instanceof MessageEvent) ||
          typeof event.data !== "string"
        ) {
          return;
        }
        try {
          const parsed = JSON.parse(event.data) as FactorySnapshot;
          if (parsed.workspace !== space) return;
          reconnectAttempt = 0;
          stopPolling();
          applySnapshot(parsed, null);
          setLoadError("");
          setLoading(false);
          setStreamLive(true);
        } catch {
          return;
        }
      };

      nextSource.addEventListener("snapshot", onSnapshot);
      nextSource.onopen = () => {
        if (disposed || source !== nextSource) return;
        setStreamLive(true);
      };
      nextSource.onerror = () => {
        if (disposed || source !== nextSource) return;
        nextSource.close();
        source = null;
        startPolling();
        scheduleReconnect();
      };
    };

    const onVisibilityChange = () => {
      if (disposed || document.hidden) return;
      void fetchSnapshot(true);
      if (!source && !desktopSession && typeof EventSource !== "undefined" && reconnectTimer === null) {
        connectStream();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void fetchSnapshot(false);

    if (desktopSession || typeof EventSource === "undefined") {
      startPolling();
    } else {
      connectStream();
    }

    return () => {
      disposed = true;
      mountedRef.current = false;
      clearReconnect();
      stopPolling();
      source?.close();
      source = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [space, fetchSnapshot, applySnapshot]);

  useEffect(() => {
    activeScopeRef.current = activeScope;
    if (prevScopeRef.current === activeScope) return;
    prevScopeRef.current = activeScope;
    scopeGenRef.current += 1;
    pendingSilentFetchRef.current = false;
    void fetchSnapshot(false);
  }, [activeScope, fetchSnapshot]);

  const snapshotRevision = snapshot?.revision;
  const snapshotWorkspace = snapshot?.workspace;
  useEffect(() => {
    if (
      snapshotRevision !== undefined &&
      snapshotWorkspace === space &&
      data.revision > snapshotRevision
    ) {
      void fetchSnapshot(true);
    }
  }, [data.revision, snapshotRevision, snapshotWorkspace, space, fetchSnapshot]);

  const hasLiveRuns = useMemo(
    () => (snapshot?.cards ?? []).some((card) => isRunLive(card.latestRun)),
    [snapshot?.cards],
  );

  useEffect(() => {
    if (!hasLiveRuns) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasLiveRuns]);

  const { config: effectiveConfig, inherited: configInherited } = useMemo(
    () => resolveConfig(snapshot?.configs ?? [], space, activeScope),
    [snapshot?.configs, space, activeScope],
  );

  const scopedCards = useMemo(() => {
    const cards = snapshot?.cards ?? [];
    if (!activeScope) return cards;
    return cards.filter((card) => card.issue.project === activeScope);
  }, [snapshot?.cards, activeScope]);

  const visibleLanes = useMemo(
    () => (showShipped ? factoryLanes : factoryLanes.filter((lane) => lane !== "shipped")),
    [showShipped],
  );

  const filteredCards = useMemo(() => {
    const query = search.trim().toLowerCase();
    return scopedCards.filter((card) => {
      if (!showShipped && card.lane === "shipped") return false;
      if (priorityFilter && card.issue.priority !== priorityFilter) return false;
      if (!query) return true;
      const runModel = card.latestRun ? formatRunModel(card.latestRun) : "";
      const runProvider = card.latestRun?.provider ?? "";
      const runProviderLabel = runProvider ? providerName(runProvider) : "";
      const overrideRaw = card.latestRun && !runModel ? (card.issue.modelOverride ?? "") : "";
      const overrideLabel = overrideRaw ? modelLabel(overrideRaw) : "";
      const haystack = [
        card.issue.key,
        card.issue.title,
        card.issue.project,
        projectMap.get(card.issue.project)?.name ?? "",
        runModel,
        runProvider,
        runProviderLabel,
        card.latestRun?.model ?? "",
        overrideRaw,
        overrideLabel,
        card.latestRun?.error ?? "",
        card.latestRun?.stage ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [scopedCards, showShipped, priorityFilter, search, projectMap]);

  const cardsByLane = useMemo(() => {
    const grouped: Record<FactoryLane, FactoryCard[]> = {
      queue: [],
      implementing: [],
      verifying: [],
      needs_human: [],
      merge_queue: [],
      shipped: [],
    };
    for (const card of filteredCards) grouped[card.lane].push(card);
    return grouped;
  }, [filteredCards]);

  const selectedCards = useMemo(
    () => filteredCards.filter((card) => selectedKeys.has(card.issue.key)),
    [filteredCards, selectedKeys],
  );

  useEffect(() => {
    if (selectedKeys.size !== selectedCards.length) {
      setSelectedKeys(new Set(selectedCards.map((c) => c.issue.key)));
    }
  }, [selectedKeys.size, selectedCards]);

  useEffect(() => {
    if (!selectedCards.length) return;
    function onKeyDown(e: KeyboardEvent) {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open], .popup, .option-menu")
      ) {
        setSelectedKeys(new Set());
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedCards.length]);

  const metrics = useMemo(() => {
    const base = snapshot?.telemetry;
    if (!base) {
      return {
        activeRuns: 0,
        maxConcurrency: effectiveConfig.maxConcurrency,
        queuedRuns: 0,
        needsHuman: 0,
        mergeQueue: 0,
        shippedToday: 0,
        spendTodayUsd: 0,
        dailyBudgetUsd: effectiveConfig.dailyBudgetUsd,
        providers: [],
      };
    }
    if (!activeScope) return base;
    const isServerScoped =
      snapshotScope === activeScope &&
      (snapshot?.cards ?? []).every((c) => c.issue.project === activeScope) &&
      (snapshot?.runs ?? []).every((r) => r.issueKey.startsWith(`${activeScope}-`));
    if (isServerScoped) {
      return {
        ...base,
        maxConcurrency: effectiveConfig.maxConcurrency,
        dailyBudgetUsd: effectiveConfig.dailyBudgetUsd,
      };
    }
    const todayPrefix = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const activeRuns = scopedCards.filter((c) => isRunLive(c.latestRun)).length;
    const queuedRuns = scopedCards.filter(
      (c) => c.latestRun?.status === "queued" || c.latestRun?.status === "retry_wait",
    ).length;
    const scopedRuns = (snapshot?.runs ?? []).filter((r) => r.issueKey.startsWith(`${activeScope}-`));
    const spendTodayUsd = scopedRuns.reduce((sum, r) => {
      const ts = r.finishedAt ?? r.createdAt;
      return ts >= todayPrefix ? sum + (r.costUsd ?? 0) : sum;
    }, 0);
    const shippedToday = scopedCards.filter(
      (c) =>
        c.lane === "shipped" &&
        (c.issue.updated >= todayPrefix ||
          Boolean(
            c.latestRun?.status === "passed" &&
              c.latestRun.finishedAt &&
              c.latestRun.finishedAt >= todayPrefix,
          )),
    ).length;
    return {
      activeRuns,
      maxConcurrency: effectiveConfig.maxConcurrency,
      queuedRuns,
      needsHuman: scopedCards.filter((c) => c.lane === "needs_human").length,
      mergeQueue: scopedCards.filter((c) => c.lane === "merge_queue").length,
      shippedToday,
      spendTodayUsd,
      dailyBudgetUsd: effectiveConfig.dailyBudgetUsd,
      providers: base.providers,
    };
  }, [snapshot, snapshotScope, activeScope, scopedCards, effectiveConfig]);

  const enabledCronCount = useMemo(
    () => (snapshot?.crons ?? []).filter((job) => job.enabled).length,
    [snapshot?.crons],
  );

  const budgetRatio =
    metrics.dailyBudgetUsd && metrics.dailyBudgetUsd > 0
      ? metrics.spendTodayUsd / metrics.dailyBudgetUsd
      : null;
  const budgetTone: Tone =
    budgetRatio === null
      ? "neutral"
      : budgetRatio >= 1
        ? "danger"
        : budgetRatio >= 0.8
          ? "warn"
          : "success";

  function withKeyBusy(key: string, fn: () => Promise<void>) {
    if (busyKeys.has(key)) return;
    setBusyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    void fn().finally(() => {
      setBusyKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    });
  }

  async function setFactoryMode(mode: FactoryMode) {
    if (modeBusy || effectiveConfig.mode === mode) return;
    setModeBusy(true);
    try {
      await api<FactoryConfig>(space, "factory/mode", { project: activeScope, mode });
      notice(`${scopeLabel} set to ${modeMeta[mode].label}`);
      await fetchSnapshot(false);
    } catch (error) {
      notice(errorText(error));
    } finally {
      setModeBusy(false);
    }
  }

  function runActionNotice(
    action: FactoryRunAction,
    defaultLabel: string,
    next: FactorySnapshot,
  ): string {
    if (action.action !== "dispatch_now") return defaultLabel;
    const updatedCard = next.cards.find((c) => c.issue.key === action.key);
    const cardMode = updatedCard
      ? resolveConfig(next.configs, space, updatedCard.issue.project).config.mode
      : effectiveConfig.mode;
    if (cardMode !== "running") {
      return `Queued ${action.key} (factory is ${modeMeta[cardMode].label.toLowerCase()})`;
    }
    if (updatedCard && updatedCard.lane === "queue" && !isRunLive(updatedCard.latestRun)) {
      return `Queued ${action.key} (waiting for an available worker slot)`;
    }
    return defaultLabel;
  }

  function runCardAction(action: FactoryRunAction, label: string) {
    withKeyBusy(action.key, async () => {
      try {
        const next = await api<FactorySnapshot>(space, "factory/run-action", action);
        applySnapshot(next, null);
        setLoadError("");
        notice(runActionNotice(action, label, next));
        void refreshApp();
      } catch (error) {
        notice(errorText(error));
      }
    });
  }

  function enqueueSingle(key: string) {
    withKeyBusy(key, async () => {
      try {
        await api<{ runs: FactoryRun[] }>(space, "factory/enqueue", { keys: [key] });
        notice(`Queued ${key}`);
        await fetchSnapshot(false);
        void refreshApp();
      } catch (error) {
        notice(errorText(error));
      }
    });
  }

  async function runBulkAction(kind: "queue" | "retry" | "cancel") {
    if (bulkBusy || !selectedCards.length) return;
    setBulkBusy(true);
    try {
      if (kind === "queue") {
        const eligible = selectedCards.filter((c) => c.lane !== "shipped").map((c) => c.issue.key);
        if (!eligible.length) {
          notice("No queueable issues selected");
          return;
        }
        let queuedCount = 0;
        const failures: string[] = [];
        for (let i = 0; i < eligible.length; i += BULK_ENQUEUE_CHUNK_SIZE) {
          const chunk = eligible.slice(i, i + BULK_ENQUEUE_CHUNK_SIZE);
          try {
            await api<{ runs: FactoryRun[] }>(space, "factory/enqueue", { keys: chunk });
            queuedCount += chunk.length;
          } catch (error) {
            failures.push(errorText(error));
          }
        }
        if (failures.length) {
          notice(
            queuedCount > 0
              ? `Queued ${queuedCount} of ${eligible.length}. ${failures[0]}`
              : failures[0],
          );
          if (queuedCount > 0) {
            await fetchSnapshot(false);
            void refreshApp();
          }
        } else {
          notice(`Queued ${eligible.length} ${eligible.length === 1 ? "issue" : "issues"}`);
          setSelectedKeys(new Set());
          await fetchSnapshot(false);
          void refreshApp();
        }
        return;
      }

      const targets =
        kind === "cancel"
          ? selectedCards.filter(
              (c) =>
                isRunActive(c.latestRun) ||
                c.lane === "implementing" ||
                c.lane === "verifying" ||
                c.lane === "merge_queue",
            )
          : selectedCards.filter((c) => c.lane !== "shipped");
      if (!targets.length) {
        notice(kind === "cancel" ? "No active runs selected" : "No retryable issues selected");
        return;
      }

      const failures: string[] = [];
      let latestSnapshot: FactorySnapshot | null = null;
      for (const card of targets) {
        try {
          latestSnapshot = await api<FactorySnapshot>(space, "factory/run-action", {
            action: kind,
            key: card.issue.key,
          });
        } catch (error) {
          failures.push(`${card.issue.key}: ${errorText(error)}`);
        }
      }
      if (latestSnapshot) applySnapshot(latestSnapshot, null);
      else await fetchSnapshot(false);
      void refreshApp();
      const succeeded = targets.length - failures.length;
      if (failures.length) {
        notice(
          `${kind === "retry" ? "Retried" : "Canceled"} ${succeeded} of ${targets.length}. ${failures[0]}`,
        );
      } else {
        notice(
          `${kind === "retry" ? "Retried" : "Canceled"} ${succeeded} ${succeeded === 1 ? "issue" : "issues"}`,
        );
        setSelectedKeys(new Set());
      }
    } catch (error) {
      notice(errorText(error));
    } finally {
      setBulkBusy(false);
    }
  }

  function toggleSelection(keys: string[], checked: boolean) {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const key of keys) {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }

  function handleLaneDrop(targetLane: FactoryLane, rawKey: string) {
    const key = rawKey.trim();
    if (!key) return;
    const card = scopedCards.find((c) => c.issue.key === key);
    if (!card || card.lane === targetLane) return;
    const action = dropActionFor(key, targetLane);
    const label =
      action.action === "dispatch_now"
        ? `Dispatched ${key}`
        : action.action === "promote_merge"
          ? `Promoted ${key} to Merge queue`
          : `Moved ${key} to ${laneMeta[targetLane].label}`;
    runCardAction(action, label);
  }

  const queueableSelectedCount = selectedCards.filter((c) => c.lane !== "shipped").length;
  const cancelableSelectedCount = selectedCards.filter(
    (c) =>
      isRunActive(c.latestRun) ||
      c.lane === "implementing" ||
      c.lane === "verifying" ||
      c.lane === "merge_queue",
  ).length;

  return (
    <div className="factory">
      <div className="factory-top">
        <div className="factory-controls">
          <div className="factory-scope">
            <Dropdown
              aria-label="Factory project scope"
              value={activeScope ?? ""}
              onChange={(e) => setScopeProject(e.target.value || null)}
            >
              <option value="">All projects</option>
              {data.projects.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.name} ({p.key})
                </option>
              ))}
            </Dropdown>
          </div>

          <fieldset className="segments factory-mode" aria-label="Factory mode">
            {factoryModes.map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={modeBusy || !snapshot}
                aria-pressed={effectiveConfig.mode === mode}
                onClick={() => void setFactoryMode(mode)}
              >
                <span className="factory-dot" data-tone={modeMeta[mode].tone} />
                {modeMeta[mode].label}
              </button>
            ))}
          </fieldset>

          <button
            type="button"
            className="control destructive"
            aria-haspopup="dialog"
            disabled={!snapshot}
            onClick={() => setStopOpen(true)}
          >
            <SquareStop />
            Stop All
          </button>

          <div className="push" />

          <button
            type="button"
            className="control"
            aria-haspopup="dialog"
            disabled={!snapshot}
            onClick={() => setSettingsOpen(true)}
          >
            <SlidersHorizontal />
            Factory settings
          </button>

          <button
            type="button"
            className={`control ${cronOpen ? "selected" : ""}`}
            aria-haspopup="dialog"
            aria-expanded={cronOpen}
            disabled={!snapshot}
            onClick={() => setCronOpen((open) => !open)}
          >
            <CalendarClock />
            Cron jobs
            <span className="factory-count-badge">{enabledCronCount}</span>
          </button>
        </div>

        <section className="factory-telemetry" aria-label="Factory telemetry">
          <div className="factory-metrics">
            <div className="factory-metric" data-tone={metrics.activeRuns > 0 ? "success" : "neutral"}>
              <span>Active slots</span>
              <strong>
                {metrics.activeRuns} / {metrics.maxConcurrency}
              </strong>
            </div>
            <div className="factory-metric">
              <span>Queued</span>
              <strong>{metrics.queuedRuns}</strong>
            </div>
            <div className="factory-metric" data-tone={metrics.needsHuman > 0 ? "danger" : "neutral"}>
              <span>Needs human</span>
              <strong>{metrics.needsHuman}</strong>
            </div>
            <div className="factory-metric">
              <span>Merge queue</span>
              <strong>{metrics.mergeQueue}</strong>
            </div>
            <div className="factory-metric" data-tone={metrics.shippedToday > 0 ? "success" : "neutral"}>
              <span>Shipped today</span>
              <strong>{metrics.shippedToday}</strong>
            </div>
            <div className="factory-metric" data-tone={budgetTone}>
              <span>Daily spend</span>
              <strong>
                {formatUsd(metrics.spendTodayUsd)}
                {metrics.dailyBudgetUsd != null ? ` / ${formatUsd(metrics.dailyBudgetUsd)}` : ""}
              </strong>
              {budgetRatio !== null && (
                <span className="factory-budget-bar" data-tone={budgetTone} aria-hidden="true">
                  <span style={{ width: `${Math.min(100, Math.round(budgetRatio * 100))}%` }} />
                </span>
              )}
            </div>
          </div>

          <div className="factory-health-group">
            {metrics.providers.map((provider) => {
              const titleParts = [
                `${providerName(provider.provider)}: ${provider.status}`,
                provider.activeRuns > 0 ? `${provider.activeRuns} active` : "",
                provider.usedPercent != null ? `${Math.round(provider.usedPercent)}% used` : "",
                provider.cooldownUntil ? `Cooldown until ${safeTimestamp(provider.cooldownUntil)}` : "",
                provider.resetsAt ? `Resets ${safeTimestamp(provider.resetsAt)}` : "",
              ].filter(Boolean);
              return (
                <span
                  key={provider.provider}
                  className="factory-provider-pill"
                  data-status={provider.status}
                  title={titleParts.join(" · ")}
                >
                  <span
                    className="factory-dot"
                    data-tone={
                      provider.status === "healthy"
                        ? "success"
                        : provider.status === "cooldown"
                          ? "warn"
                          : "danger"
                    }
                  />
                  {providerName(provider.provider)}
                  {provider.usedPercent != null && ` ${Math.round(provider.usedPercent)}%`}
                  {provider.activeRuns > 0 && ` · ${provider.activeRuns}`}
                </span>
              );
            })}
            <span
              className="factory-stream-pill"
              data-live={streamLive}
              title={
                streamLive
                  ? "Connected to live factory event stream"
                  : "Syncing factory state every 3 seconds"
              }
            >
              <span className="factory-dot" data-tone={streamLive ? "success" : "neutral"} />
              {streamLive ? "Live" : "Polling"}
            </span>
          </div>
        </section>

        {loadError && snapshot && (
          <div className="factory-banner" role="alert">
            <AlertTriangle size={15} />
            <span>Factory sync error: {loadError}</span>
            <button
              type="button"
              className="factory-mini push"
              onClick={() => void fetchSnapshot(false)}
            >
              <RefreshCw />
              Retry
            </button>
          </div>
        )}
      </div>

      <div className="factory-filters">
        <div className="factory-search">
          <Search size={14} />
          <input
            type="search"
            aria-label="Filter factory cards"
            placeholder="Search key, title, model, or error…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className="icon"
              aria-label="Clear search"
              onClick={() => setSearch("")}
            >
              <X size={13} />
            </button>
          )}
        </div>

        <div className="factory-filter-select">
          <Dropdown
            aria-label="Filter by project"
            value={activeScope ?? ""}
            onChange={(e) => setScopeProject(e.target.value || null)}
          >
            <option value="">All projects</option>
            {data.projects.map((p) => (
              <option key={p.key} value={p.key}>
                {p.name}
              </option>
            ))}
          </Dropdown>
        </div>

        <div className="factory-filter-select">
          <Dropdown
            aria-label="Filter by priority"
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value as Priority | "")}
          >
            <option value="">All priorities</option>
            {priorities.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Dropdown>
        </div>

        <label className="factory-check-toggle">
          <input
            type="checkbox"
            checked={showShipped}
            onChange={(e) => setShowShipped(e.target.checked)}
          />
          Show shipped
        </label>

        {(search || priorityFilter || activeScope) && (
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setSearch("");
              setPriorityFilter("");
              setScopeProject(null);
            }}
          >
            Reset filters
          </button>
        )}

        <button
          type="button"
          className="primary push"
          onClick={() =>
            createIssue({
              project: activeScope ?? undefined,
              assignee: "AI",
              status: "Todo",
            })
          }
        >
          <Plus />
          Queue issue
        </button>
      </div>

      {selectedCards.length > 0 && (
        <fieldset className="factory-bulk" aria-label="Selected factory cards">
          <button
            type="button"
            className="icon"
            aria-label="Clear selection"
            onClick={() => setSelectedKeys(new Set())}
          >
            <X />
          </button>
          <strong aria-live="polite">{selectedCards.length} selected</strong>
          {selectedCards.length < filteredCards.length && (
            <button
              type="button"
              className="text-button"
              onClick={() => setSelectedKeys(new Set(filteredCards.map((c) => c.issue.key)))}
            >
              Select all {filteredCards.length}
            </button>
          )}
          <div className="factory-bulk-actions">
            <button
              type="button"
              className="control"
              disabled={bulkBusy || queueableSelectedCount === 0}
              onClick={() => void runBulkAction("queue")}
            >
              <Play />
              Queue selected
            </button>
            <button
              type="button"
              className="control"
              disabled={bulkBusy || queueableSelectedCount === 0}
              onClick={() => void runBulkAction("retry")}
            >
              <RotateCcw />
              Retry selected
            </button>
            <button
              type="button"
              className="control destructive"
              disabled={bulkBusy || cancelableSelectedCount === 0}
              onClick={() => void runBulkAction("cancel")}
            >
              <Ban />
              Cancel selected
            </button>
            <button
              type="button"
              className="text-button"
              disabled={bulkBusy}
              onClick={() => setSelectedKeys(new Set())}
            >
              Clear
            </button>
          </div>
        </fieldset>
      )}

      {loading && !snapshot ? (
        <Empty title="Loading factory board…">
          <small>Connecting to the local worker pool</small>
        </Empty>
      ) : loadError && !snapshot ? (
        <Empty title="Factory unavailable">
          <p role="alert">{loadError}</p>
          <button type="button" className="control" onClick={() => void fetchSnapshot(false)}>
            <RefreshCw />
            Retry
          </button>
        </Empty>
      ) : (
        <section className="factory-board" aria-label="Software factory Kanban board">
          {visibleLanes.map((lane) => {
            const laneCards = cardsByLane[lane];
            const laneKeys = laneCards.map((c) => c.issue.key);
            const checkedCount = laneKeys.reduce(
              (count, key) => count + Number(selectedKeys.has(key)),
              0,
            );
            const meta = laneMeta[lane];
            const wipTone: Tone =
              lane === "implementing"
                ? laneCards.length >= effectiveConfig.maxConcurrency
                  ? "warn"
                  : "neutral"
                : lane === "needs_human" && laneCards.length > 0
                  ? "danger"
                  : "neutral";
            return (
              <section
                key={lane}
                aria-label={meta.label}
                className={`factory-lane ${dropLane === lane ? "over" : ""}`}
                onDragOver={(e) => {
                  if (!dragKey) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropLane !== lane) setDropLane(lane);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node) && dropLane === lane) {
                    setDropLane("");
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const droppedKey = dragKey || e.dataTransfer.getData("text/plain");
                  setDragKey("");
                  setDropLane("");
                  handleLaneDrop(lane, droppedKey);
                }}
              >
                <header className="factory-lane-head">
                  {laneCards.length > 0 && (
                    <label className="issue-check" title={`Select all in ${meta.label}`}>
                      <input
                        type="checkbox"
                        aria-label={`Select all in ${meta.label}`}
                        checked={checkedCount === laneCards.length}
                        ref={(node) => {
                          if (node) {
                            node.indeterminate = checkedCount > 0 && checkedCount < laneCards.length;
                          }
                        }}
                        onChange={(e) => toggleSelection(laneKeys, e.target.checked)}
                      />
                    </label>
                  )}
                  <span className="factory-dot" data-tone={meta.dot} />
                  <h3>{meta.label}</h3>
                  <span className="factory-lane-count" data-tone={wipTone}>
                    {lane === "implementing"
                      ? `${laneCards.length} / ${effectiveConfig.maxConcurrency}`
                      : laneCards.length}
                  </span>
                </header>

                <div className="factory-lane-body">
                  {laneCards.length === 0 ? (
                    <div className="factory-lane-empty">{meta.empty}</div>
                  ) : (
                    laneCards.map((card) => (
                      <FactoryCardView
                        key={card.issue.key}
                        card={card}
                        project={projectMap.get(card.issue.project)}
                        selected={selectedKeys.has(card.issue.key)}
                        dragging={dragKey === card.issue.key}
                        busy={busyKeys.has(card.issue.key)}
                        nowMs={nowMs}
                        onToggleSelect={(checked) => toggleSelection([card.issue.key], checked)}
                        onOpen={() => openIssue(card.issue.key)}
                        onDragStart={(key) => setDragKey(key)}
                        onDragEnd={() => {
                          setDragKey("");
                          setDropLane("");
                        }}
                        onEnqueue={() => enqueueSingle(card.issue.key)}
                        onAction={(action, label) => runCardAction(action, label)}
                      />
                    ))
                  )}
                </div>
              </section>
            );
          })}
        </section>
      )}

      {settingsOpen && (
        <FactorySettingsModal
          space={space}
          scopeLabel={scopeLabel}
          config={effectiveConfig}
          inherited={configInherited}
          close={() => setSettingsOpen(false)}
          onSaved={async () => {
            notice(`Saved factory settings for ${scopeLabel}`);
            setSettingsOpen(false);
            await fetchSnapshot(false);
          }}
        />
      )}

      {stopOpen && (
        <StopAllModal
          space={space}
          project={activeScope}
          scopeLabel={scopeLabel}
          activeCount={metrics.activeRuns}
          queuedCount={metrics.queuedRuns}
          close={() => setStopOpen(false)}
          onStopped={async (stopped) => {
            notice(
              stopped > 0
                ? `Stopped ${stopped} active ${stopped === 1 ? "run" : "runs"} in ${scopeLabel}`
                : `No active runs to stop in ${scopeLabel}`,
            );
            setStopOpen(false);
            await fetchSnapshot(false);
            void refreshApp();
          }}
        />
      )}

      {cronOpen && snapshot && (
        <CronDrawer
          space={space}
          projects={data.projects}
          defaultProject={activeScope}
          crons={snapshot.crons}
          cronRuns={snapshot.cronRuns}
          close={() => setCronOpen(false)}
          onChanged={async () => {
            await fetchSnapshot(false);
          }}
        />
      )}
    </div>
  );
}

function FactoryCardView({
  card,
  project,
  selected,
  dragging,
  busy,
  nowMs,
  onToggleSelect,
  onOpen,
  onDragStart,
  onDragEnd,
  onEnqueue,
  onAction,
}: {
  card: FactoryCard;
  project?: Project;
  selected: boolean;
  dragging: boolean;
  busy: boolean;
  nowMs: number;
  onToggleSelect: (checked: boolean) => void;
  onOpen: () => void;
  onDragStart: (key: string) => void;
  onDragEnd: () => void;
  onEnqueue: () => void;
  onAction: (action: FactoryRunAction, label: string) => void;
}) {
  const { issue, lane, latestRun, blocked } = card;
  const live = isRunLive(latestRun);
  const active = isRunActive(latestRun);
  const displayModel =
    (latestRun ? formatRunModel(latestRun) : "") ||
    (issue.modelOverride ? modelLabel(issue.modelOverride) : "");
  const errorSnippet =
    (latestRun &&
      (latestRun.status === "failed" ||
        latestRun.status === "needs_human" ||
        latestRun.status === "retry_wait") &&
      latestRun.error) ||
    (lane === "needs_human" ? issue.jobError || issue.prMessage : null);

  return (
    <article
      className={`factory-card ${dragging ? "dragging" : ""} ${selected ? "selected" : ""}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", issue.key);
        e.dataTransfer.effectAllowed = "move";
        onDragStart(issue.key);
      }}
      onDragEnd={onDragEnd}
    >
      <div className="factory-card-top">
        <label className="issue-check" title={`Select ${issue.key}`}>
          <input
            type="checkbox"
            aria-label={`Select ${issue.key}`}
            checked={selected}
            onChange={(e) => onToggleSelect(e.target.checked)}
          />
        </label>
        <PriorityIcon value={issue.priority} />
        <button type="button" className="key" onClick={onOpen}>
          {issue.key}
        </button>
        {blocked && (
          <span
            className="factory-pill"
            data-tone="danger"
            title={issue.blockedBy ? `Blocked by ${issue.blockedBy}` : "Blocked by another issue"}
          >
            <LockKeyhole size={11} />
            {issue.blockedBy ? `Blocked · ${issue.blockedBy}` : "Blocked"}
          </span>
        )}
        <GripVertical className="push muted" size={14} aria-hidden="true" />
      </div>

      <button type="button" className="factory-card-title" onClick={onOpen}>
        {issue.title}
      </button>

      <div className="factory-card-meta">
        <span className="factory-project-pill" title={project?.name ?? issue.project}>
          <ProjectIcon icon={project?.icon ?? "box"} logo={project?.logo} />
          <span className="truncate">{project?.name ?? issue.project}</span>
        </span>
        {issue.prNumber != null && (
          <span
            className="factory-pill"
            data-tone={
              issue.prStatus === "Merged"
                ? "success"
                : issue.prStatus === "Needs attention"
                  ? "danger"
                  : "blue"
            }
          >
            <GitMerge size={11} />#{issue.prNumber}
            {issue.prStatus ? ` · ${issue.prStatus}` : ""}
          </span>
        )}
      </div>

      {latestRun && (
        <div className="factory-run-box">
          <div className="factory-run-row">
            <span className="factory-pill">{stageLabels[latestRun.stage]}</span>
            <span className="factory-pill" data-tone={runStatusMeta[latestRun.status].tone}>
              {runStatusMeta[latestRun.status].label}
            </span>
            <span className="factory-run-stat" title="Attempt count">
              {latestRun.attempt}/{latestRun.maxAttempts}
            </span>
            {live && (
              <span className="factory-run-stat push" title="Elapsed runtime">
                <Timer size={12} />
                {formatElapsed(latestRun.startedAt ?? latestRun.createdAt, nowMs)}
              </span>
            )}
            {latestRun.costUsd != null && (
              <span className={`factory-run-stat ${live ? "" : "push"}`} title="Run cost">
                {formatUsd(latestRun.costUsd)}
              </span>
            )}
          </div>
          {displayModel && (
            <div className="factory-run-model" title={displayModel}>
              <Cpu size={12} />
              <span className="truncate">{displayModel}</span>
            </div>
          )}
        </div>
      )}

      {errorSnippet && (
        <p className="factory-card-error" title={errorSnippet}>
          {errorSnippet}
        </p>
      )}

      {lane !== "shipped" && (
        <div className="factory-card-actions">
          {lane === "queue" && (
            <>
              <button
                type="button"
                className="factory-mini accent"
                disabled={busy}
                onClick={() =>
                  onAction({ action: "dispatch_now", key: issue.key }, `Dispatched ${issue.key}`)
                }
              >
                <Play />
                Run now
              </button>
              {!active ? (
                <button type="button" className="factory-mini" disabled={busy} onClick={onEnqueue}>
                  <Clock />
                  Queue
                </button>
              ) : (
                <button
                  type="button"
                  className="factory-mini danger-ghost"
                  disabled={busy}
                  onClick={() => onAction({ action: "cancel", key: issue.key }, `Canceled ${issue.key}`)}
                >
                  <Ban />
                  Cancel
                </button>
              )}
            </>
          )}

          {lane === "needs_human" && (
            <>
              <button
                type="button"
                className="factory-mini accent"
                disabled={busy}
                onClick={() => onAction({ action: "retry", key: issue.key }, `Retrying ${issue.key}`)}
              >
                <RotateCcw />
                Retry
              </button>
              {canPromoteMerge(card) && (
                <button
                  type="button"
                  className="factory-mini success"
                  disabled={busy}
                  onClick={() =>
                    onAction(
                      { action: "promote_merge", key: issue.key },
                      `Promoted ${issue.key} to Merge queue`,
                    )
                  }
                >
                  <GitMerge />
                  Merge
                </button>
              )}
              {active && (
                <button
                  type="button"
                  className="factory-mini danger-ghost"
                  disabled={busy}
                  onClick={() => onAction({ action: "cancel", key: issue.key }, `Canceled ${issue.key}`)}
                >
                  <Ban />
                  Cancel
                </button>
              )}
            </>
          )}

          {(lane === "implementing" || lane === "verifying" || lane === "merge_queue") && (
            <button
              type="button"
              className="factory-mini danger-ghost"
              disabled={busy}
              onClick={() => onAction({ action: "cancel", key: issue.key }, `Canceled ${issue.key}`)}
            >
              <Ban />
              Cancel
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function FactorySettingsModal({
  space,
  scopeLabel,
  config,
  inherited,
  close,
  onSaved,
}: {
  space: Workspace;
  scopeLabel: string;
  config: FactoryConfig;
  inherited: boolean;
  close: () => void;
  onSaved: () => Promise<void>;
}) {
  const [autonomy, setAutonomy] = useState<FactoryAutonomy>(config.autonomy);
  const [maxConcurrency, setMaxConcurrency] = useState(String(config.maxConcurrency));
  const [maxAttempts, setMaxAttempts] = useState(String(config.maxAttempts));
  const [dailyBudget, setDailyBudget] = useState(
    config.dailyBudgetUsd != null ? String(config.dailyBudgetUsd) : "",
  );
  const [providerPool, setProviderPool] = useState<string[]>(
    config.providerPool.length ? [...config.providerPool] : ["codex/gpt-6.3-astra"],
  );
  const [verifyCommand, setVerifyCommand] = useState(config.verifyCommand);
  const [reviewModel, setReviewModel] = useState(config.reviewModel ?? "");
  const [allowImportedAutoMerge, setAllowImportedAutoMerge] = useState(config.allowImportedAutoMerge);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const availableToAdd = useMemo(
    () => models.filter((m) => !providerPool.includes(m.value)),
    [providerPool],
  );
  const [pendingModel, setPendingModel] = useState(() => availableToAdd[0]?.value ?? "");

  useEffect(() => {
    if (!availableToAdd.some((m) => m.value === pendingModel)) {
      setPendingModel(availableToAdd[0]?.value ?? "");
    }
  }, [availableToAdd, pendingModel]);

  function moveModel(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= providerPool.length) return;
    const next = [...providerPool];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    setProviderPool(next);
  }

  function removeModel(value: string) {
    if (providerPool.length <= 1) return;
    setProviderPool(providerPool.filter((item) => item !== value));
  }

  function addModel() {
    if (!pendingModel || providerPool.length >= 16 || providerPool.includes(pendingModel)) return;
    setProviderPool([...providerPool, pendingModel]);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const concurrency = Number(maxConcurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
      setError("Max concurrency must be a whole number between 1 and 64.");
      return;
    }
    const attempts = Number(maxAttempts);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) {
      setError("Max attempts must be a whole number between 1 and 10.");
      return;
    }
    let parsedBudget: number | null = null;
    if (dailyBudget.trim() !== "") {
      const value = Number(dailyBudget);
      if (!Number.isFinite(value) || value <= 0 || value > 10000) {
        setError("Daily budget must be a positive number up to 10000.");
        return;
      }
      parsedBudget = value;
    }
    if (providerPool.length < 1 || providerPool.length > 16) {
      setError("Select between 1 and 16 models in the provider pool.");
      return;
    }

    setBusy(true);
    setError("");
    try {
      await api<FactoryConfig>(space, "factory/config", {
        project: config.project,
        mode: config.mode,
        autonomy,
        maxConcurrency: concurrency,
        providerPool,
        verifyCommand: verifyCommand.trim(),
        reviewModel: reviewModel || null,
        maxAttempts: attempts,
        dailyBudgetUsd: parsedBudget,
        allowImportedAutoMerge,
      });
      await onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      kind="factory-settings-modal"
      title={`Factory settings · ${scopeLabel}`}
      close={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <button type="button" className="control push" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="submit" form="factory-settings-form" className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save settings"}
          </button>
        </>
      }
    >
      <form id="factory-settings-form" className="factory-settings-form" onSubmit={(e) => void save(e)}>
        {inherited && (
          <p className="helper">
            Inheriting workspace defaults. Saving creates an override specifically for {scopeLabel}.
          </p>
        )}

        <fieldset className="factory-field-group">
          <legend>Autonomy level</legend>
          <div className="factory-autonomy-grid">
            {factoryAutonomies.map((level) => (
              <button
                key={level}
                type="button"
                className="factory-autonomy-card"
                aria-pressed={autonomy === level}
                onClick={() => setAutonomy(level)}
              >
                <strong>{autonomyMeta[level].label}</strong>
                <span>{autonomyMeta[level].description}</span>
              </button>
            ))}
          </div>
        </fieldset>

        {autonomy === "auto_merge" && (
          <div className="factory-warning" role="note">
            <AlertTriangle size={16} />
            <span>
              Auto Merge publishes and merges verified pull requests directly into the default branch
              without a manual merge click. Configure a strong verify command and review model before
              enabling this mode.
            </span>
          </div>
        )}

        <div className="factory-grid-3">
          <label>
            Max concurrency (1–64)
            <input
              data-focus
              type="number"
              min={1}
              max={64}
              step={1}
              value={maxConcurrency}
              onChange={(e) => setMaxConcurrency(e.target.value)}
            />
          </label>
          <label>
            Max attempts (1–10)
            <input
              type="number"
              min={1}
              max={10}
              step={1}
              value={maxAttempts}
              onChange={(e) => setMaxAttempts(e.target.value)}
            />
          </label>
          <label>
            Daily budget (USD)
            <input
              type="number"
              min={0.01}
              max={10000}
              step="0.5"
              placeholder="Unlimited"
              value={dailyBudget}
              onChange={(e) => setDailyBudget(e.target.value)}
            />
          </label>
        </div>

        <fieldset className="factory-field-group">
          <legend>Ordered provider pool (failover order)</legend>
          <ol className="factory-pool-list">
            {providerPool.map((value, index) => (
              <li key={value} className="factory-pool-item">
                <span className="factory-pool-rank">#{index + 1}</span>
                <span className="grow truncate">{modelLabel(value)}</span>
                <button
                  type="button"
                  className="icon"
                  aria-label={`Move ${modelLabel(value)} up`}
                  disabled={index === 0}
                  onClick={() => moveModel(index, -1)}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  className="icon"
                  aria-label={`Move ${modelLabel(value)} down`}
                  disabled={index === providerPool.length - 1}
                  onClick={() => moveModel(index, 1)}
                >
                  <ArrowDown size={14} />
                </button>
                <button
                  type="button"
                  className="icon"
                  aria-label={`Remove ${modelLabel(value)}`}
                  disabled={providerPool.length <= 1}
                  onClick={() => removeModel(value)}
                >
                  <X size={14} />
                </button>
              </li>
            ))}
          </ol>
          {availableToAdd.length > 0 && providerPool.length < 16 && (
            <div className="factory-pool-add">
              <Dropdown
                aria-label="Add model to provider pool"
                value={pendingModel}
                onChange={(e) => setPendingModel(e.target.value)}
              >
                {availableToAdd.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </Dropdown>
              <button type="button" className="control" onClick={addModel}>
                <Plus />
                Add model
              </button>
            </div>
          )}
        </fieldset>

        <div className="factory-grid-2">
          <label>
            Verify command
            <input
              type="text"
              maxLength={500}
              placeholder="npm run check && npm test"
              value={verifyCommand}
              onChange={(e) => setVerifyCommand(e.target.value)}
            />
          </label>
          <label>
            Review model
            <Dropdown
              aria-label="Review model"
              value={reviewModel}
              onChange={(e) => setReviewModel(e.target.value)}
            >
              <option value="">None (skip model review)</option>
              {models.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Dropdown>
          </label>
        </div>

        <label className="factory-toggle-row">
          <span>
            Allow imported issues to auto-merge
            <small>
              Off by default so GitHub-imported issues stay supervised even when Auto Merge is on.
            </small>
          </span>
          <input
            type="checkbox"
            checked={allowImportedAutoMerge}
            onChange={(e) => setAllowImportedAutoMerge(e.target.checked)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

function StopAllModal({
  space,
  project,
  scopeLabel,
  activeCount,
  queuedCount,
  close,
  onStopped,
}: {
  space: Workspace;
  project: string | null;
  scopeLabel: string;
  activeCount: number;
  queuedCount: number;
  close: () => void;
  onStopped: (stopped: number) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [authorize, setAuthorize] = useState("");
  const [error, setError] = useState("");

  async function confirmStop() {
    if (busy) return;
    setBusy(true);
    setAuthorize("");
    setError("");
    try {
      const result = await api<StopAllResponse>(space, "factory/stop-all", { project });
      if (result.authorize) {
        setAuthorize(result.authorize);
        return;
      }
      if (result.failures.length) {
        const header = `Stopped ${result.stopped} runs, with ${result.failures.length} ${result.failures.length === 1 ? "failure" : "failures"}.`;
        setError(
          [header, ...result.failures.map(({ key, message }) => `${key} · ${message}`)].join("\n"),
        );
        return;
      }
      await onStopped(result.stopped);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      kind="factory-stop-modal"
      title={`Stop all factory work in ${scopeLabel}?`}
      close={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <button type="button" className="control push" disabled={busy} onClick={close}>
            {error ? "Close" : "Cancel"}
          </button>
          <button type="button" className="danger" disabled={busy} onClick={() => void confirmStop()}>
            {busy ? "Stopping…" : "Stop all runs"}
          </button>
        </>
      }
    >
      <p>
        This pauses dispatch for <strong>{scopeLabel}</strong>, interrupts active T3 worker sessions (
        {activeCount} running), and cancels queued runs ({queuedCount} queued). Existing worktrees and
        open pull requests remain untouched.
      </p>
      {authorize && (
        <p>
          <a href={authorize} target="_blank" rel="noreferrer">
            Authorize Kestrel in T3 Code
          </a>
          , then return here and click Stop all runs again.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}

interface CronFormDraft {
  id?: number;
  name: string;
  schedule: string;
  kind: CronKind;
  project: string;
  prompt: string;
  modelOverride: string;
  enabled: boolean;
}

function emptyCronDraft(defaultProject: string | null): CronFormDraft {
  return {
    name: "",
    schedule: "@every 5m",
    kind: "dispatch_sweep",
    project: defaultProject ?? "",
    prompt: "",
    modelOverride: "",
    enabled: true,
  };
}

function CronDrawer({
  space,
  projects,
  defaultProject,
  crons,
  cronRuns,
  close,
  onChanged,
}: {
  space: Workspace;
  projects: Project[];
  defaultProject: string | null;
  crons: CronJob[];
  cronRuns: CronRun[];
  close: () => void;
  onChanged: () => Promise<void>;
}) {
  const notice = useContext(Notice);
  const [draft, setDraft] = useState<CronFormDraft | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [busyJobIds, setBusyJobIds] = useState<Set<number>>(() => new Set());

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.key, p])), [projects]);
  const cronMap = useMemo(() => new Map(crons.map((c) => [c.id, c])), [crons]);

  function withJobBusy(id: number, fn: () => Promise<void>) {
    if (busyJobIds.has(id)) return;
    setBusyJobIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    void fn().finally(() => {
      setBusyJobIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    });
  }

  function startEdit(job: CronJob) {
    setFormError("");
    setDraft({
      id: job.id,
      name: job.name,
      schedule: job.schedule,
      kind: job.kind,
      project: job.project ?? "",
      prompt: job.prompt,
      modelOverride: job.modelOverride ?? "",
      enabled: job.enabled,
    });
  }

  async function submitCron(e: React.FormEvent) {
    e.preventDefault();
    if (!draft || formBusy) return;
    const name = draft.name.trim();
    const schedule = draft.schedule.trim();
    if (!name) {
      setFormError("Enter a job name.");
      return;
    }
    if (!schedule) {
      setFormError("Enter a cron schedule or @every interval.");
      return;
    }

    setFormBusy(true);
    setFormError("");
    try {
      const payload = {
        name,
        schedule,
        kind: draft.kind,
        project: draft.project || null,
        prompt: cronKindMeta[draft.kind].usesPrompt ? draft.prompt.trim() : "",
        modelOverride: draft.modelOverride || null,
        enabled: draft.enabled,
      };
      if (draft.id != null) {
        await api(space, "factory/crons", {
          action: "update",
          job: { id: draft.id, ...payload },
        });
        notice(`Updated cron job ${name}`);
      } else {
        await api(space, "factory/crons", {
          action: "create",
          job: payload,
        });
        notice(`Created cron job ${name}`);
      }
      setDraft(null);
      await onChanged();
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setFormBusy(false);
    }
  }

  function toggleEnabled(job: CronJob) {
    withJobBusy(job.id, async () => {
      try {
        await api(space, "factory/crons", {
          action: "update",
          job: { id: job.id, enabled: !job.enabled },
        });
        notice(`${job.enabled ? "Disabled" : "Enabled"} ${job.name}`);
        await onChanged();
      } catch (err) {
        notice(errorText(err));
      }
    });
  }

  function triggerRunNow(job: CronJob) {
    withJobBusy(job.id, async () => {
      try {
        const { run } = await api<{ run: CronRun }>(space, "factory/cron-run", { id: job.id });
        notice(`${job.name}: ${run.summary || run.status}`);
        await onChanged();
      } catch (err) {
        notice(errorText(err));
      }
    });
  }

  function deleteCron(job: CronJob) {
    withJobBusy(job.id, async () => {
      try {
        await api(space, "factory/crons", { action: "delete", id: job.id });
        if (draft?.id === job.id) setDraft(null);
        notice(`Deleted ${job.name}`);
        await onChanged();
      } catch (err) {
        notice(errorText(err));
      }
    });
  }

  return (
    <Modal
      kind="factory-cron-drawer"
      title={
        <>
          <CalendarClock size={17} />
          Cron schedules
        </>
      }
      actions={
        !draft && (
          <button
            type="button"
            className="primary push"
            onClick={() => {
              setFormError("");
              setDraft(emptyCronDraft(defaultProject));
            }}
          >
            <Plus />
            New schedule
          </button>
        )
      }
      close={close}
    >
      {draft && (
        <form className="factory-cron-form" onSubmit={(e) => void submitCron(e)}>
          <div className="factory-cron-form-head">
            <h3>{draft.id != null ? "Edit cron job" : "Create cron job"}</h3>
            <button
              type="button"
              className="icon"
              aria-label="Close cron form"
              onClick={() => setDraft(null)}
            >
              <X size={15} />
            </button>
          </div>

          <div className="factory-grid-2">
            <label>
              Job name
              <input
                data-focus
                type="text"
                maxLength={80}
                placeholder="e.g. Nightly repo audit"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              Kind
              <Dropdown
                aria-label="Cron job kind"
                value={draft.kind}
                onChange={(e) => setDraft({ ...draft, kind: e.target.value as CronKind })}
              >
                {cronKinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {cronKindMeta[kind].label} ({kind})
                  </option>
                ))}
              </Dropdown>
            </label>
          </div>

          <small>{cronKindMeta[draft.kind].description}</small>

          <label>
            Schedule (5-field cron or @every interval)
            <input
              type="text"
              maxLength={120}
              placeholder="@every 5m or */15 * * * *"
              value={draft.schedule}
              onChange={(e) => setDraft({ ...draft, schedule: e.target.value })}
            />
          </label>

          <fieldset className="factory-preset-row" aria-label="Schedule presets">
            {schedulePresets.map((preset) => (
              <button
                key={preset.value}
                type="button"
                className="factory-preset"
                aria-pressed={draft.schedule === preset.value}
                onClick={() => setDraft({ ...draft, schedule: preset.value })}
              >
                {preset.label} · {preset.value}
              </button>
            ))}
          </fieldset>

          <div className="factory-grid-2">
            <label>
              Project scope
              <Dropdown
                aria-label="Cron project scope"
                value={draft.project}
                onChange={(e) => setDraft({ ...draft, project: e.target.value })}
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.name} ({p.key})
                  </option>
                ))}
              </Dropdown>
            </label>
            <label>
              Model override
              <Dropdown
                aria-label="Cron model override"
                value={draft.modelOverride}
                onChange={(e) => setDraft({ ...draft, modelOverride: e.target.value })}
              >
                <option value="">Default factory pool</option>
                {models.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </Dropdown>
            </label>
          </div>

          {cronKindMeta[draft.kind].usesPrompt && (
            <label>
              Agent prompt
              <textarea
                rows={4}
                maxLength={8000}
                placeholder="Describe what the scheduled agent should inspect or execute…"
                value={draft.prompt}
                onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
              />
            </label>
          )}

          <label className="factory-toggle-row">
            <span>Enabled</span>
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            />
          </label>

          {formError && <p role="alert">{formError}</p>}

          <div className="actions">
            <button
              type="button"
              className="control push"
              disabled={formBusy}
              onClick={() => setDraft(null)}
            >
              Cancel
            </button>
            <button type="submit" className="primary" disabled={formBusy}>
              {formBusy ? "Saving…" : draft.id != null ? "Save changes" : "Create schedule"}
            </button>
          </div>
        </form>
      )}

      <section className="factory-cron-section">
        <h3>
          Scheduled jobs <span className="factory-count-badge">{crons.length}</span>
        </h3>
        {crons.length === 0 ? (
          <div className="factory-lane-empty">
            No cron jobs configured yet. Create a schedule to automate dispatch sweeps, worktree cleanup,
            or scheduled audits.
          </div>
        ) : (
          <div className="factory-cron-list">
            {crons.map((job) => {
              const jobBusy = busyJobIds.has(job.id);
              const projectName = job.project
                ? (projectMap.get(job.project)?.name ?? job.project)
                : "All projects";
              return (
                <article key={job.id} className="factory-cron-item">
                  <div className="factory-cron-item-head">
                    <label
                      className="factory-switch"
                      title={job.enabled ? `Disable ${job.name}` : `Enable ${job.name}`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Enable ${job.name}`}
                        checked={job.enabled}
                        disabled={jobBusy}
                        onChange={() => toggleEnabled(job)}
                      />
                    </label>
                    <span className="factory-cron-name">{job.name}</span>
                    <span className="factory-pill" data-tone="blue">
                      {job.kind}
                    </span>
                    <span className="factory-pill">{projectName}</span>
                    {job.lastStatus && (
                      <span className="factory-pill" data-tone={cronStatusTone[job.lastStatus]}>
                        {job.lastStatus}
                      </span>
                    )}
                    <div className="factory-cron-actions">
                      <button
                        type="button"
                        className="factory-mini accent"
                        disabled={jobBusy}
                        onClick={() => triggerRunNow(job)}
                      >
                        <Play />
                        Run now
                      </button>
                      <button
                        type="button"
                        className="factory-mini"
                        title={`Edit ${job.name}`}
                        disabled={jobBusy}
                        onClick={() => startEdit(job)}
                      >
                        <Pencil />
                        Edit
                      </button>
                      <button
                        type="button"
                        className="factory-mini danger-ghost"
                        title={`Delete ${job.name}`}
                        disabled={jobBusy}
                        onClick={() => deleteCron(job)}
                      >
                        <Trash2 />
                        Delete
                      </button>
                    </div>
                  </div>

                  <div className="factory-cron-meta">
                    <code>{job.schedule}</code>
                    <span>Next: {job.enabled ? safeTimestamp(job.nextRunAt) : "Paused"}</span>
                    <span>Last: {job.lastRunAt ? safeTimestamp(job.lastRunAt) : "Never"}</span>
                    {job.modelOverride && <span>Model: {modelLabel(job.modelOverride)}</span>}
                  </div>

                  {job.lastError && (
                    <p className="factory-card-error" title={job.lastError}>
                      {job.lastError}
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="factory-cron-section">
        <h3>
          Recent runs <span className="factory-count-badge">{cronRuns.length}</span>
        </h3>
        {cronRuns.length === 0 ? (
          <div className="factory-lane-empty">No cron executions recorded yet.</div>
        ) : (
          <div className="factory-cron-table-wrap">
            <table className="factory-cron-table">
              <thead>
                <tr>
                  <th>Scheduled</th>
                  <th>Job</th>
                  <th>Status</th>
                  <th>Summary</th>
                  <th>Timestamps</th>
                </tr>
              </thead>
              <tbody>
                {cronRuns.map((run) => {
                  const job = cronMap.get(run.jobId);
                  return (
                    <tr key={run.id}>
                      <td>{safeTimestamp(run.scheduledFor)}</td>
                      <td>{job ? job.name : `Job #${run.jobId}`}</td>
                      <td>
                        <span className="factory-pill" data-tone={cronStatusTone[run.status]}>
                          {run.status}
                        </span>
                      </td>
                      <td className="factory-cron-summary">{run.summary || "—"}</td>
                      <td>
                        <div>Start: {safeTimestamp(run.startedAt)}</div>
                        {run.finishedAt && <div>End: {safeTimestamp(run.finishedAt)}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Modal>
  );
}
