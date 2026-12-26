import { Check, Sparkles } from "lucide-react";
import { useContext, useState } from "react";
import { type Assignee, assignees, type Plan } from "../shared/model";
import { Dropdown } from "./dropdown";
import { Avatar, api, errorText, Name, Notice } from "./ui";

export function PlanAssignee({
  value,
  change,
  disabled,
}: {
  value: Assignee;
  change: (who: Assignee) => void;
  disabled?: boolean;
}) {
  const name = useContext(Name);
  return (
    <label className="plan-assignee">
      <span>Assignee</span>
      <Dropdown
        aria-label="Assignee"
        icon={<Avatar who={value} />}
        disabled={disabled}
        value={value}
        onChange={(e) => change(e.target.value as Assignee)}
      >
        {assignees.map((who) => (
          <option key={who} value={who}>
            {who === "Me" ? name : who}
          </option>
        ))}
      </Dropdown>
    </label>
  );
}

export function PlanReview({
  plan,
  workspace,
  disabled,
  close,
  refresh,
}: {
  plan: Plan;
  workspace: string;
  disabled: boolean;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const notice = useContext(Notice);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  async function review() {
    if (disabled || busy) return;
    wait(true);
    try {
      await api(workspace, "review-plan", { id: plan.id, version: plan.version });
      await refresh();
      close();
      notice(`${plan.kind} reviewed`);
    } catch (err) {
      fail(errorText(err));
      wait(false);
    }
  }
  return (
    <div className="plan-review">
      <Sparkles size={16} />
      <div>
        <strong>Needs review</strong>
        <small>
          {plan.reviewSource}
          {plan.assignee === "AI" && " · Moves to My work when reviewed"}
        </small>
      </div>
      <button
        className="control push"
        type="button"
        disabled={disabled || busy}
        onClick={review}
        title={disabled ? "Save your edits and open the latest version before reviewing." : undefined}
      >
        <Check /> Mark reviewed
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
