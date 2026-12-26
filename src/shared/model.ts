import { z } from "zod";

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
export const changes = z
  .strictObject({
    title: issueFields.shape.title.optional(),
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
  sessionStatus?: string | null;
  jobStatus?: string | null;
  jobError?: string | null;
  prStatus?: "Publishing" | "Waiting" | "Needs attention" | "Merged" | null;
  prMessage?: string | null;
  prNumber?: number | null;
  prRepo?: string | null;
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
  projects: Project[];
  issues: Issue[];
  name: string;
  revision: number;
  alerts: ReviewAlert[];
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

export const preferences = z.object({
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
  destination: workspace.default("hld"),
  github: z.boolean().default(false),
  includeClosed: z.boolean().default(true),
  interval: z.number().int().min(1).max(1440).default(15),
  gitLimit: z.number().int().min(10).max(500).default(150),
  aiWrites: z.boolean().default(true),
  aiClaims: z.boolean().default(true),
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
  workspace: string;
  message: string;
  time: string;
}
export interface Session {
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
