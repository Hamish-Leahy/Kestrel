import { isDeepStrictEqual } from "node:util";
import {
  type Approval,
  closed,
  type Deconflict,
  type DiffRequest,
  type Issue,
  type MergeConflict,
} from "../shared/model";
import { conflictReport } from "./conflicts";
import { readDiff } from "./git";
import {
  checkSnapshot,
  command,
  commitChanges,
  inspectChanges,
  planFor,
  pushBranch,
  type Snapshot,
} from "./review-git";
import type { Database } from "./storage";
import { transaction } from "./storage";
import { githubOrigin } from "./sync";
import { resolveConflicts, reviewReport, session } from "./t3";
import { Problem, Tracker } from "./tracker";

interface Pull {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  baseRefOid: string;
  isCrossRepository: boolean;
  isDraft: boolean;
  mergeStateStatus: string;
  reviewDecision: string;
  statusCheckRollup: { status?: string; conclusion?: string; state?: string }[];
  mergeCommit?: { oid: string };
}
interface Job {
  key: string;
  repo: string;
  branch: string;
  sha: string;
  number: number | null;
}
const fields =
  "number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup,mergeCommit";
const gh = (args: string[], input?: string) => command("gh", args, undefined, input);
const github = {
  report: reviewReport,
  conflicts: conflictReport,
  resolve: resolveConflicts,
  push: pushBranch,
  async canonical(repo: string): Promise<string> {
    // GET follows GitHub repository moves. A POST to the old slug returns 307.
    const name = await gh(["api", "--hostname", "github.com", `repos/${repo}`, "--jq", ".full_name"]);
    const slug = githubOrigin(`https://github.com/${name}`);
    if (!slug || slug !== name.toLowerCase())
      throw new Problem("Could not verify the GitHub repository name.");
    return slug;
  },
  async find(repo: string, branch: string): Promise<Pull | undefined> {
    const list: Pull[] = JSON.parse(
      await gh([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "all",
        "--head",
        branch,
        "--base",
        "main",
        "--json",
        fields,
      ]),
    );
    return list.find((p) => p.isCrossRepository === false && p.headRefName === branch);
  },
  async create(repo: string, approval: Approval): Promise<number> {
    const { title, body, branch: head } = approval;
    const pull = JSON.parse(
      await gh(
        ["api", "--method", "POST", `repos/${repo}/pulls`, "--input", "-"],
        JSON.stringify({ title, body, head, base: "main" }),
      ),
    );
    if (!Number.isSafeInteger(pull.number) || pull.number < 1)
      throw new Problem("GitHub did not confirm a PR number. Retry to reconnect.");
    return pull.number;
  },
  async read(repo: string, number: number): Promise<Pull> {
    return JSON.parse(await gh(["pr", "view", String(number), "--repo", repo, "--json", fields]));
  },
  async merge(repo: string, number: number, sha: string) {
    const options = JSON.parse(await gh(["api", `repos/${repo}`]));
    const method = options.allow_squash_merge
      ? "--squash"
      : options.allow_merge_commit
        ? "--merge"
        : options.allow_rebase_merge
          ? "--rebase"
          : null;
    if (!method) throw new Problem("This repository has no available merge method.");
    await gh(["pr", "merge", String(number), "--repo", repo, "--match-head-commit", sha, method]);
  },
};
function eligible(tracker: Tracker, key: string, version: number) {
  const issue = tracker.get(key);
  const current = session(tracker, key);
  const root = tracker.project(issue.project).path;
  if (
    tracker.actor !== "You" ||
    issue.archived ||
    issue.example ||
    issue.assignee !== "AI" ||
    issue.status !== "In review" ||
    !issue.reviewer ||
    !current?.thread ||
    current.status !== "completed" ||
    !root
  )
    throw new Problem("Review a completed T3 session with a connected repository and a human reviewer.");
  if (
    issue.version !== version ||
    (issue.prStatus && issue.prStatus !== "Needs attention") ||
    tracker.db.prepare("SELECT 1 FROM pull_requests WHERE key=? AND lease>?").get(key, Date.now())
  )
    throw new Problem("This review changed. Refresh the issue before continuing.", 409);
  return { issue, current, root };
}
function blocked(tracker: Tracker, issue: Issue, changes: Snapshot) {
  if (!tracker.options().t3Enabled) return "Enable T3 sessions in Settings first.";
  if (issue.blockedBy && !closed(tracker.get(issue.blockedBy))) return "Resolve the blocker first.";
  if (!changes.worktree) return "Restore the linked T3 worktree to resolve conflicts.";
  if (changes.dirty) return "Commit or set aside worktree changes before starting T3.";
}
function guard(p: Pull, job: Job) {
  if (
    p.number !== job.number ||
    p.baseRefName !== "main" ||
    p.headRefName !== job.branch ||
    p.isCrossRepository !== false ||
    p.headRefOid !== job.sha
  )
    throw new Problem(
      "The PR branch, destination or commit differs from your review. Review the latest changes.",
    );
  if (p.state === "CLOSED")
    throw new Problem("The PR was closed without merging. Reopen it on GitHub to continue.");
  if (p.isDraft) throw new Problem("The PR is still a draft. Mark it ready on GitHub to continue.");
}
export function pendingReason(p: Pull) {
  if (p.reviewDecision === "CHANGES_REQUESTED")
    throw new Problem("A GitHub reviewer requested changes.");
  if (p.mergeStateStatus === "DIRTY")
    throw new Problem("Resolve merge conflicts on the issue branch, then review again.");
  if (p.mergeStateStatus === "BEHIND")
    throw new Problem("Update the issue branch with main and review it again.");
  const checks = (p.statusCheckRollup ?? []).map((c) => c.conclusion || c.state || c.status);
  if (
    checks.some((c) =>
      [
        "ERROR",
        "FAILURE",
        "CANCELLED",
        "TIMED_OUT",
        "ACTION_REQUIRED",
        "STARTUP_FAILURE",
        "STALE",
      ].includes(c ?? ""),
    )
  )
    throw new Problem("A GitHub check failed or needs attention. Resolve it before retrying.");
  if (checks.some((c) => !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c ?? "")))
    return "Waiting for GitHub checks.";
  if (p.reviewDecision === "REVIEW_REQUIRED") return "Waiting for required GitHub approvals.";
  if (p.mergeStateStatus === "BLOCKED") return "Waiting for repository requirements.";
  if (!["CLEAN", "HAS_HOOKS"].includes(p.mergeStateStatus))
    return "Waiting for GitHub to confirm mergeability.";
  return "";
}
const messageOf = (e: unknown) =>
  e instanceof Problem ? e.message : "Could not verify the GitHub response. Check access and retry.";
