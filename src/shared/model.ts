import { z } from "zod";

export const displayName = z.string().trim().min(1, "Enter your name").max(60);
export const databasePassword = z
  .string()
  .min(12, "Use at least 12 characters")
  .max(256)
  .refine((value) => value.trim().length > 0 && !value.includes("\0"), "Choose a non-blank password");
export const setupAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    password: databasePassword,
    examples: z.boolean().default(false),
  }),
  z.strictObject({ action: z.literal("unlock"), password: databasePassword }),
  z.strictObject({ action: z.literal("finish"), name: displayName }),
  z.strictObject({ action: z.literal("access"), enabled: z.boolean() }),
  z.strictObject({ action: z.literal("install"), client: z.enum(["claude", "gemini", "chatgpt"]) }),
]);
export type SetupAction = z.infer<typeof setupAction>;
export type McpConfig = { command: string; args: string[]; env?: Record<string, string> };
export interface SetupState {
  stage: "create" | "unlock" | "profile" | "ready";
  database: string;
  enabled: boolean;
  clients: string[];
  config?: McpConfig;
}

export const defaultWorkspace = "personal";
export const workspace = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const logo = z
  .string()
  .max(125000)
  .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/)
  .nullable();
export const spaceInfo = z.object({ name: z.string().trim().min(1).max(42), logo });
export type SpaceInfo = z.infer<typeof spaceInfo> & { id: string };

export type Workspace = z.infer<typeof workspace>;
export const statuses = ["Backlog", "Todo", "In progress", "In review", "Done", "Canceled"] as const;
export const priorities = ["Urgent", "High", "Medium", "Low", "None"] as const;
export const assignees = ["Me", "AI", "Unassigned"] as const;
export const icons = [
  "kestrel",
  "globe",
  "layers",
  "box",
  "code",
  "zap",
  "terminal",
  "hexagon",
] as const;
export const status = z.enum(statuses);
export const priority = z.enum(priorities);
export const assignee = z.enum(assignees);
export const projectKey = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9]{1,9}$/, "Use a 2–10 character project prefix starting with a letter");
export const issueKey = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/, "Use an issue key like KES-1");
export const issueFields = z
  .object({
    title: z.string().trim().min(1).max(240),
    description: z.string().trim().max(50000).default(""),
    status: status.default("Todo"),
    priority: priority.default("None"),
    assignee: assignee.default("Unassigned"),
    reviewer: z.string().trim().max(80).nullable().optional(),
    labels: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
    due: z.iso.date().nullable().default(null),
    parent: issueKey.nullable().default(null),
    blockedBy: issueKey.nullable().default(null),
  })
  .strict();
