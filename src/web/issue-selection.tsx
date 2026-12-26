import { Archive, ArchiveRestore, SquareStop, Trash2, X } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { type Issue, type IssueBatch, removalBlock, type StopResult, stopTarget } from "../shared/model";
import { api, errorText, Modal, Notice } from "./ui";
import "./issue-selection.css";

type Action = IssueBatch["action"];
const labels = { archive: "Archive", restore: "Restore", stop: "Force stop", delete: "Delete" };
const stopLabels = {
  merge: "Pause auto-merge",
  session: "Interrupt T3",
  queue: "Remove from queue and unassign",
  claim: "Release MCP claim and unassign",
};
const keysOf = (issues: Issue[]) => new Set(issues.map((i) => i.key));

export function useIssueSelection(
  filtered: Issue[],
  workspace: string,
  archive: boolean,
  refresh: () => Promise<void>,
) {
  const [keys, setKeys] = useState(() => new Set<string>());
  const [batch, setBatch] = useState<{ action: Action; issues: Issue[] }>();
  const selected = filtered.filter((i) => keys.has(i.key));
  const active = selected.length > 0;
  const stoppable = selected.filter(stopTarget);
  // Forget issues that disappeared or were filtered out, even if the filter is later cleared.
  useEffect(() => {
    if (keys.size !== selected.length) setKeys(keysOf(selected));
  }, [keys.size, selected]);
  useEffect(() => {
    if (!active) return;
    function clear(e: KeyboardEvent) {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open], .popup, .option-menu")
      )
        setKeys(new Set());
    }
    window.addEventListener("keydown", clear);
    return () => window.removeEventListener("keydown", clear);
  }, [active]);

  function checkbox(items: Issue[], label: string) {
    const count = items.reduce((n, i) => n + Number(keys.has(i.key)), 0);
    return (
      <label className="issue-check" title={label}>
        <input
          type="checkbox"
          aria-label={label}
          checked={count === items.length}
          ref={(node) => {
            if (node) node.indeterminate = count > 0 && count < items.length;
          }}
          onChange={(e) => {
            const next = new Set(keys);
            for (const item of items) {
              if (e.target.checked) next.add(item.key);
              else next.delete(item.key);
            }
            setKeys(next);
          }}
        />
      </label>
    );
  }

  return {
    active,
    checkbox,
    bar: (
      <>
        {active && (
          <fieldset className="issue-actions" aria-label="Selected issues">
            <button
              className="icon"
              onClick={() => setKeys(new Set())}
              title="Clear selection"
              aria-label="Clear selection"
            >
              <X />
            </button>
            <strong aria-live="polite">{selected.length} selected</strong>
            {selected.length < filtered.length && (
              <button className="text-button" onClick={() => setKeys(keysOf(filtered))}>
                Select all {filtered.length}
              </button>
            )}
            <div className="issue-commands">
              <button
                className="control"
                aria-haspopup="dialog"
                disabled={!stoppable.length}
                title={
                  stoppable.length
                    ? "Stop selected work"
                    : "No active sessions, claims, queued jobs or pending merges"
                }
                onClick={() => setBatch({ action: "stop", issues: stoppable })}
              >
                <SquareStop /> Force stop
              </button>
              <button
                className="control"
                aria-haspopup="dialog"
                onClick={() => setBatch({ action: archive ? "restore" : "archive", issues: selected })}
              >
                {archive ? (
                  <>
                    <ArchiveRestore /> Restore
                  </>
                ) : (
                  <>
                    <Archive /> Archive
                  </>
                )}
              </button>
              <button
                className="control destructive"
                aria-haspopup="dialog"
                onClick={() => setBatch({ action: "delete", issues: selected })}
              >
                <Trash2 /> Delete
              </button>
            </div>
          </fieldset>
        )}
        {batch && (
          <ConfirmIssues
            {...batch}
            workspace={workspace}
            refresh={refresh}
            close={() => setBatch(undefined)}
            clear={() => setKeys(new Set())}
          />
        )}
      </>
    ),
  };
}

