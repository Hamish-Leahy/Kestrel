import {
  BookOpen,
  Bug,
  CheckSquare2,
  CircleDot,
  FileText,
  FlaskConical,
  Layers,
  Lightbulb,
} from "lucide-react";
import { type ItemType, planKinds, roadmapKinds } from "../shared/model";

export const kinds = {
  Documentation: {
    icon: BookOpen,
    hint: "Write a guide or generate one from a local repository.",
    prompt: "",
  },
  Idea: {
    icon: Lightbulb,
    hint: "What problem did you notice? Who would benefit?",
    prompt: "Explore two approaches and recommend the smallest useful experiment.",
  },
  Feature: {
    icon: Layers,
    hint: "Who is this for? Describe what they should be able to do.",
    prompt: "Outline the user flow, scope and implementation steps. Flag edge cases and suggest tests.",
  },
  Task: {
    icon: CheckSquare2,
    hint: "What needs doing? Include any constraints or dependencies.",
    prompt: "Break this task into concrete steps and explain how to verify the result.",
  },
  Bug: {
    icon: Bug,
    hint: "What happened? What did you expect? How can we reproduce it?",
    prompt: "Propose a reproduction, likely causes, the smallest fix and a regression test.",
  },
  Research: {
    icon: FlaskConical,
    hint: "What question should we answer? Which sources or constraints matter?",
    prompt: "Define the unknowns, evidence needed and a short research plan.",
  },
  Note: {
    icon: FileText,
    hint: "Capture a thought, decision or useful reference…",
    prompt: "Summarize the key decisions, open questions and possible follow-up work.",
  },
};
export const collections = {
  documentation: { name: "Documentation", kind: "Documentation", icon: BookOpen },
  notes: { name: "Notes", kind: "Note", icon: FileText },
  bugs: { name: "Bugs", kind: "Bug", icon: Bug },
  features: { name: "Features", kind: "Feature", icon: Layers },
  ideas: { name: "Ideas", kind: "Idea", icon: Lightbulb },
  tasks: { name: "Tasks", kind: "Task", icon: CheckSquare2 },
  research: { name: "Research", kind: "Research", icon: FlaskConical },
} as const;
export function KindIcon({ kind }: { kind: ItemType }) {
  const Icon = kind === "Issue" ? CircleDot : kinds[kind].icon;
  return <Icon className={`kind-icon kind-${kind}`} size={16} />;
}

export const itemTypes = ["Issue", ...planKinds] as const;

export function ItemTypes({
  value,
  choose,
  editing,
  disabled,
  hasProjects,
}: {
  value: ItemType;
  choose: (type: ItemType) => void;
  editing?: boolean;
  disabled?: boolean;
  hasProjects: boolean;
}) {
  return (
    <fieldset className="plan-kinds" aria-label="Item type">
      {(editing ? roadmapKinds : itemTypes).map((type) => (
        <button
          key={type}
          type="button"
          aria-pressed={type === value}
          disabled={disabled || (type === "Issue" && !hasProjects)}
          title={type === "Issue" && !hasProjects ? "Create a project first" : undefined}
          onClick={() => {
            if (value !== type) choose(type);
          }}
        >
          <KindIcon kind={type} />
          {type === "Documentation" ? "Document" : type}
        </button>
      ))}
    </fieldset>
  );
}