export const createIssue = issueFields.extend({ project: projectKey });
export const createIssues = z.strictObject({ items: z.array(createIssue).min(1).max(25) });
export const roadmapKinds = ["Idea", "Feature", "Task", "Bug", "Research", "Note"] as const;
export const planKinds = [...roadmapKinds, "Documentation"] as const;
export const itemType = z.enum(["Issue", ...planKinds]);
export type ItemType = z.infer<typeof itemType>;
export const horizons = ["Now", "Next", "Later"] as const;
export const createPlan = z.strictObject({
  kind: z.enum(planKinds).default("Idea"),
  assignee: assignee.default("Me"),
  title: issueFields.shape.title,
  description: z.string().trim().max(40000).default(""),
  criteria: z.string().trim().max(8000).default(""),
  horizon: z.enum(horizons).default("Later"),
  priority: priority.default("None"),
  project: projectKey.nullable().default(null),
});
export const planId = z.number().int().positive();
export const planVersion = z.strictObject({ id: planId, version: z.number().int().positive() });
// Unwrap defaults so partial changes never reset fields the caller omitted.
export const planChanges = z
  .strictObject({
    kind: z.enum(planKinds).optional(),
    assignee: assignee.optional(),
    title: issueFields.shape.title.optional(),
    description: createPlan.shape.description.unwrap().optional(),
    criteria: createPlan.shape.criteria.unwrap().optional(),
    horizon: z.enum(horizons).optional(),
    priority: priority.optional(),
    project: projectKey.nullable().optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "Provide at least one change");
export const updatePlan = planVersion.extend({ changes: planChanges });
export const promotePlan = planVersion.extend({ project: projectKey });
export const searchPlans = z.strictObject({
  query: z.string().trim().max(300).optional(),
  needsReview: z.boolean().optional(),
  assignee: assignee.optional(),
  kind: z.enum(planKinds).optional(),
  horizon: z.enum(horizons).optional(),
  project: projectKey.optional(),
  includeArchived: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(30),
  offset: z.number().int().nonnegative().default(0),
});
export type PlanDraft = z.infer<typeof createPlan>;
export type PlanKind = PlanDraft["kind"];
export type Horizon = PlanDraft["horizon"];
export interface Plan extends PlanDraft {
  id: number;
  createdBy: string;
  reviewSource: string | null;
  version: number;
  archived: boolean;
  issue: string | null;
  created: string;
  updated: string;
}
export const issueStage = { Now: "In progress", Next: "Todo", Later: "Backlog" } as const;
export function planDescription(plan: PlanDraft) {
  return [plan.description, plan.criteria && `## Acceptance criteria\n\n${plan.criteria}`]
    .filter(Boolean)
    .join("\n\n");
}
export const providers = [
  {
    id: "codex",
    name: "Codex",
    models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-luna"],
  },
  {
    id: "codex_2",
    name: "Codex 2",
    models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
  },
  {
    id: "claudeAgent",
    name: "Claude Code",
    models: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
  },
  { id: "cursor", name: "Cursor", models: ["default", "composer-2.5", "grok-4.7"] },
  {
    id: "antigravity",
    name: "Antigravity",
    models: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"],
  },
];
export const models = providers.flatMap((p) =>
  p.models.map((model) => ({ value: `${p.id}/${model}`, label: `${p.name} · ${model}` })),
);
export const modelSelection = z
  .string()
  .refine((value) => models.some((m) => m.value === value), "Choose a supported provider and model");
export function modelLabel(value: string) {
  return models.find((m) => m.value === value)?.label ?? value;
}
export const changes = z
  .strictObject({
    title: issueFields.shape.title.optional(),
    modelOverride: modelSelection.nullable().optional(),
    description: issueFields.shape.description.unwrap().optional(),
    status: status.optional(),
    priority: priority.optional(),
    assignee: assignee.optional(),
    reviewer: z.string().trim().max(80).nullable().optional(),
    labels: issueFields.shape.labels.unwrap().optional(),
    due: issueFields.shape.due.unwrap().optional(),
    parent: issueKey.nullable().optional(),
    blockedBy: issueKey.nullable().optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "Provide at least one change");
export const updateIssue = z.strictObject({
  key: issueKey,
  version: z.number().int().positive(),
  changes,
});
const issueRef = updateIssue.pick({ key: true, version: true });
export const archiveDone = z.strictObject({ issues: z.array(issueRef).min(1) });
const stopKind = z.enum(["queue", "claim", "merge", "session"]);
export const issueBatch = z
  .discriminatedUnion("action", [
    archiveDone.extend({ action: z.enum(["archive", "restore"]) }),
    archiveDone.extend({ action: z.literal("delete"), confirmation: z.string() }),
    z.strictObject({
      action: z.literal("stop"),
      issues: z.array(issueRef.extend({ target: stopKind })).min(1),
    }),
  ])
  .refine(({ issues }) => new Set(issues.map((i) => i.key)).size === issues.length, "Duplicate issue")
  .refine(
    (batch) => batch.action !== "delete" || batch.confirmation === `DELETE ${batch.issues.length}`,
    "Type the full confirmation",
  );
export type IssueBatch = z.infer<typeof issueBatch>;
export type StopTarget = Extract<IssueBatch, { action: "stop" }>["issues"][number];
export type StopResult = { authorize: string } | { failures: { key: string; message: string }[] };
const alertId = z.number().int().positive();
export const readAlert = z.union([
  z.strictObject({ id: alertId, seen: z.boolean().optional() }),
  z.strictObject({ ids: z.array(alertId).min(1) }),
]);
export const comment = z.strictObject({ key: issueKey, body: z.string().trim().min(1).max(20000) });
export const project = z.strictObject({
  key: projectKey,
  name: z.string().trim().min(1).max(60),
  icon: z.enum(icons),
  path: z.string().trim().max(2048).nullable(),
  logo: logo.optional(),
});
export const search = z.strictObject({
  query: z.string().trim().max(300).optional(),
  project: projectKey.optional(),
  status: status.optional(),
  assignee: assignee.optional(),
  priority: priority.optional(),
  label: z.string().max(32).optional(),
  includeArchived: z.boolean().default(false),
  includeExamples: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(30),
  offset: z.number().int().nonnegative().default(0),
});
export const searchAll = z.strictObject({ query: search.shape.query.unwrap().min(1) });
// Highlights wrap each matched term in these characters, which do not occur in ordinary text.
export const matchStart = "\u0001";
export const matchEnd = "\u0002";
export type SearchMatch = { title: string; excerpt: string } & (
  | { issue: string; plan: null }
  | { issue: null; plan: number }
);
export type Project = z.infer<typeof project>;
export type Draft = z.infer<typeof createIssue>;
export type Changes = z.infer<typeof changes>;
export type Status = z.infer<typeof status>;
export type Priority = z.infer<typeof priority>;
export type Assignee = z.infer<typeof assignee>;
export interface Issue extends Draft {
  key: string;
  version: number;
  created: string;
  updated: string;
  archived: boolean;
  example: boolean;
  agent: string | null;
  comments: number;
  source: string | null;
  modelOverride?: string | null;
  sessionModel?: string | null;
  sessionStatus?: string | null;
  jobStatus?: string | null;
  jobError?: string | null;
  prStatus?: "Publishing" | "Waiting" | "Needs attention" | "Resolving" | "Merged" | null;
  prMessage?: string | null;
  prNumber?: number | null;
  prRepo?: string | null;
  resolvingKey?: string | null;
}
export function stopTarget(i: Issue): StopTarget["target"] | undefined {
  if (i.prStatus === "Waiting") return "merge";
  if (
    i.sessionStatus &&
    ["running", "starting", "preparing", "queued", "Waiting for input"].includes(i.sessionStatus)
  )
    return "session";
  if (i.jobStatus === "Queued") return "queue";
  if (!i.sessionStatus && i.agent) return "claim";
}
export function removalBlock(i: Issue) {
  if (i.jobStatus === "Starting" || i.sessionStatus === "Starting")
    return `${i.key} is starting. Wait for T3 to connect and retry.`;
  if (i.prStatus === "Publishing") return `Wait for ${i.key} to finish publishing.`;
  if (i.prStatus === "Waiting" || stopTarget(i) === "session")
    return `Use Force stop on ${i.key} before archiving or deleting this selection.`;
}
export interface MergeConflict {
  main: string;
  files: string[];
  pulls: { number: number; title: string; state: "OPEN" | "MERGED"; sha: string; files: string[] }[];
  peers: Deconflict["peers"];
  partial: boolean;
  blocked?: string;
}
export interface ReviewPlan {
  repo: string;
  branch: string;
  head: string;
  tree: string;
  base: string;
  files: string[];
  stats: string;
  title: string;
  body: string;
  conflict?: MergeConflict;
}
export const approval = z.strictObject({
  key: issueKey,
  version: z.number().int().positive(),
  repo: z.string().min(1).max(260),
  branch: z.string().min(1).max(150),
  head: z.string().regex(/^[a-f0-9]{40,64}$/),
  tree: z.string().regex(/^[a-f0-9]{40,64}$/),
  base: z.string().regex(/^[a-f0-9]{40,64}$/),
  title: z
    .string()
    .trim()
    .min(1)
    .max(250)
    .regex(/^[^\r\n]+$/),
  body: z.string().trim().min(1).max(60000),
});
export type Approval = z.infer<typeof approval>;
export const deconflict = approval.omit({ title: true, body: true }).extend({
  number: z.number().int().positive(),
  main: approval.shape.head,
  peers: z
    .array(
      approval.pick({ key: true, version: true, head: true }).extend({
        number: z.number().int().positive(),
      }),
    )
    .max(50),
});
export type Deconflict = z.infer<typeof deconflict>;
export interface Event {
  id: number;
  key: string;
  actor: string;
  kind: "created" | "changed" | "comment" | "claimed" | "git";
  body: string;
  time: string;
}
export interface GitRef {
  project: string;
  type: "commit" | "branch";
  id: string;
  title: string;
  author: string;
  date: string;
  keys: string[];
}
export interface Repository {
  project: string;
  branch: string;
  dirty: number;
  error?: string;
  refs: GitRef[];
}
export interface State {
  workspace: Workspace;
  spaces: SpaceInfo[];
  options: Options;
  archivedProjects: Project[];
  archivedProjectItems: { project: string; kind: ItemType; title: string; key: string | null }[];
  projects: Project[];
  plans: Plan[];
  issues: Issue[];
  name: string;
  revision: number;
  alerts: ReviewAlert[];
  recentAlerts: ReviewAlert[];
  alertCursor: number;
  backup: BackupRun | null;
}
export interface Detail {
  issue: Issue;
  events: Event[];
}
export const closed = (issue: Issue) => issue.status === "Done" || issue.status === "Canceled";
export function branchName(issue: Issue) {
  const slug = issue.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 55)
    .replace(/^-|-$/g, "");
  return slug ? `${issue.key.toLowerCase()}-${slug}` : issue.key.toLowerCase();
}

export interface Discovered {
  name: string;
  path: string;
  paths: string[];
  relative: string;
  prefix: string;
}
export interface Discovery {
  root: string;
  repositories: Discovered[];
  checked: string;
  skipped: number;
  limited: boolean;
}

export const backupRetention = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("count"), count: z.number().int().min(1).max(1000) }),
  z.object({ kind: z.literal("days"), days: z.number().int().min(1).max(3650) }),
]);
export type BackupRetention = z.infer<typeof backupRetention>;
export const backupSchedule = z.object({
  enabled: z.boolean(),
  intervalHours: z.number().int().min(1).max(720),
  retention: backupRetention,
});
export type BackupSchedule = z.infer<typeof backupSchedule>;
export type BackupRun =
  | { state: "running"; startedAt: string }
  | { state: "ok"; startedAt: string; finishedAt: string; path: string }
  | { state: "failed"; startedAt: string; finishedAt: string; error: string };
