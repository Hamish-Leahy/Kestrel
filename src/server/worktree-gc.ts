import type { Worktree } from "../shared/model";
import { Problem, type Tracker } from "./tracker";
import { removeWorktree, worktrees } from "./worktrees";

const DEFAULT_MIN_IDLE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_REMOVALS = 50;
const FACTORY_BRANCH = /^kestrel\/[a-z0-9]+-\d+-[a-f0-9]{8}$/;

export interface WorktreeGcOptions {
  project?: string;
  minIdleMs?: number;
  dryRun?: boolean;
  maxRemovals?: number;
  now?: number;
}

export interface WorktreeGcEntry {
  project: string;
  path: string;
  branch: string;
  bytes: number;
  reason: string;
}

export interface WorktreeGcReport {
  scanned: number;
  removed: WorktreeGcEntry[];
  skipped: WorktreeGcEntry[];
  freedBytes: number;
  errors: string[];
}

interface LinkedIssue {
  key: string;
  project: string;
  status: string;
  archived: number;
}

function linkedIssues(tracker: Tracker, tree: Worktree): LinkedIssue[] {
  return tracker.db
    .prepare(
      `SELECT DISTINCT i.key, i.project, i.status, i.archived
       FROM issues i
       WHERE i.key IN (
         SELECT key FROM resolution_sessions WHERE branch = ?
         UNION
         SELECT issueKey FROM factory_runs WHERE branch = ? OR worktreePath = ?
       )`,
    )
    .all(tree.branch, tree.branch, tree.path) as unknown as LinkedIssue[];
}

function hasActiveFactoryRun(tracker: Tracker, tree: Worktree, now: number): boolean {
  return Boolean(
    tracker.db
      .prepare(
        `SELECT 1 FROM factory_runs
         WHERE (branch = ? OR worktreePath = ?)
           AND (status IN ('queued', 'leased', 'running', 'retry_wait') OR leaseUntil > ?)`,
      )
      .get(tree.branch, tree.path, now),
  );
}

function hasActiveReview(tracker: Tracker, branch: string, now: number): boolean {
  return Boolean(
    tracker.db
      .prepare(
        `SELECT 1 FROM pull_requests
         WHERE branch = ? AND (status IN ('Publishing', 'Waiting', 'Resolving') OR lease > ?)`,
      )
      .get(branch, now),
  );
}

function skipReason(
  tree: Worktree,
  issues: LinkedIssue[],
  activeReview: boolean,
  activeFactoryRun: boolean,
  cutoff: number,
  atLimit: boolean,
): string | null {
  if (activeReview) return "Review in progress";
  if (activeFactoryRun) return "Active factory run";
  if (issues.length === 0) return "No linked issue in resolution_sessions";
  const open = issues.find(
    (issue) => issue.status !== "Done" && issue.status !== "Canceled" && !issue.archived,
  );
  if (open) return `Linked issue ${open.key} is ${open.status}`;
  if (!issues.some((issue) => issue.project === tree.project))
    return "Linked issue belongs to another project";
  if (tree.activity !== null && tree.activity > cutoff) return "Worktree was active recently";
  if (atLimit) return "Max removals limit reached";
  return null;
}

function entry(tree: Worktree, reason: string): WorktreeGcEntry {
  return {
    project: tree.project,
    path: tree.path,
    branch: tree.branch,
    bytes: tree.bytes ?? 0,
    reason,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function pruneFactoryWorktrees(
  tracker: Tracker,
  options: WorktreeGcOptions = {},
): Promise<WorktreeGcReport> {
  const minIdleMs = options.minIdleMs ?? DEFAULT_MIN_IDLE_MS;
  const dryRun = options.dryRun ?? false;
  const maxRemovals = options.maxRemovals ?? DEFAULT_MAX_REMOVALS;
  const now = options.now ?? Date.now();

  if (!Number.isFinite(minIdleMs) || minIdleMs < 0)
    throw new Problem("minIdleMs must be a non-negative finite number");
  if (!Number.isInteger(maxRemovals) || maxRemovals < 0)
    throw new Problem("maxRemovals must be a non-negative integer");
  if (!Number.isFinite(now)) throw new Problem("now must be a finite timestamp");

  const cutoff = now - minIdleMs;
  const projects = (options.project ? [tracker.project(options.project)] : tracker.projects()).filter(
    (project) => project.path,
  );

  const report: WorktreeGcReport = {
    scanned: 0,
    removed: [],
    skipped: [],
    freedBytes: 0,
    errors: [],
  };

  for (const project of projects) {
    let trees: Worktree[];
    try {
      trees = await worktrees(tracker, project.key, now);
    } catch (error) {
      report.errors.push(`${project.key}: ${errorMessage(error)}`);
      continue;
    }

    report.scanned += trees.length;
    const candidates = trees
      .filter((tree) => FACTORY_BRANCH.test(tree.branch))
      .sort((a, b) => (a.activity ?? 0) - (b.activity ?? 0) || a.path.localeCompare(b.path));

    for (const tree of candidates) {
      if (tree.protection) {
        report.skipped.push(entry(tree, tree.protection));
        continue;
      }

      const reason = skipReason(
        tree,
        linkedIssues(tracker, tree),
        hasActiveReview(tracker, tree.branch, now),
        hasActiveFactoryRun(tracker, tree, now),
        cutoff,
        report.removed.length >= maxRemovals,
      );
      if (reason) {
        report.skipped.push(entry(tree, reason));
        continue;
      }

      if (!dryRun) {
        try {
          await removeWorktree(
            tracker,
            {
              project: tree.project,
              path: tree.path,
              head: tree.head,
              branch: tree.branch,
              identity: tree.identity,
            },
            now,
          );
        } catch (error) {
          report.errors.push(`${tree.project} ${tree.branch}: ${errorMessage(error)}`);
          continue;
        }
      }

      const bytes = tree.bytes ?? 0;
      report.removed.push(
        entry(
          tree,
          dryRun ? "Eligible for removal (dry run)" : "Removed idle worktree for closed issue",
        ),
      );
      report.freedBytes += bytes;
    }
  }

  return report;
}
