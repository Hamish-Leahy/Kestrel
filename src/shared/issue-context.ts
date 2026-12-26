import type { Event, Issue } from "./model";

// Keep the handoff preview and the context sent to T3 identical.
export function issueContext(workspace: string, project: string, issue: Issue, events: Event[]) {
  return {
    workspace,
    project,
    issue: issue.key,
    title: issue.title,
    description: issue.description,
    source: issue.source,
    labels: issue.labels,
    comments: events
      .filter((e) => e.kind === "comment")
      .slice(-8)
      .map((e) => e.body.slice(0, 4000)),
  };
}