export interface BackupStatus {
  last: BackupRun | null;
  next: string | null;
  folder: string;
  bytes: number;
  snapshots: number;
}

export const preferences = z.object({
  defaultModel: modelSelection.default("codex/gpt-6.3-astra"),
  lastItemType: itemType.optional(),
  t3Enabled: z.boolean().default(true),
  autoStart: z.boolean().default(true),
  reviewers: z.string().max(1200).default(""),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  theme: z.enum(["Light", "Dark", "System"]).default("Light"),
  accent: z.enum(["Orange", "Indigo", "Ocean", "Forest", "Rose"]).default("Orange"),
  compact: z.boolean().default(false),
  hideDone: z.boolean().default(false),
  showLabels: z.boolean().default(true),
  showProject: z.boolean().default(true),
  sidebarLimit: z.number().int().min(3).max(100).default(7),
  defaultStatus: status.default("Todo"),
  defaultPriority: priority.default("None"),
  defaultAssignee: assignee.default("Unassigned"),
  template: z.string().max(6000).default(""),
  defaultLabels: z.string().max(240).default(""),
  roots: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .regex(/^(~\/|\/)/),
    )
    .min(1)
    .max(16)
    .default(["~/Desktop/Code"]),
  autoConnect: z.boolean().default(false),
  destination: workspace.default(defaultWorkspace),
  github: z.boolean().default(false),
  includeClosed: z.boolean().default(true),
  interval: z.number().int().min(1).max(1440).default(15),
  gitLimit: z.number().int().min(10).max(500).default(150),
  desktopMcp: z.boolean().default(false),
  aiWrites: z.boolean().default(true),
  aiClaims: z.boolean().default(true),
  backups: backupSchedule.default({
    enabled: false,
    intervalHours: 24,
    retention: { kind: "count", count: 14 },
  }),
});
export type Options = z.infer<typeof preferences>;
export interface SyncReport {
  running: boolean;
  checked: string;
  scanned: number;
  connected: number;
  remotes: number;
  imported: number;
  updated: number;
  errors: string[];
}
export interface ReviewAlert {
  id: number;
  key: string;
  title: string;
  status: Status;
  workspace: string;
  message: string;
  time: string;
}
export interface Session {
  model: string;
  /** Only returned on a live T3 check. Never stored as an issue comment. */
  reply?: string;
  reason?: string | null;
  key: string;
  thread: string | null;
  branch: string;
  started: string;
  status: string;
  link: string | null;
}

