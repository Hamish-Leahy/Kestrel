import { ArrowUpRight, GitMerge, GitPullRequest, RefreshCw, Sparkles } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import type { DiffRequest, Issue, MergeConflict, ReviewPlan } from "../shared/model";
import { api, errorText, Notice } from "./ui";

interface Props {
  showDiff: (request: DiffRequest) => void;
  issue: Issue;
  workspace: string;
  refresh: () => Promise<void>;
  refreshGit: () => Promise<void>;
}
const headings = {
  Resolving: "Resolving conflicts",
  Merged: "Merged",
  Waiting: "Auto-merge pending",
  Publishing: "Publishing…",
  "Needs attention": "Review required",
};
function Conflicts({
  issueKey,
  repo,
  conflict,
}: {
  issueKey: string;
  repo: string;
  conflict: MergeConflict;
}) {
  const { files, pulls, partial, blocked, peers } = conflict;
  return (
    <>
      <div>
        <strong>Conflicts with main</strong>
        {!!files.length && (
          <ul className="conflict-files">
            {files.map((file) => (
              <li key={file}>
                <code>{file}</code>
              </li>
            ))}
          </ul>
        )}
      </div>
      {(["MERGED", "OPEN"] as const).map((state) => {
        const group = pulls.filter((pr) => pr.state === state);
        return group.length ? (
          <div key={state}>
            <strong>
              {state === "MERGED" ? "Conflicting PRs merged into main" : "Conflicting open PRs"}
            </strong>
            <ul className="conflict-pulls">
              {group.map((pr) => (
                <li key={pr.number}>
                  <a
                    href={`https://github.com/${repo}/pull/${pr.number}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>
                      #{pr.number} {pr.title}
                    </span>
                    <ArrowUpRight size={14} />
                  </a>
                  <code>{pr.files.join(", ")}</code>
                </li>
              ))}
            </ul>
          </div>
        ) : null;
      })}
      {partial ? (
        <p role="status">The conflict scan is incomplete. Some files or PRs may be missing.</p>
      ) : (
        !pulls.length && <p>No other conflicting PRs found. Changes can also land directly on main.</p>
      )}
      {!!peers.length && (
        <p>
          <strong>{[issueKey, ...peers.map((peer) => peer.key)].join(", ")}</strong> will move to In
          progress together. Auto-merge will pause until you review each PR again.
        </p>
      )}
      <p>
        T3 Code will resolve conflicts on the local {issueKey} branch. You’ll review the result before
        anything is pushed.
      </p>
      {blocked && <p role="alert">{blocked}</p>}
    </>
  );
}
export function Review({ showDiff, issue, workspace, refresh, refreshGit }: Props) {
  const { key, version, prStatus, prNumber, prRepo, prMessage } = issue;
  const [plan, setPlan] = useState<ReviewPlan>();
  const [reload, retry] = useState(0);
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const notice = useContext(Notice);
  const ready =
    issue.assignee === "AI" &&
    issue.status === "In review" &&
    !issue.archived &&
    !issue.example &&
    issue.sessionStatus === "completed" &&
    (!prStatus || prStatus === "Needs attention");
  useEffect(() => {
    if (!ready) return;
    let active = true;
    setPlan(undefined);
    fail("");
    api<ReviewPlan>(workspace, `review-preview?refresh=${reload}`, { key, version })
      .then((r) => {
        if (active) setPlan(r);
      })
      .catch((e) => {
        if (active) fail(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [key, workspace, version, ready, reload]);
  async function resolve() {
    if (busy || !plan?.conflict || !prNumber || plan.conflict.blocked) return;
    wait(true);
    fail("");
    const { repo, branch, head, tree, base, conflict } = plan;
    try {
      await api(workspace, "deconflict", {
        key,
        version,
        repo,
        branch,
        head,
        tree,
        base,
        number: prNumber,
        main: conflict.main,
        peers: conflict.peers,
      });
      notice(
        `${[key, ...conflict.peers.map((peer) => peer.key)].join(", ")} · Resolving conflicts in T3 Code`,
      );
    } catch (e) {
      fail(errorText(e));
    } finally {
      await refresh();
      wait(false);
    }
  }
  async function submit() {
    if (busy || !plan) return;
    wait(true);
    fail("");
    const { repo, branch, head, tree, base, title, body } = plan;
    try {
      const result = await api<Issue>(workspace, "review", {
        key,
        version,
        repo,
        branch,
        head,
        tree,
        base,
        title,
        body,
      });
      if (result.prStatus === "Merged") notice(`${key} merged and moved to Done`);
      else if (result.prStatus === "Waiting") notice(`PR #${result.prNumber} · ${result.prMessage}`);
      else retry((n) => n + 1);
      void refreshGit();
    } catch (e) {
      fail(errorText(e));
    } finally {
      await refresh();
      wait(false);
    }
  }
  async function pause() {
    wait(true);
    fail("");
    try {
      await api(workspace, "pause-merge", { key });
    } catch (e) {
      fail(errorText(e));
    } finally {
      await refresh();
      wait(false);
    }
  }
  if (!ready && !prStatus) return null;
  return (
    <section className="merge-panel" aria-label="Pull request">
      <div className="merge-heading">
        {prStatus === "Merged" ? <GitMerge size={17} /> : <GitPullRequest size={17} />}
        <strong>{prStatus ? headings[prStatus] : "Pull request"}</strong>
        {prNumber && (
          <a
            className="push"
            href={`https://github.com/${prRepo}/pull/${prNumber}`}
            target="_blank"
            rel="noreferrer"
          >
            PR #{prNumber} <ArrowUpRight size={14} />
          </a>
        )}
        {ready && (
          <button
            className={prNumber ? "icon" : "icon push"}
            title="Reload review"
            disabled={busy}
            onClick={() => retry((n) => n + 1)}
          >
            <RefreshCw />
          </button>
        )}
      </div>
      {prMessage && !(ready && plan?.conflict) && (
        <p role={prStatus === "Needs attention" ? "alert" : "status"}>{prMessage}</p>
      )}
      {prStatus === "Waiting" && (
        <button className="control" disabled={busy} onClick={pause}>
          Pause auto-merge
        </button>
      )}
      {ready && !error && !plan && (
        <p role="status">
          {prNumber ? "Checking the worktree and PR conflicts…" : "Checking the T3 worktree…"}
        </p>
      )}
      {ready && plan && (
        <>
          <div>
            <code>{plan.repo} → main</code>
          </div>
          <details>
            <summary>{plan.stats}</summary>
            <ul>
              {plan.files.map((file) => (
                <li key={file}>
                  <code>{file}</code>
                </li>
              ))}
            </ul>
          </details>
          <button
            className="control"
            onClick={() =>
              showDiff({
                type: "review",
                key,
                version,
                base: plan.base,
                tree: plan.tree,
                head: plan.head,
              })
            }
          >
            View diff
          </button>
          {!prNumber && (
            <details>
              <summary>Preview and edit PR details</summary>
              <label>
                PR title
                <input
                  value={plan.title}
                  maxLength={250}
                  disabled={busy}
                  onChange={(e) => setPlan({ ...plan, title: e.target.value })}
                />
              </label>
              <label>
                PR description
                <textarea
                  value={plan.body}
                  rows={9}
                  maxLength={60000}
                  disabled={busy}
                  onChange={(e) => setPlan({ ...plan, body: e.target.value })}
                />
              </label>
            </details>
          )}
          {plan.conflict ? (
            <>
              <Conflicts issueKey={key} repo={plan.repo} conflict={plan.conflict} />
              <button className="primary" onClick={resolve} disabled={busy || !!plan.conflict.blocked}>
                <Sparkles />
                {busy ? "Starting T3…" : "Deconflict with AI"}
              </button>
            </>
          ) : (
            <>
              <p>
                Marking reviewed commits and pushes the listed changes,{" "}
                {prNumber ? "updates the linked PR" : "opens a GitHub PR"} and auto-merges into{" "}
                <b>origin/main</b> once checks and approvals pass.
              </p>
              <button
                className="primary"
                onClick={submit}
                disabled={busy || !plan.title.trim() || !plan.body.trim()}
              >
                <GitMerge />
                {busy ? "Publishing…" : "Mark reviewed"}
              </button>
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
