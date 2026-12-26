import { ArrowUpRight, ChevronDown, RefreshCw, Sparkles } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { issueContext } from "../shared/issue-context";
import {
  type Changes,
  closed,
  type Event,
  type Issue,
  modelLabel,
  type Session,
  type State,
} from "../shared/model";
import { AgentStatus, api, CopyButton, errorText, timestamp } from "./ui";

const Markdown = lazy(() => import("./markdown"));

export function useSession(issue: Issue, workspace: string, refresh: () => Promise<void>) {
  const [session, set] = useState<Session | null>();
  const [request, wait] = useState<"start" | "check" | null>(null);
  const starting = request === "start";
  const [error, fail] = useState("");
  const key = issue.resolvingKey || issue.key;
  const pending = issue.jobStatus === "Starting" || issue.jobStatus === "Queued";
  useEffect(() => {
    if (starting) return;
    let active = true;
    let timer: number | undefined;
    async function poll(first = false) {
      try {
        const r = await api<Session | null>(
          workspace,
          first ? `session?key=${key}&v=${issue.version}` : "session",
          first ? undefined : { key },
        );
        if (!active) return;
        set(r);
        if (r || !first) fail("");
        if (r || pending) timer = window.setTimeout(() => poll(), first ? 300 : 12000);
      } catch (e) {
        if (active) {
          fail(errorText(e));
          timer = window.setTimeout(() => poll(), 12000);
        }
      }
    }
    poll(true);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [workspace, key, issue.version, pending, starting]);
  async function run(check = false) {
    if (request) return;
    wait(check ? "check" : "start");
    fail("");
    try {
      set(
        await api<Session | null>(workspace, check ? "session" : "resolve", {
          key,
          version: issue.version,
        }),
      );
      await refresh();
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(null);
    }
  }
  const info = session && session.key !== key ? undefined : session;
  return { info, busy: !!request, error, pending, run };
}

function AgentReply({ reply, completed }: { reply: string; completed: boolean }) {
  const [expanded, expand] = useState(false);
  const long = reply.length > 480 || reply.split("\n").length > 6;
  const text = long && !expanded ? `${reply.slice(0, 480).split("\n").slice(0, 6).join("\n")}…` : reply;
  return (
    <div className="agent-reply">
      <strong>{completed ? "Agent report" : "Latest from T3"}</strong>
      <div className="prose">
        <Suspense fallback={text}>
          <Markdown>{text}</Markdown>
        </Suspense>
      </div>
      {long && (
        <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? "Show less" : "Show full reply"} <ChevronDown size={14} />
        </button>
      )}
    </div>
  );
}

type Props = {
  issue: Issue;
  data: State;
  agent: ReturnType<typeof useSession>;
  events?: Event[];
  update: (i: Issue, changes: Changes) => void;
  open: (key: string) => void;
};