export const usageQuery = z.strictObject({
  project: projectKey.optional(),
  days: z.number().int().min(1).max(90).default(30),
});

export const worktreeRemoval = z.object({
  project: projectKey,
  path: z.string().min(1),
  head: z.string().regex(/^[a-f0-9]{40,64}$/),
  branch: z.string().min(1),
  identity: z.string().min(1),
});
export type Worktree = z.infer<typeof worktreeRemoval> & {
  bytes: number | null;
  activity: number | null;
  protection: string;
};

const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const diffRequest = z.discriminatedUnion("type", [
  z.object({ key: issueKey, type: z.literal("commit"), id: revision }),
  z.object({ key: issueKey, type: z.literal("branch"), id: revision, title: z.string() }),
  approval
    .pick({ key: true, version: true, base: true, head: true, tree: true })
    .extend({ type: z.literal("review") }),
]);
export type DiffRequest = z.infer<typeof diffRequest>;
export interface FileDiff {
  path: string;
  patch: string;
}
export interface ChangeSet {
  base: string;
  target: string;
  files: FileDiff[];
}

export const factoryModes = ["running", "draining", "paused"] as const;
export const factoryMode = z.enum(factoryModes);
export type FactoryMode = z.infer<typeof factoryMode>;

export const factoryAutonomies = ["supervised", "auto_pr", "auto_merge"] as const;
export const factoryAutonomy = z.enum(factoryAutonomies);
export type FactoryAutonomy = z.infer<typeof factoryAutonomy>;