function ConfirmIssues({
  action,
  issues,
  workspace,
  refresh,
  close,
  clear,
}: {
  action: Action;
  issues: Issue[];
  workspace: string;
  refresh: () => Promise<void>;
  close: () => void;
  clear: () => void;
}) {
  const notice = useContext(Notice);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [authorize, setAuthorize] = useState("");
  const [error, setError] = useState("");
  const count = issues.length;
  const subject = `${count} ${count === 1 ? "issue" : "issues"}`;
  const deleting = action === "delete";
  const stopping = action === "stop";
  const blocked = (deleting || action === "archive") && issues.map(removalBlock).find(Boolean);
  async function apply() {
    if (busy) return;
    setBusy(true);
    setError("");
    setAuthorize("");
    try {
      if (action === "stop") {
        const result = await api<StopResult>(workspace, "issue-batch", {
          action,
          issues: issues.map((i) => ({ key: i.key, version: i.version, target: stopTarget(i) })),
        });
        if ("authorize" in result) {
          setAuthorize(result.authorize);
          return;
        }
        if (result.failures.length) {
          const summary = `Stopped work on ${count - result.failures.length} of ${subject}.`;
          setError(
            [summary, ...result.failures.map(({ key, message }) => `${key} · ${message}`)].join("\n"),
          );
          return;
        }
        notice(`Stopped work on ${subject}`);
      } else {
        const refs = issues.map(({ key, version }) => ({ key, version }));
        await api(workspace, "issue-batch", { action, issues: refs, ...(deleting && { confirmation }) });
        if (action === "archive" || action === "restore") {
          notice(`${subject} ${action}d`, {
            undo: {
              action: action === "archive" ? "restore" : "archive",
              issues: refs.map(({ key, version }) => ({ key, version: version + 1 })),
            },
          });
        } else notice(`${subject} ${action}d`);
        clear();
      }
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  return (
    <Modal
      kind="issue-confirm"
      title={`${labels[action]}${stopping ? " work on" : ""} ${subject}?`}
      close={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <button className="control push" disabled={busy} onClick={close}>
            {error || blocked ? "Close" : "Cancel"}
          </button>
          {!error && !blocked && (
            <button
              className={deleting ? "danger" : "primary"}
              disabled={busy || (deleting && confirmation !== `DELETE ${count}`)}
              onClick={apply}
            >
              {busy ? "Working…" : labels[action]}
            </button>
          )}
        </>
      }
    >
      {blocked ? (
        <p role="alert">{blocked}</p>
      ) : deleting ? (
        <p>
          Kestrel will save a backup, then permanently delete these local issues, their comments and
          links. Git files and GitHub stay untouched. Removing a blocker can start queued work.
          {issues.some((i) => i.source) && " Imported issues may return on the next sync."}
        </p>
      ) : stopping ? (
        <p>
          Only issues with active work are listed. Changes in worktrees and open pull requests are kept.
          {issues.some((i) => stopTarget(i) === "claim") &&
            " Releasing a claim cannot stop an external MCP agent."}
        </p>
      ) : (
        <p>
          {action === "archive"
            ? "You can restore these issues from Archive at any time."
            : "These issues will return to their original sections."}
        </p>
      )}
      <ul>
        {issues.map((i) => {
          const target = stopTarget(i);
          return (
            <li key={i.key}>
              <strong>{i.key}</strong> · {i.title}
              {stopping && target && <small>{stopLabels[target]}</small>}
            </li>
          );
        })}
      </ul>
      {deleting && !blocked && !error && (
        <label>
          Type DELETE {count} to confirm
          <input
            data-focus
            value={confirmation}
            disabled={busy}
            placeholder={`DELETE ${count}`}
            onChange={(e) => setConfirmation(e.target.value)}
          />
        </label>
      )}
      {authorize && (
        <p>
          <a href={authorize} target="_blank" rel="noreferrer">
            Authorize Kestrel in T3 Code
          </a>
          , then return here and click Force stop again.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
