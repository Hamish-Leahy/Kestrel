import type { DatabaseSync } from "node:sqlite";
import type { Approval, DiffRequest, Issue } from "../shared/model";
import { readDiff } from "./git";
import { command, commitChanges, inspectChanges, planFor, pushBranch } from "./review-git";
import { transaction } from "./storage";
import { githubOrigin } from "./sync";
import { reviewReport, session } from "./t3";
import { Problem, Tracker } from "./tracker";

interface Pull {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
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
  "number,state,headRefName,headRefOid,baseRefName,isCrossRepository,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup,mergeCommit";
const gh = (args: string[], input?: string) => command("gh", args, undefined, input);
const github = {
  report: reviewReport,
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
    issue.prStatus === "Waiting" ||
    issue.prStatus === "Publishing" ||
    issue.prStatus === "Merged"
  )
    throw new Problem("This review changed. Refresh the issue before continuing.", 409);
  return { issue, current, root };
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
    private db: DatabaseSync,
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
  async preview(tracker: Tracker, key: string, version: number) {
    const context = eligible(tracker, key, version);
    const { issue, current } = context;
    const [changes, report] = await Promise.all([this.inspect(context), this.host.report(current)]);
    const plan = planFor(changes, issue, report);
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
    return transaction(this.db, () => {
      tracker.get(key);
      if (
        !this.db
          .prepare(
            "UPDATE pull_requests SET status='Needs attention',message='Auto-merge paused.' WHERE key=? AND status='Waiting' AND lease=0",
          )
          .run(key).changes
      )
        throw new Problem("A GitHub request is in progress. Refresh and try again.", 409);
      this.event(key, "Paused automatic merge.", "You");
      tracker.touch();
      return { ok: true };
    });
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
