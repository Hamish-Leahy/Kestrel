import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import type { StopResult, StopTarget } from "../shared/model";
import { recordThread, session, threadState } from "./t3";
import { Problem, type Tracker } from "./tracker";

const threadInfo = z.object({
  threadId: z.string(),
  branch: z.string(),
  status: z.string(),
  activeRunId: z.string().nullable(),
  latestRunId: z.string().nullable(),
  pendingRequestCount: z.number().optional(),
});

function checkGroup(tracker: Tracker, key: string, targets: StopTarget[]) {
  for (const target of targets) {
    const issue = tracker.checkStop(target);
    if ((issue.resolvingKey || issue.key) !== key)
      throw new Problem("The conflict resolution group changed. Refresh and retry.", 409);
  }
  const peers = tracker.db.prepare("SELECT key FROM pull_requests WHERE resolvingKey=?").all(key);
  for (const peer of peers) {
    if (!targets.some((t) => t.key === peer.key))
      throw new Problem(`Select ${peer.key} too. It shares the T3 session on ${key}.`, 409);
  }
}

async function interrupt(client: Client, tracker: Tracker, key: string, targets: StopTarget[]) {
  const current = session(tracker, key);
  if (!current?.thread) throw new Problem("Wait for T3 to finish starting, then retry.");
  const threadId = current.thread;
  async function read() {
    const result = await client.callTool({
      name: "t3_thread_read",
      arguments: { threadId, limit: 1, maxCharsPerItem: 1 },
    });
    const { thread } = z.object({ thread: threadInfo }).parse(result.structuredContent);
    if (thread.threadId !== threadId || thread.branch !== current?.branch)
      throw new Problem("The linked thread or branch changed. Check T3 Code.");
    return thread;
  }
  const before = await read();
  const runId = before.activeRunId;
  if (!runId) {
    recordThread(tracker, current, { thread: before });
    if (threadState({ thread: before }).status === "Stopped") return;
    throw new Problem("This thread is no longer running. Check its latest state.");
  }
  checkGroup(tracker, key, targets);
  const latest = session(tracker, key);
  if (latest?.thread !== threadId || latest.started !== current.started)
    throw new Problem("The session changed. Refresh and retry.");
  const result = await client.callTool({
    name: "t3_thread_interrupt",
    arguments: { threadId, runId, stop: true },
  });
  const ack = z.object({ threadId: z.literal(threadId), runId: z.literal(runId) });
  if (result.isError || !ack.safeParse(result.structuredContent).success)
    throw new Problem("T3 did not accept the stop request. Check the linked session.");
  // Acknowledgement can precede the actual interrupt. Never infer a stop from a request alone.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await delay(400);
    const after = await read();
    if (after.activeRunId !== runId) {
      if (
        after.latestRunId === runId &&
        !after.activeRunId &&
        recordThread(tracker, current, { thread: after })?.status === "Stopped"
      )
        return;
      break;
    }
  }
  throw new Problem("T3 has not confirmed the stop. Refresh the linked session.");
}

export async function stopIssues(
  tracker: Tracker,
  targets: StopTarget[],
  connect: () => Promise<Client | { authorize: string }>,
): Promise<StopResult> {
  const groups = new Map<string, StopTarget[]>();
  const local: StopTarget[] = [];
  for (const target of targets) {
    const issue = tracker.checkStop(target);
    if (target.target !== "session") {
      local.push(target);
      continue;
    }
    const key = issue.resolvingKey || issue.key;
    const group = groups.get(key) ?? [];
    group.push(target);
    groups.set(key, group);
  }
  for (const [key, group] of groups) checkGroup(tracker, key, group);
  const client = groups.size ? await connect() : undefined;
  if (client && "authorize" in client) return client;
  const failures = [];
  try {
    tracker.stopLocal(local);
    if (client) {
      for (const [key, group] of groups) {
        try {
          await interrupt(client, tracker, key, group);
        } catch (e) {
          const message = e instanceof Problem ? e.message : "Could not verify the stop in T3 Code.";
          for (const item of group) failures.push({ key: item.key, message });
        }
      }
    }
  } finally {
    await client?.close();
  }
  return { failures };
}
