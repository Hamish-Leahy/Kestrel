import { ChevronDown, Plus } from "lucide-react";
import { useState } from "react";
import type { Draft, ItemType, PlanDraft, State } from "../shared/model";
import { Editor } from "./editor";
import { itemTypes, KindIcon } from "./item-types";
import { PlanEditor } from "./planning";
import { Popup } from "./ui";

export function NewItem({ type, create }: { type: ItemType; create: (type: ItemType) => void }) {
  const action = type === "Documentation" ? "New document" : `New ${type.toLowerCase()}`;
  const choices = itemTypes;
  return (
    <div className="new-item">
      <button
        className="primary"
        aria-label="New item"
        aria-description={action}
        aria-keyshortcuts="N"
        title={`${action} (N)`}
        onClick={() => create(type)}
      >
        <Plus />
        <span>New item</span>
        <kbd>N</kbd>
      </button>
      <Popup
        label="Choose item type"
        align="right"
        trigger={<ChevronDown size={17} />}
        className="new-item-choose"
        popupClassName="new-item-menu"
      >
        {(close) => (
          <>
            <small>New item</small>
            {choices.map((choice, index) => (
              <button
                key={choice}
                aria-label={choice}
                aria-pressed={choice === type}
                onKeyDown={(e) => {
                  const next = {
                    ArrowDown: index + 1,
                    ArrowUp: index - 1,
                    Home: 0,
                    End: choices.length - 1,
                  }[e.key];
                  if (next === undefined) return;
                  e.preventDefault();
                  e.currentTarget.parentElement
                    ?.querySelectorAll("button")
                    [(next + choices.length) % choices.length]?.focus();
                }}
                onClick={() => {
                  close();
                  create(choice);
                }}
              >
                <KindIcon kind={choice} />
                {choice}
                {type === choice && <span className="push">Default</span>}
              </button>
            ))}
          </>
        )}
      </Popup>
    </div>
  );
}

// Keep the fields unique to each editor when switching types in an unsaved item.
export function CreateItem({
  data,
  initial,
  defaults,
  close,
  refresh,
  remember,
  openIssue,
}: {
  data: State;
  initial: { kind: "create"; initial: Partial<Draft> } | { kind: "plan"; initial: Partial<PlanDraft> };
  defaults: Partial<Draft>;
  close: () => void;
  refresh: () => Promise<void>;
  remember: (type: ItemType) => void;
  openIssue: (id: string) => void;
}) {
  const [type, select] = useState<ItemType>(
    initial.kind === "create" ? "Issue" : (initial.initial.kind ?? "Idea"),
  );
  const [issue, setIssue] = useState<Partial<Draft>>(
    initial.kind === "create" ? initial.initial : defaults,
  );
  const [plan, setPlan] = useState<Partial<PlanDraft>>(initial.kind === "plan" ? initial.initial : {});
  const [generated, setGenerated] = useState(false);
  const [dirty, setDirty] = useState(false);
  function choose(next: ItemType, draft: Draft | PlanDraft, edited: boolean, fromCode = generated) {
    const { title, description, project, priority, assignee } = draft;
    const common = { title, description, priority, assignee };
    setDirty(edited);
    setGenerated(fromCode);
    if ("kind" in draft) {
      setPlan(draft);
      if (next === "Issue") setIssue({ ...issue, ...common, project: project ?? undefined });
    } else {
      setIssue(draft);
      setPlan({ ...plan, ...common, project });
    }
    select(next);
    remember(next);
  }
  return type === "Issue" ? (
    <Editor
      data={data}
      initial={issue}
      close={close}
      choose={choose}
      initialDirty={dirty}
      complete={async (i) => {
        await refresh();
        openIssue(i.key);
      }}
    />
  ) : (
    <PlanEditor
      key={type}
      data={data}
      initial={{ ...plan, kind: type }}
      close={close}
      refresh={refresh}
      openIssue={openIssue}
      choose={choose}
      generated={generated}
      initialDirty={dirty}
    />
  );
}