export const factoryStages = ["implement", "verify", "review", "integrate", "deconflict"] as const;
export const factoryStage = z.enum(factoryStages);
export type FactoryStage = z.infer<typeof factoryStage>;

export const factoryRunStatuses = [
  "queued",
  "leased",
  "running",
  "passed",
  "failed",
  "retry_wait",
  "needs_human",
  "canceled",
] as const;
export const factoryRunStatus = z.enum(factoryRunStatuses);
export type FactoryRunStatus = z.infer<typeof factoryRunStatus>;

export const activeRunStatuses: readonly FactoryRunStatus[] = [
  "queued",
  "leased",
  "running",
  "retry_wait",
];
export const runningRunStatuses: readonly FactoryRunStatus[] = ["leased", "running"];

export const factoryLanes = [
  "queue",
  "implementing",
  "verifying",
  "needs_human",
  "merge_queue",
  "shipped",
] as const;
export const factoryLane = z.enum(factoryLanes);
export type FactoryLane = z.infer<typeof factoryLane>;

export const cronKinds = [
  "dispatch_sweep",
  "repo_audit",
  "pr_integrate",
  "worktree_gc",
  "custom_agent",
] as const;
export const cronKind = z.enum(cronKinds);
export type CronKind = z.infer<typeof cronKind>;

export const cronRunStatuses = ["running", "ok", "failed", "skipped"] as const;
export const cronRunStatus = z.enum(cronRunStatuses);
export type CronRunStatus = z.infer<typeof cronRunStatus>;

export const factoryConfigInput = z.strictObject({
  project: projectKey.nullable().default(null),
  mode: factoryMode.default("paused"),
  autonomy: factoryAutonomy.default("supervised"),
  maxConcurrency: z.number().int().min(1).max(64).default(4),
  providerPool: z.array(modelSelection).min(1).max(16).default(["codex/gpt-6.3-astra"]),
  verifyCommand: z.string().trim().max(500).default(""),
  reviewModel: modelSelection.nullable().default(null),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  dailyBudgetUsd: z.number().positive().max(10000).nullable().default(null),
  allowImportedAutoMerge: z.boolean().default(false),
});
export interface FactoryConfig extends z.infer<typeof factoryConfigInput> {
  id: string;
  workspace: Workspace;
  updated: string;
}

export const factoryModeInput = z.strictObject({
  project: projectKey.nullable().optional(),
  mode: factoryMode,
});

export interface FactoryRun {
  id: number;
  issueKey: string;
  stage: FactoryStage;
  attempt: number;
  maxAttempts: number;
  status: FactoryRunStatus;
  provider: string | null;
  model: string | null;
  threadId: string | null;
  branch: string | null;
  worktreePath: string | null;
  baseSha: string | null;
  headSha: string | null;
  treeSha: string | null;
  leaseUntil: number;
  nextRetryAt: string | null;
  costUsd: number | null;
  summary: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export const factoryEnqueueInput = z.strictObject({
  keys: z.array(issueKey).min(1).max(200),
  stage: factoryStage.default("implement"),
  modelOverride: modelSelection.nullable().optional(),
});

export const factoryRunActionInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("dispatch_now"), key: issueKey }),
  z.strictObject({ action: z.literal("retry"), key: issueKey }),
  z.strictObject({ action: z.literal("cancel"), key: issueKey }),
  z.strictObject({ action: z.literal("promote_merge"), key: issueKey }),
  z.strictObject({ action: z.literal("move_lane"), key: issueKey, lane: factoryLane }),
]);
export type FactoryRunAction = z.infer<typeof factoryRunActionInput>;