const lease = () => Date.now() + 5 * 60 * 1000;

export class Reviews {
  constructor(
    private db: Database,
    private host = github,
  ) {}
  private async inspect({ root, issue, current }: ReturnType<typeof eligible>) {
    const changes = await inspectChanges(root, issue, current);
    const repo = await this.host.canonical(changes.repo);
    if (issue.source) {
      const source = githubOrigin(issue.source.replace(/\/issues\/\d+$/, ""));
      if (
        !source ||
        (source !== changes.originRepo &&
          source !== repo &&
          (await this.host.canonical(source)) !== repo)
      )
        throw new Problem("The GitHub origin differs from the imported issue repository.");
    }
    return { ...changes, repo };
  }
  async diff(tracker: Tracker, request: Extract<DiffRequest, { type: "review" }>) {
    const { root, base, head, tree } = await this.inspect(
      eligible(tracker, request.key, request.version),
    );
    if (base !== request.base || head !== request.head || tree !== request.tree)
      throw new Problem("Changes have moved. Reload the review to see the latest diff.");
    return readDiff(root, base, tree);
  }
  private async conflictingMain(issue: Issue, s: Snapshot) {
    if (!issue.prNumber || issue.prStatus !== "Needs attention" || issue.prRepo !== s.repo) return;
    // Once the local branch has a new merge commit, preview that work instead
    // of offering to repair the still-conflicted, previously published head.
    const job = this.db.prepare("SELECT * FROM pull_requests WHERE key=?").get(issue.key) as unknown as
      | Job
      | undefined;
    if (!job || job.sha !== s.head || job.branch !== s.branch) return;
    const pull = await this.host.read(s.repo, issue.prNumber);
    if (pull.state !== "OPEN" || pull.mergeStateStatus !== "DIRTY") return;
    guard(pull, job);
    if (!/^[a-f0-9]{40,64}$/.test(pull.baseRefOid))
      throw new Problem("Could not verify main. Reload the review.");
    return pull.baseRefOid;
  }
  private linkedReviews(issue: Issue, conflict: MergeConflict) {
    // A title, branch or issue mention is not proof that a PR belongs to a ticket.
    const open = new Map(conflict.pulls.filter((p) => p.state === "OPEN").map((p) => [p.number, p.sha]));
    const rows = this.db
      .prepare(`
      SELECT i.key,i.version,pr.number FROM pull_requests pr JOIN issues i ON i.key=pr.key
      WHERE i.project=? AND pr.repo=? AND i.key<>? AND i.archived=0 AND i.example=0
        AND i.status='In review' AND pr.status<>'Merged' ORDER BY i.key`)
      .all(issue.project, issue.prRepo ?? "", issue.key);
    return rows.flatMap((row) => {
      const number = Number(row.number);
      const head = open.get(number);
      return head ? [{ key: String(row.key), version: Number(row.version), number, head }] : [];
    });
  }
  async preview(tracker: Tracker, key: string, version: number) {
    const context = eligible(tracker, key, version);
    const { issue, current } = context;
    const changes = await this.inspect(context);
    const main = await this.conflictingMain(issue, changes);
    const plan = planFor(changes, issue, main ? "" : await this.host.report(current));
    if (main && issue.prNumber) {
      plan.conflict = await this.host.conflicts(changes, issue.prNumber, main);
      plan.conflict.peers = this.linkedReviews(issue, plan.conflict);
      plan.conflict.blocked = blocked(tracker, issue, changes);
    }
    const row = this.db
      .prepare("SELECT draft FROM pull_requests WHERE key=? AND number IS NULL")
      .get(key);
    if (row?.draft) {
      const saved = JSON.parse(String(row.draft)) as Approval;
      if (saved.tree === plan.tree && saved.repo === plan.repo && saved.version === version)
        return { ...plan, title: saved.title, body: saved.body };
    }
    return plan;
  }
  async deconflict(tracker: Tracker, input: Deconflict) {
    const { key, version, number, main, repo, branch, head } = input;
    const context = eligible(tracker, key, version);
    const { issue, current, root } = context;
    const validate = (s: Snapshot) => {
      checkSnapshot(s, input);
      const reason = blocked(tracker, issue, s);
      if (reason) throw new Problem(reason);
    };
    const changes = await this.inspect(context);
    validate(changes);
    if (issue.prNumber !== number || (await this.conflictingMain(issue, changes)) !== main)
      throw new Problem("The PR or conflict changed. Reload the review.", 409);
    const conflict = await this.host.conflicts(changes, number, main);
    // The scan can take time. Pin the dispatch to the same worktree and both
    // commits, then reserve it across processes before contacting T3.
    const [latest, pull] = await Promise.all([this.inspect(context), this.host.read(repo, number)]);
    const job = { key, number, repo, branch, sha: head };
    guard(pull, job);
    if (
      pull.state !== "OPEN" ||
      pull.mergeStateStatus !== "DIRTY" ||
      pull.baseRefOid !== main ||
      latest.worktree !== changes.worktree
    )
      throw new Problem("The PR or worktree changed. Reload the review.", 409);
    const until = lease();
    const keys = transaction(this.db, () => {
      const fresh = eligible(tracker, key, version);
      validate(latest);
      if (
        fresh.root !== root ||
        fresh.current.thread !== current.thread ||
        fresh.current.branch !== branch
      )
        throw new Problem("This review changed. Reload the review.", 409);
      const peers = this.linkedReviews(fresh.issue, conflict);
      if (!isDeepStrictEqual(peers, input.peers))
        throw new Problem("The affected issues changed. Reload the review.", 409);

      const reserve = this.db.prepare(`UPDATE pull_requests SET lease=?
        WHERE key=? AND repo=? AND number=? AND sha=? AND lease<? AND status IN ('Waiting','Needs attention')`);
      for (const item of [input, ...peers]) {
        const linked = tracker.get(item.key);
        if (
          linked.assignee !== "AI" ||
          linked.sessionStatus !== "completed" ||
          !reserve.run(until, item.key, repo, item.number, item.head, Date.now()).changes
        )
          throw new Problem(`${item.key} changed or is busy. Reload the review.`, 409);
      }
      return [key, ...peers.map((peer) => peer.key)];
    });
    try {
      await this.host.resolve(current, input, conflict);
    } catch (error) {
      this.db
        .prepare(
          "UPDATE pull_requests SET lease=0 WHERE key IN (SELECT value FROM json_each(?)) AND lease=?",
        )
        .run(JSON.stringify(keys), until);
      throw error;
    }
    transaction(this.db, () => {
      const now = new Date().toISOString();
      const message = `T3 is resolving conflicts for ${keys.join(", ")} on the ${key} branch. Each PR needs a fresh review.`;
      for (const affected of keys) {
        if (
          !this.db
            .prepare(
              "UPDATE pull_requests SET status='Resolving',resolvingKey=?,message=?,lease=0 WHERE key=? AND lease=?",
            )
            .run(key, message, affected, until).changes
        )
          throw new Problem("T3 accepted the request but the review changed. Refresh the issues.", 409);
        this.db
          .prepare(
            "UPDATE issues SET status='In progress',agent='T3 Code',updated=?,version=version+1 WHERE key=?",
          )
          .run(now, affected);
        this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(affected);
        this.event(
          affected,
          `Moved to In progress. ${message} PR #${number} targets main at ${main.slice(0, 10)}.`,
          "You",
        );
      }
      this.db
        .prepare("UPDATE resolution_sessions SET status='running',started=?,reason=NULL WHERE key=?")
        .run(now, key);
      tracker.touch();
    });
    return tracker.get(key);
  }
  private event(key: string, body: string, actor = "GitHub") {
    this.db
      .prepare("INSERT INTO events(key,actor,kind,body,time) VALUES(?,?,'git',?,?)")
      .run(key, actor, body, new Date().toISOString());
  }
  private finish(
    tracker: Tracker,
    key: string,
    status: NonNullable<Issue["prStatus"]>,
    message: string,
    merged?: Pull,
  ) {
    transaction(this.db, () => {
      const old = tracker.get(key);
      this.db
        .prepare("UPDATE pull_requests SET status=?,message=?,lease=0 WHERE key=?")
        .run(status, message, key);
      if (old.prStatus === status && old.prMessage === message) return;
      const now = new Date().toISOString();
      if (merged) {
        this.db
          .prepare("UPDATE issues SET status='Done',agent=NULL,version=version+1,updated=? WHERE key=?")
          .run(now, key);
        if (merged.mergeCommit?.oid)
          this.db.prepare("INSERT OR IGNORE INTO links VALUES(?,?)").run(key, merged.mergeCommit.oid);
        this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(key);
      }
      if (status === "Needs attention" || merged) {
        this.event(key, message);
        this.db
          .prepare("INSERT INTO alerts(key,message,time) VALUES(?,?,?)")
          .run(key, `${key} · ${message}`, now);
      }
      tracker.touch();
    });
  }
  async approve(tracker: Tracker, approval: Approval) {
    const { key, version } = approval;
    const context = eligible(tracker, key, version);
    const { issue, current, root } = context;
    const [s] = await Promise.all([this.inspect(context), this.host.report(current)]);
    const { repo, branch } = s;
    transaction(this.db, () => {
      if (eligible(tracker, key, version).root !== root || (issue.prNumber && issue.prRepo !== repo))
        throw new Problem("The repository changed. Check the project first.");
      this.db
        .prepare(`INSERT INTO pull_requests(key,repo,branch,sha,status,message,lease,draft)
        VALUES(?,?,?,'','Publishing','Preparing the reviewed commit…',?,?)
        ON CONFLICT(key) DO UPDATE SET repo=excluded.repo,branch=excluded.branch,status=excluded.status,
          message=excluded.message,lease=excluded.lease,draft=excluded.draft,sha=''`)
        .run(key, repo, branch, lease(), JSON.stringify(approval));
      tracker.touch();
    });
    try {
      const sha = await commitChanges(s, approval);
      this.db.prepare("UPDATE pull_requests SET sha=? WHERE key=?").run(sha, key);
      const prior = issue.prNumber
        ? await this.host.read(repo, issue.prNumber)
        : await this.host.find(repo, branch);
      if (
        prior &&
        (prior.baseRefName !== "main" ||
          prior.isCrossRepository !== false ||
          prior.headRefName !== branch ||
          prior.state === "CLOSED" ||
          prior.isDraft)
      )
        throw new Problem(
          "The previous pull request is closed, a draft, or has a different destination. Check it on GitHub.",
        );
      if (prior?.state !== "MERGED" && prior?.headRefOid !== sha)
        await this.host.push(root, s.originRepo, branch, sha);
      const number = prior?.number ?? (await this.host.create(repo, approval));
      transaction(this.db, () => {
        this.db
          .prepare(
            "UPDATE pull_requests SET number=?,message='Checking GitHub requirements…',lease=?,draft=NULL,checkAfter=? WHERE key=?",
          )
          .run(number, lease(), prior?.headRefOid === sha ? 0 : Date.now() + 30000, key);
        this.db.prepare("UPDATE alerts SET seen=1 WHERE key=?").run(key);
        this.event(
          key,
          `Reviewed for ${issue.reviewer}. Approved ${sha.slice(0, 10)} for https://github.com/${repo}/pull/${number} → main.`,
          "You",
        );
        tracker.touch();
      });
      await this.reconcile(tracker, { key, number, sha, branch, repo });
    } catch (error) {
      this.finish(tracker, key, "Needs attention", messageOf(error));
    }
    return tracker.get(key);
  }
  private async reconcile(tracker: Tracker, job: Job) {
    const { repo, key, sha, number } = job;
    if (!number) throw new Problem("No PR number was saved. Retry to reconnect.");
    const read = async () => {
      const p = await this.host.read(repo, number);
      guard(p, job);
      if (p.state === "MERGED") {
        this.finish(tracker, key, "Merged", `PR #${number} merged into main. Moved to Done.`, p);
        return;
      }
      if (p.state !== "OPEN") throw new Problem("GitHub did not confirm an open pull request.");
      return p;
    };
    const p = await read();
    if (!p) return;
    if (tracker.get(key).sessionStatus !== "completed")
      throw new Problem("T3 resumed. Review the new work before merging.");
    const reason = pendingReason(p);
    if (reason) return this.finish(tracker, key, "Waiting", reason);
    // Workflows may register after GitHub first reports a clean PR.
    if (
      !p.statusCheckRollup?.length &&
      this.db.prepare("SELECT 1 FROM pull_requests WHERE key=? AND checkAfter>?").get(key, Date.now())
    )
      return this.finish(tracker, key, "Waiting", "Waiting for GitHub checks to start.");
    try {
      await this.host.merge(repo, number, sha);
    } catch (error) {
      // A timeout may have happened after GitHub applied the merge.
      const after = await read();
      if (!after) return;
      const wait = pendingReason(after);
      if (wait) return this.finish(tracker, key, "Waiting", wait);
      throw error;
    }
    if (await read()) this.finish(tracker, key, "Waiting", "Waiting for GitHub to confirm the merge.");
  }
  pause(tracker: Tracker, key: string) {
    return tracker.stopLocal([{ key, version: tracker.get(key).version, target: "merge" }]);
  }
  async poll() {
    const rows = this.db
      .prepare(`SELECT pr.*,p.workspace FROM pull_requests pr JOIN issues i ON pr.key=i.key JOIN projects p ON i.project=p.key
      WHERE pr.status IN ('Publishing','Waiting') AND pr.lease<? AND i.status='In review' AND p.archived=0 AND i.archived=0`)
      .all(Date.now()) as unknown as (Job & { workspace: string })[];
    for (const job of rows) {
      const tracker = new Tracker(this.db, job.workspace);
      if (
        !this.db
          .prepare(
            "UPDATE pull_requests SET lease=? WHERE key=? AND status IN ('Publishing','Waiting') AND lease<?",
          )
          .run(lease(), job.key, Date.now()).changes
      )
        continue;
      try {
        await this.reconcile(tracker, job);
      } catch (e) {
        this.finish(tracker, job.key, "Needs attention", messageOf(e));
      }
    }
  }
}
