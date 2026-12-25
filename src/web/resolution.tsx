import { ArrowUpRight, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { closed, type Issue, type Session, type State } from "../shared/model";
import { api, errorText } from "./ui";

export function Resolution({
  issue,
  data,
  refresh,
}: {
  issue: Issue;
  data: State;
  refresh: () => Promise<void>;
}) {
  const [info, set] = useState<Session | null>();
  const [confirm, ask] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const key = issue.key;
  const repo = data.projects.find((p) => p.key === issue.project);
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    async function poll(first = false) {
      if (!active) return;
      try {
        const r = await api<Session | null>(
          data.workspace,
          first ? `session?key=${key}&v=${issue.version}` : "session",
          first ? undefined : { key },
        );
        if (!active) return;
        set(r);
        if (r) {
          ask(false);
          fail("");
        }
        if (r || issue.jobStatus === "Starting" || issue.jobStatus === "Queued")
          timer = window.setTimeout(() => poll(), first ? 300 : 12000);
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
  }, [data.workspace, key, issue.version, issue.jobStatus]);
  async function run(check = false) {
    wait(true);
    fail("");
    try {
      set(
        await api<Session>(data.workspace, check ? "session" : "resolve", {
          key,
          version: issue.version,
        }),
      );
      ask(false);
      await refresh();
    } catch (e) {
      fail(errorText(e));
      if (!check) {
        const existing = await api<Session | null>(data.workspace, `session?key=${key}`).catch(
          () => null,
        );
        if (existing) {
          set(existing);
          ask(false);
        }
      }
    } finally {
      wait(false);
    }
  }
  if (!info && (closed(issue) || issue.archived || issue.example || !data.options.t3Enabled))
    return null;
  return (
    <div className="resolution">
      <div className="resolution-head">
        <Sparkles size={16} />
        <strong>GPT-5.6 Luna</strong>
        {info ? (
          <>
            <span>{info.status}</span>
            {info.link && (
              <a className="push" href={info.link} target="_blank" rel="noreferrer">
                Open in T3 <ArrowUpRight size={14} />
              </a>
            )}
            <button disabled={busy} className="icon" title="Refresh session" onClick={() => run(true)}>
              <RefreshCw />
            </button>
          </>
        ) : issue.jobStatus === "Starting" || issue.jobStatus === "Queued" ? (
          <span>{issue.jobStatus}</span>
        ) : (
          !confirm && (
            <button
              className="control push"
              disabled={info === undefined || !repo?.path}
              onClick={() => ask(true)}
            >
              Resolve with AI
            </button>
          )
        )}
      </div>
      {info ? (
        <code>{info.branch}</code>
      ) : !repo?.path ? (
        <p className="helper">Connect a Git repository in Projects to enable AI resolution.</p>
      ) : (
        confirm && (
          <>
            <p>
              Send {key}, its description and recent comments to Codex HLD. T3 Code will start a new
              thread and a separate Git worktree in {repo.name}. Review the changes before merging.
            </p>
            <div className="actions">
              <button className="control" disabled={busy} onClick={() => ask(false)}>
                Cancel
              </button>
              <button className="primary" disabled={busy} onClick={() => run()}>
                {busy ? "Starting…" : "Start T3 session"}
              </button>
            </div>
          </>
        )
      )}
      {info?.reason && <p role="alert">{info.reason}</p>}
      {issue.jobError && !info && <p role="alert">{issue.jobError}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