export const cronJobInput = z.strictObject({
  project: projectKey.nullable().default(null),
  name: z.string().trim().min(1).max(80),
  schedule: z.string().trim().min(1).max(120),
  kind: cronKind,
  prompt: z.string().trim().max(8000).default(""),
  modelOverride: modelSelection.nullable().default(null),
  enabled: z.boolean().default(true),
});

export const cronJobUpdate = z.strictObject({
  id: z.number().int().positive(),
  project: projectKey.nullable().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  schedule: z.string().trim().min(1).max(120).optional(),
  kind: cronKind.optional(),
  prompt: z.string().trim().max(8000).optional(),
  modelOverride: modelSelection.nullable().optional(),
  enabled: z.boolean().optional(),
});

export interface CronJob extends z.infer<typeof cronJobInput> {
  id: number;
  workspace: Workspace;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: CronRunStatus | null;
  lastError: string | null;
  updated: string;
}

export interface CronRun {
  id: number;
  jobId: number;
  scheduledFor: string;
  status: CronRunStatus;
  summary: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface ProviderHealth {
  provider: string;
  activeRuns: number;
  cooldownUntil: string | null;
  usedPercent: number | null;
  resetsAt: string | null;
  status: "healthy" | "cooldown" | "exhausted";
}

export interface ThreadSnapshot {
  threadId: string;
  status: string;
  branch: string | null;
  pendingRequestCount: number;
  updatedAt: string | null;
}

export interface FactoryCard {
  issue: Issue;
  lane: FactoryLane;
  latestRun: FactoryRun | null;
  runsCount: number;
  blocked: boolean;
}

export interface FactoryTelemetry {
  activeRuns: number;
  maxConcurrency: number;
  queuedRuns: number;
  needsHuman: number;
  mergeQueue: number;
  shippedToday: number;
  spendTodayUsd: number;
  dailyBudgetUsd: number | null;
  providers: ProviderHealth[];
}

export interface FactorySnapshot {
  workspace: Workspace;
  revision: number;
  updatedAt: string;
  configs: FactoryConfig[];
  cards: FactoryCard[];
  runs: FactoryRun[];
  crons: CronJob[];
  cronRuns: CronRun[];
  telemetry: FactoryTelemetry;
}

const activeSessionStatuses: readonly string[] = ["running", "starting", "preparing", "queued"];
const failedSessionStatuses: readonly string[] = ["Failed", "Stopped", "Out of credits", "Rate limited"];

export function factoryLaneFor(
  issue: Issue,
  latestRun: FactoryRun | null,
  blocked = false,
): FactoryLane {
  if (issue.status === "Done" || issue.prStatus === "Merged") return "shipped";
  if (latestRun?.status === "needs_human" || issue.sessionStatus === "Waiting for input")
    return "needs_human";
  const hasActiveRun = Boolean(latestRun && activeRunStatuses.includes(latestRun.status));
  if (latestRun && hasActiveRun && (latestRun.stage === "integrate" || latestRun.stage === "deconflict"))
    return "merge_queue";
  if (latestRun && hasActiveRun && (latestRun.stage === "verify" || latestRun.stage === "review"))
    return "verifying";
  if (
    latestRun &&
    latestRun.stage === "implement" &&
    (latestRun.status === "leased" ||
      latestRun.status === "running" ||
      latestRun.status === "retry_wait")
  )
    return "implementing";
  if (issue.prStatus === "Needs attention") return "needs_human";
  if (issue.prStatus === "Publishing" || issue.prStatus === "Waiting" || issue.prStatus === "Resolving")
    return "merge_queue";
  if (issue.status === "In review") return "needs_human";
  const normalizedSessionStatus = issue.sessionStatus?.toLowerCase();
  if (normalizedSessionStatus && activeSessionStatuses.includes(normalizedSessionStatus))
    return "implementing";
  if (
    !hasActiveRun &&
    ((issue.sessionStatus && failedSessionStatuses.includes(issue.sessionStatus)) ||
      issue.jobStatus === "Launch failed")
  )
    return "needs_human";
  if (latestRun?.status === "failed") return "needs_human";
  if (blocked && issue.status !== "Backlog" && issue.status !== "Todo") return "needs_human";
  return "queue";
}
