import { Archive, ArchiveRestore, BookOpen, FileCode2, PenLine } from "lucide-react";
import { lazy, Suspense, useContext, useState } from "react";
import type { Plan } from "../shared/model";
import { Dropdown } from "./dropdown";
import { ItemTypes } from "./item-types";
import { PlanAssignee, PlanReview } from "./plan-controls";
import type { PlanEditorProps } from "./planning";
import { api, CopyButton, errorText, Modal, Notice } from "./ui";

const Markdown = lazy(() => import("./markdown"));

export function DocumentEditor({
  data,
  existing,
  initial,
  initialDirty,
  choose,
  generated: fromCode,
  close,
  refresh,
}: PlanEditorProps) {
  const [original] = useState(existing);
  const [title, setTitle] = useState(original?.title ?? initial?.title ?? "");
  const [body, setBody] = useState(original?.description ?? initial?.description ?? "");
  const [key, select] = useState(original ? original.project : (initial?.project ?? null));
  const [owner, assign] = useState(original?.assignee ?? initial?.assignee ?? "Me");
  const [generated, setGenerated] = useState(fromCode ?? false);
  const [preview, show] = useState(!!original);
  const [confirm, ask] = useState<"discard" | "replace">();
  const [busy, wait] = useState<"generate" | "save">();
  const [error, fail] = useState("");
  const notice = useContext(Notice);
  const archived = original?.archived;
  const stale = original && existing?.version !== original.version;
  const dirty = original
    ? title !== original.title ||
      body !== original.description ||
      key !== original.project ||
      owner !== original.assignee
    : !!(initialDirty || title || body);
  const canSave = !busy && !stale && !archived && !!title.trim() && dirty;
  const connected = data.projects.filter((p) => p.path);
  const source = connected.find((p) => p.key === key);
  function dismiss() {
    if (busy) return;
    if (confirm) ask(undefined);
    else if (dirty) ask("discard");
    else close();
  }
  async function generate() {
    if (!source || busy) return;
    if (body.trim() && confirm !== "replace") {
      ask("replace");
      return;
    }
    ask(undefined);
    wait("generate");
    fail("");
    try {
      const draft = await api<Pick<Plan, "title" | "description">>(data.workspace, "document-draft", {
        project: source.key,
      });
      if (!title.trim()) setTitle(draft.title);
      setBody(draft.description);
      setGenerated(true);
      show(true);
    } catch (err) {
      fail(errorText(err));
    } finally {
      wait(undefined);
    }
  }
  async function save(toggle = false) {
    if (busy || stale || (!toggle && !canSave)) return;
    wait("save");
    fail("");
    try {
      const fields = { title, description: body, project: key, assignee: owner };
      if (original)
        await api(data.workspace, "update-plan", {
          id: original.id,
          version: original.version,
          generated: !toggle && generated,
          changes: toggle ? { archived: !archived } : fields,
        });
      else await api(data.workspace, "create-plan", { ...fields, generated, kind: "Documentation" });
      await refresh();
      close();
      notice(toggle ? (archived ? "Document restored" : "Document archived") : "Document saved");
    } catch (err) {
      fail(errorText(err));
      wait(undefined);
    }
  }
  return (
    <Modal
      kind={original ? "doc-editor" : "doc-editor new-item-editor"}
      title={
        <>
          <BookOpen size={18} />
          {original ? "Documentation" : "New document"}
        </>
      }
      actions={
        <div className="push actions">
          {body && <CopyButton text={body} label="Copy Markdown" />}
          {original && (
            <button
              className="text-button"
              disabled={dirty || !!busy || stale}
              onClick={() => save(true)}
            >
              {archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
              {archived ? "Restore" : "Archive"}
            </button>
          )}
        </div>
      }
      close={dismiss}
      footer={
        confirm ? (
          <>
            <span>
              {confirm === "discard"
                ? "Discard unsaved changes?"
                : "Replace the current text with a generated draft?"}
            </span>
            <button className="control push" onClick={() => ask(undefined)}>
              Cancel
            </button>
            {confirm === "discard" ? (
              <button className="danger" onClick={close}>
                Discard
              </button>
            ) : (
              <button className="primary" onClick={generate}>
                Replace text
              </button>
            )}
          </>
        ) : (
          <>
            <button className="text-button push" disabled={!!busy} onClick={dismiss}>
              {!original || dirty ? "Cancel" : "Close"}
            </button>
            {!archived && (
              <button className="primary" disabled={!canSave} onClick={() => save()}>
                {original ? "Save changes" : "Save document"}
                <kbd>⌘ ↵</kbd>
              </button>
            )}
          </>
        )
      }
    >
      {original?.reviewSource && !archived && (
        <PlanReview
          plan={original}
          workspace={data.workspace}
          disabled={!!(dirty || stale || busy || confirm)}
          close={close}
          refresh={refresh}
        />
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!confirm) void save();
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !confirm) {
            e.preventDefault();
            void save();
          }
        }}
      >
        {choose && (
          <ItemTypes
            value="Documentation"
            hasProjects={!!data.projects.length}
            disabled={!!(busy || confirm)}
            choose={(type) =>
              choose(
                type,
                {
                  priority: "None",
                  horizon: "Later",
                  criteria: "",
                  ...initial,
                  kind: "Documentation",
                  title,
                  description: body,
                  project: key,
                  assignee: owner,
                },
                dirty,
                generated,
              )
            }
          />
        )}
        {stale && (
          <p role="alert">
            This document changed elsewhere. Copy your edits and reopen it to see the latest version.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {preview ? (
          <article className="document-page">
            <h1>{title || "Untitled document"}</h1>
            <div className="prose">
              <Suspense fallback={body}>
                <Markdown>{body || "Nothing to preview yet."}</Markdown>
              </Suspense>
            </div>
          </article>
        ) : (
          <>
            <input
              data-focus
              className="title-field"
              aria-label="Document title"
              value={title}
              placeholder="Document title"
              maxLength={240}
              disabled={!!busy}
              onChange={(e) => setTitle(e.target.value)}
            />
            <textarea
              aria-label="Document content"
              placeholder="Write in Markdown…"
              maxLength={40000}
              value={body}
              disabled={!!busy}
              onChange={(e) => setBody(e.target.value)}
            />
          </>
        )}
        <div className="doc-tools">
          <Dropdown
            aria-label="Document project"
            value={key ?? ""}
            disabled={archived || !!busy}
            onChange={(e) => {
              select(e.target.value || null);
              ask(undefined);
              fail("");
            }}
          >
            <option value="">No project</option>
            {data.projects.map((p) => (
              <option key={p.key} value={p.key}>
                {p.name}
              </option>
            ))}
          </Dropdown>
          <PlanAssignee value={owner} disabled={archived || !!busy} change={assign} />
          {!archived && (
            <button
              type="button"
              className="control"
              disabled={!source || !!busy || stale || !!confirm}
              onClick={generate}
            >
              <FileCode2 />
              {busy === "generate" ? "Generating…" : "Generate from code"}
            </button>
          )}
          {!archived && (
            <div className="segments push">
              <button type="button" aria-pressed={!preview} onClick={() => show(false)}>
                <PenLine />
                Write
              </button>
              <button type="button" aria-pressed={preview} onClick={() => show(true)}>
                <BookOpen />
                Preview
              </button>
            </div>
          )}
        </div>
        {!archived && owner === "AI" && !original?.reviewSource && (
          <p className="helper">
            Adding this document to AI queue makes it available to connected agents. It won't start a T3
            session.
          </p>
        )}
        {!archived && !preview && (
          <p className="helper">
            {source
              ? "Generate an editable overview from the latest local commit. Uncommitted changes stay out of the draft."
              : connected.length
                ? "Choose a project with a connected repository to generate a guide, or write your own."
                : "Write in Markdown, or connect a Git repository in Projects to generate a guide."}
          </p>
        )}
      </form>
    </Modal>
  );
}
