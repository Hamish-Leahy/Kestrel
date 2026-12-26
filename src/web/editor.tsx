import { UserRoundCheck } from "lucide-react";
import { useState } from "react";
import {
  assignees,
  type Draft,
  type Issue,
  type ItemType,
  priorities,
  type State,
  statuses,
} from "../shared/model";
import { Dropdown } from "./dropdown";
import { ItemTypes, KindIcon } from "./item-types";
import { api, errorText, Label, Modal, standardLabels } from "./ui";

export function Reviewer({
  data,
  value,
  inline = false,
  disabled,
  onChange,
}: {
  data: State;
  value?: string | null;
  inline?: boolean;
  disabled?: boolean;
  onChange: (name: string) => void;
}) {
  const choices = [
    ...new Set(
      [data.name, value, ...data.options.reviewers.split(",")].map((n) => n?.trim()).filter(Boolean),
    ),
  ];
  return (
    <label>
      {inline ? "Reviewer" : "Human reviewer"}
      <Dropdown
        icon={inline && <UserRoundCheck size={16} />}
        disabled={disabled}
        aria-label="Human reviewer"
        value={value ?? data.name}
        onChange={(e) => onChange(e.target.value)}
      >
        {choices.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </Dropdown>
    </label>
  );
}
interface EditorProps {
  data: State;
  initial: Partial<Draft>;
  existing?: Issue;
  choose?: (type: ItemType, draft: Draft, dirty: boolean) => void;
  initialDirty?: boolean;
  close: () => void;
  complete: (issue: Issue) => void;
}
export function Editor({ data, initial, existing, close, complete, choose, initialDirty }: EditorProps) {
  const [draft, setDraft] = useState<Draft>(() => ({
    title: initial.title ?? "",
    description: initial.description ?? "",
    project: initial.project || data.projects[0].key,
    status: initial.status ?? "Todo",
    priority: initial.priority ?? "None",
    assignee: initial.assignee ?? "Unassigned",
    reviewer: initial.reviewer ?? data.name,
    labels: initial.labels ?? [],
    due: initial.due ?? null,
    parent: initial.parent ?? null,
    blockedBy: initial.blockedBy ?? null,
  }));
  const [labels, setLabels] = useState(draft.labels.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);
  const [dirty, setDirty] = useState(initialDirty ?? false);
  const patch = (fields: Partial<Draft>) => {
    setDraft({ ...draft, ...fields });
    setDirty(true);
  };
  const dismiss = () => {
    if (dirty && !discard) setDiscard(true);
    else close();
  };
  async function save() {
    if (busy) return;
    if (!draft.title.trim()) {
      setError("Give this issue a title");
      return;
    }
    setBusy(true);
    setError("");
    const { project, ...changes } = {
      ...draft,
      labels: labels
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
    try {
      const issue = existing
        ? await api<Issue>(data.workspace, "update", {
            key: existing.key,
            version: existing.version,
            changes,
          })
        : await api<Issue>(data.workspace, "create", { project, ...changes });
      complete(issue);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  const choices = data.issues.filter((i) => i.key !== existing?.key && !i.archived);
  const presets = [...new Set([...standardLabels, ...data.issues.flatMap((i) => i.labels)])];
  const labelsNow = labels
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  return (
    <Modal
      title={
        existing ? (
          `Edit ${existing.key}`
        ) : (
          <>
            <KindIcon kind="Issue" />
            New issue
          </>
        )
      }
      close={dismiss}
      kind={existing ? "editor" : "editor new-item-editor"}
      footer={
        discard ? (
          <>
            <span>Discard unsaved changes?</span>
            <button className="control push" onClick={() => setDiscard(false)}>
              Keep editing
            </button>
            <button className="danger" onClick={close}>
              Discard
            </button>
          </>
        ) : (
          <>
            <button className="text-button push" onClick={dismiss}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={save}>
              {existing ? "Save changes" : "Create issue"} <kbd>⌘ ↵</kbd>
            </button>
          </>
        )
      }
    >
      <form
        id="editor"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            save();
          }
        }}
      >
        {choose && (
          <ItemTypes
            value="Issue"
            hasProjects={!!data.projects.length}
            disabled={busy || discard}
            choose={(type) => choose(type, { ...draft, labels: labelsNow }, dirty)}
          />
        )}
        <input
          data-focus
          aria-label="Issue title"
          placeholder="Issue title"
          maxLength={240}
          className="title-field"
          value={draft.title}
          onChange={(e) => patch({ title: e.target.value })}
        />
        <textarea
          placeholder="Add a description… Markdown supported"
          aria-label="Description"
          rows={5}
          maxLength={50000}
          value={draft.description}
          onChange={(e) => patch({ description: e.target.value })}
        />
        <div className="grid-fields">
          <label>
            Project
            <Dropdown
              disabled={!!existing}
              aria-label="Project"
              value={draft.project}
              onChange={(e) => patch({ project: e.target.value })}
            >
              {data.projects.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.name}
                </option>
              ))}
            </Dropdown>
          </label>
          <label>
            Status
            <Dropdown
              aria-label="Status"
              value={draft.status}
              onChange={(e) => patch({ status: e.target.value as Draft["status"] })}
            >
              {statuses.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Dropdown>
          </label>
          <label>
            Priority
            <Dropdown
              aria-label="Priority"
              value={draft.priority}
              onChange={(e) => patch({ priority: e.target.value as Draft["priority"] })}
            >
              {priorities.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Dropdown>
          </label>
          <label>
            Assignee
            <Dropdown
              aria-label="Assignee"
              value={draft.assignee}
              onChange={(e) => patch({ assignee: e.target.value as Draft["assignee"] })}
            >
              {assignees.map((a) => (
                <option key={a} value={a}>
                  {a === "Me" ? data.name : a}
                </option>
              ))}
            </Dropdown>
          </label>
          {draft.assignee === "AI" && (
            <Reviewer data={data} value={draft.reviewer} onChange={(reviewer) => patch({ reviewer })} />
          )}
          <label>
            Due date
            <input
              type="date"
              value={draft.due ?? ""}
              onChange={(e) => patch({ due: e.target.value || null })}
            />
          </label>
          {(["parent", "blockedBy"] as const).map((f) => (
            <label key={f}>
              {f === "parent" ? "Parent issue" : "Blocked by"}
              <Dropdown value={draft[f] ?? ""} onChange={(e) => patch({ [f]: e.target.value || null })}>
                <option value="">None</option>
                {choices.map((i) => (
                  <option key={i.key} value={i.key}>
                    {i.key} · {i.title}
                  </option>
                ))}
              </Dropdown>
            </label>
          ))}
        </div>
        <label>
          Labels
          <input
            placeholder="Separate labels with commas"
            value={labels}
            onChange={(e) => {
              setLabels(e.target.value);
              setDirty(true);
            }}
          />
        </label>
        <div className="tag-options">
          {presets.slice(0, 8).map((p) => (
            <button
              type="button"
              key={p}
              aria-pressed={labelsNow.includes(p)}
              onClick={() => {
                setLabels(
                  (labelsNow.includes(p) ? labelsNow.filter((l) => l !== p) : [...labelsNow, p]).join(
                    ", ",
                  ),
                );
                setDirty(true);
              }}
            >
              <Label text={p} />
            </button>
          ))}
        </div>
        {draft.assignee === "AI" && existing?.assignee !== "AI" && (
          <p className="helper">
            {data.options.autoStart && data.options.t3Enabled
              ? "Saving an open issue starts the selected model in T3 Code when the repository is connected and blockers are cleared."
              : "An MCP agent can claim an unblocked Todo issue."}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
    </Modal>
  );
}
