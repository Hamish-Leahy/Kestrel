import type { RootContent } from "hast";
import { common, createLowlight } from "lowlight";
import { FileDiff, MessageSquarePlus } from "lucide-react";
import { Fragment, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeSet, DiffRequest, Event, Workspace } from "../shared/model";
import { Dropdown } from "./dropdown";
import { api, errorText, Modal, Name, timestamp } from "./ui";

const highlighter = createLowlight(common);
const aliases: Record<string, string> = {
  tsx: "typescript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  html: "xml",
  vue: "xml",
  sh: "bash",
};
function tokens(nodes: RootContent[]): ReactNode {
  return nodes.map((node, index) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const classes = node.properties.className;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: immutable syntax tree
      <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
        {tokens(node.children)}
      </span>
    );
  });
}

function rows(path: string, patch: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const language = Object.hasOwn(aliases, ext) ? aliases[ext] : ext;
  const highlight = highlighter.registered(language);
  let old = 0,
    next = 0,
    inHunk = false;
  return patch
    .replace(/\n$/, "")
    .split("\n")
    .flatMap((raw, index) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk) {
        old = Number(hunk[1]);
        next = Number(hunk[2]);
        inHunk = true;
      }
      if (!inHunk && /^(index |--- |\+\+\+ )/.test(raw)) return [];
      const sign = raw[0];
      const source = inHunk && ["+", "-", " "].includes(sign);
      const left = source && sign !== "+" ? old++ : undefined;
      const right = source && sign !== "-" ? next++ : undefined;
      const value = source ? raw.slice(1) : raw;
      let code: ReactNode = value;
      if (source && highlight && value.trim() && value.length < 2000) {
        try {
          code = tokens(highlighter.highlight(language, value).children);
        } catch {
          /* Keep the literal line. */
        }
      }
      return [
        {
          index,
          left,
          right,
          code,
          sign: source ? sign : "",
          anchor: source ? (right ? `new ${right}` : `old ${left}`) : "",
        },
      ];
    });
}

interface Props {
  request: DiffRequest;
  workspace: Workspace;
  events: Event[];
  post: (body: string) => Promise<void>;
  close: () => void;
}
export default function DiffViewer({ request, workspace, events, post, close }: Props) {
  const [changes, setChanges] = useState<ChangeSet>();
  const [error, fail] = useState("");
  const [selected, select] = useState(0);
  const [line, setLine] = useState("");
  const [body, edit] = useState("");
  const [busy, wait] = useState(false);
  const name = useContext(Name);
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (line) composer.current?.focus();
  }, [line]);
  useEffect(() => {
    let active = true;
    api<ChangeSet>(workspace, "diff", request)
      .then((result) => {
        if (active) setChanges(result);
      })
      .catch((e) => {
        if (active) fail(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [workspace, request]);
  const file = changes?.files[selected];
  const lines = useMemo(
    () => (file && file.patch.split("\n", 5002).length <= 5001 ? rows(file.path, file.patch) : null),
    [file],
  );
  // A Markdown reference definition keeps the exact comparison in ordinary issue comments.
  const marker =
    changes && file
      ? `[diff]: /diff/${changes.base || "root"}/${changes.target}/${encodeURIComponent(file.path)}/`
      : "";
  const threads = new Map<string, Event[]>();
  for (const event of events) {
    if (!marker || event.kind !== "comment" || !event.body.startsWith(marker)) continue;
    const anchor = event.body.slice(marker.length).split("\n", 1)[0].replace("-", " ");
    threads.set(anchor, [...(threads.get(anchor) ?? []), event]);
  }
  function cancel() {
    setLine("");
    edit("");
    fail("");
  }
  async function submit() {
    if (!file || !body.trim() || busy) return;
    wait(true);
    try {
      const path = JSON.stringify(file.path).slice(1, -1).replaceAll("`", "\\u0060");
      await post(
        `${marker}${line.replace(" ", "-")}\n\n\`${path}\` · ${line} · ${changes?.target.slice(0, 8)}\n\n${body.trim()}`,
      );
      cancel();
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Modal
      kind="diff-view"
      close={close}
      title={
        <>
          <FileDiff size={18} />
          {request.key} · Changes
        </>
      }
    >
      {!changes && !error && <p role="status">Loading changes…</p>}
      {error && !changes && <p role="alert">{error}</p>}
      {changes && !file && <p>No files changed in this comparison.</p>}
      {changes && file && (
        <>
          <div className="diff-nav">
            <Dropdown
              aria-label="Changed file"
              disabled={!!line}
              value={String(selected)}
              onChange={(e) => select(Number(e.target.value))}
            >
              {changes.files.map(({ path }, i) => (
                <option key={path} value={String(i)}>
                  {path}
                </option>
              ))}
            </Dropdown>
            <span>
              {selected + 1} of {changes.files.length}
            </span>
            <code>
              {changes.base.slice(0, 8) || "root"} → {changes.target.slice(0, 8)}
            </code>
          </div>
          <div className="diff-scroll" key={file.path}>
            {!lines && <p>This file exceeds the 5,000-line preview limit.</p>}
            {lines?.map((row) => (
              <Fragment key={row.index}>
                <div className="diff-row" data-sign={row.sign}>
                  <span>{row.left}</span>
                  <span>{row.right}</span>
                  {row.anchor ? (
                    <button
                      disabled={!!line}
                      aria-label={`Comment on ${row.anchor.replace(" ", " line ")}`}
                      onClick={() => setLine(row.anchor)}
                    >
                      <MessageSquarePlus size={14} />
                    </button>
                  ) : (
                    <span />
                  )}
                  <code>
                    {row.sign} {row.code}
                  </code>
                </div>
                {threads.get(row.anchor)?.map((event) => (
                  <div className="diff-note" key={event.id}>
                    <strong>{event.actor === "You" ? name : event.actor}</strong>{" "}
                    <time>{timestamp(event.time)}</time>
                    <p>{event.body.split("\n").slice(4).join("\n")}</p>
                  </div>
                ))}
                {line && line === row.anchor && (
                  <form
                    className="diff-note"
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit();
                    }}
                  >
                    <textarea
                      ref={composer}
                      aria-label="Line comment"
                      rows={3}
                      placeholder="Add a comment to this line…"
                      value={body}
                      onChange={(e) => edit(e.target.value)}
                      disabled={busy}
                    />
                    {error && <p role="alert">{error}</p>}
                    <div>
                      <button className="control" type="button" onClick={cancel} disabled={busy}>
                        Cancel
                      </button>{" "}
                      <button className="primary" disabled={busy || !body.trim()}>
                        Add comment
                      </button>
                    </div>
                  </form>
                )}
              </Fragment>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
