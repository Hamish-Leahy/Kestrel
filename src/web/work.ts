import { closed, type Issue, type Plan } from "../shared/model";

export type WorkView = "mine" | "ai" | "reviews" | "archive";

export function needsReview(item: Issue | Plan) {
  if (item.archived) return false;
  if ("kind" in item) return !!item.reviewSource;
  return (
    item.status === "In review" &&
    (item.assignee === "AI" || !!item.reviewer) &&
    (!item.prStatus || item.prStatus === "Needs attention")
  );
}

export function inWorkView(item: Issue | Plan, view: WorkView) {
  if (item.archived || view === "archive") return item.archived && view === "archive";
  if (view === "mine") return item.assignee === "Me";
  if (view === "reviews") return needsReview(item);
  if ("kind" in item) return item.assignee === "AI" || needsReview(item);
  return item.assignee === "AI" && !closed(item);
}