export function Resolution({ issue, data, agent, events, update, open }: Props) {
  const { info, busy, error, pending, run } = agent;
  const [previewVersion, ask] = useState<number>();
  const confirm = previewVersion === issue.version;
  const repo = data.projects.find((p) => p.key === issue.project);
  const blocker = data.issues.find((other) => other.key === issue.blockedBy && !closed(other));
  const status = info?.status || issue.sessionStatus;
  const linked = !!status || !!issue.resolvingKey;
  const claimed = !linked && !!issue.agent;
  const localReview =
    !linked && issue.assignee === "AI" && issue.status === "In review" && !issue.prStatus;
  const eligible =
    !linked &&
    !claimed &&
    !issue.example &&
    !blocker &&
    !pending &&
    !!repo?.path &&
    data.options.t3Enabled &&
    !issue.prStatus;
  const context = events && issueContext(data.workspace, repo?.name ?? issue.project, issue, events);
  const reviewer = issue.reviewer || data.name;
  if (!linked && (closed(issue) || issue.archived)) return null;

  let heading = "T3 Code";
  const selection = issue.sessionModel ?? issue.modelOverride ?? data.options.defaultModel;
  let note = modelLabel(selection);
  let state = status || issue.jobStatus;
  if (linked) {
    if (info?.started) note += ` · Started ${timestamp(info.started)}`;
    if (issue.resolvingKey && issue.resolvingKey !== issue.key)
      note = `Resolving with ${issue.resolvingKey}`;
  } else if (claimed) {
    heading = issue.agent || "MCP agent";
    note = "Claimed via MCP";
    state = "In progress";
  } else if (localReview) {
    heading = "Ready for review";
    note = `${reviewer} · No T3 worktree linked`;
  } else if (blocker) {
    heading = "AI handoff";
    state = "Blocked";
    note = `Waiting on ${blocker.key}`;
  } else if (issue.example || !data.options.t3Enabled || !repo?.path) {
    heading = "AI context";
    note = issue.example
      ? "Example issues don’t start agent sessions."
      : !data.options.t3Enabled
        ? "T3 sessions are off in Settings."
        : "Connect a repository in Projects to run T3 Code.";
    if (
      issue.assignee === "AI" &&
      issue.status === "Todo" &&
      !issue.example &&
      !issue.jobStatus &&
      data.options.aiClaims &&
      data.options.aiWrites
    ) {
      state = "Available to MCP";
    }
  } else if (selection.startsWith("codex")) {
    note += ` · ${data.options.effort} effort`;
  }
  const needsInput = status === "Waiting for input";
  return (
    <section className="resolution" aria-label="AI workflow">
      <div className="resolution-head">
        <div className="agent-mark">
          <Sparkles size={19} />
        </div>
        <div className="agent-copy">
          <div className="agent-heading" aria-live="polite">
            <strong>{heading}</strong>
            {state && <AgentStatus state={state} />}
          </div>
          <p>{note}</p>
        </div>
        <div className="agent-actions">
          {localReview && !confirm && (
            <button
              className="control"
              disabled={info !== null}
              onClick={() => update(issue, { status: "Done" })}
            >
              Complete locally
            </button>
          )}
          {linked ? (
            <>
              {info?.link && (
                <a
                  className={needsInput ? "primary" : "control"}
                  href={info.link}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open in T3 <ArrowUpRight size={14} />
                </a>
              )}
              <button
                disabled={busy}
                className="icon"
                aria-label="Refresh session"
                title="Refresh session"
                onClick={() => run(true)}
              >
                <RefreshCw />
              </button>
            </>
          ) : blocker ? (
            <button className="control" onClick={() => open(blocker.key)}>
              Open {blocker.key}
            </button>
          ) : eligible ? (
            !confirm && (
              <button
                className="primary"
                disabled={info !== null || !context}
                onClick={() => ask(issue.version)}
              >
                Resolve with AI
              </button>
            )
          ) : (
            !pending &&
            !localReview &&
            context && (
              <CopyButton label="Copy context" showLabel text={JSON.stringify(context, null, 2)} />
            )
          )}
        </div>
      </div>
      {eligible && confirm && context && (
        <div className="launch-preview">
          <p>
            T3 will receive the issue and up to eight recent comments, then start work in a separate{" "}
            {repo?.name} worktree. {reviewer} will review the changes. This uses provider credits.
          </p>
          <details>
            <summary>
              Preview context · {context.comments.length} recent{" "}
              {context.comments.length === 1 ? "comment" : "comments"}
            </summary>
            <div className="context-preview">
              <small>
                {context.workspace} / {context.project} / {context.issue}
              </small>
              <strong>{context.title}</strong>
              {context.description && <p>{context.description}</p>}
              {!!context.labels.length && <small>{context.labels.join(" · ")}</small>}
              {context.source && <small>{context.source}</small>}
              {!!context.comments.length && (
                <>
                  <strong>Recent comments</strong>
                  <ol>
                    {events
                      ?.filter((e) => e.kind === "comment")
                      .slice(-context.comments.length)
                      .map((event, index) => (
                        <li key={event.id}>{context.comments[index]}</li>
                      ))}
                  </ol>
                </>
              )}
            </div>
            <CopyButton label="Copy context" showLabel text={JSON.stringify(context, null, 2)} />
          </details>
          <div className="agent-actions">
            <button className="control" disabled={busy} onClick={() => ask(undefined)}>
              Cancel
            </button>
            <button className="primary" disabled={busy || info !== null} onClick={() => run()}>
              {busy ? "Starting…" : "Start T3 session"}
            </button>
          </div>
        </div>
      )}
      {info?.reply && <AgentReply reply={info.reply} completed={status === "completed"} />}
      {needsInput && !info?.reply && <p>Answer in T3 Code to continue this session.</p>}
      {info?.reason && <p role="alert">{info.reason}</p>}
      {issue.jobError && !linked && <p role="alert">{issue.jobError}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
