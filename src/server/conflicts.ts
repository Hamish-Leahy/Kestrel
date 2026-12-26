import { z } from "zod";
import type { MergeConflict } from "../shared/model";
import { git } from "./git";
import { command, fetchObjects, type Snapshot } from "./review-git";

const limit = 50;
const oid = z.string().regex(/^[0-9a-f]{40,64}$/);
const candidate = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["OPEN", "MERGED"]),
  baseRefName: z.string(),
  headRefOid: oid,
  mergeCommit: z.object({ oid }).nullish(),
});
type Candidate = z.infer<typeof candidate>;

async function list(repo: string, state: "open" | "merged"): Promise<Candidate[]> {
  const raw = await command("gh", [
    "pr",
    "list",
    "--repo",
    repo,
    "--base",
    "main",
    "--state",
    state,
    "--limit",
    String(limit + 1),
    "--json",
    "number,title,state,baseRefName,headRefOid,mergeCommit",
  ]);
  return candidate.array().parse(JSON.parse(raw));
}

// In --stdin mode Git returns one NUL-delimited result per pair. A conflict is a
// normal result (0), distinct from a clean merge (1) or a failed Git invocation.
async function compare(root: string, head: string, commits: string[]) {
  const refs = [...new Set(commits)];
  const raw = await command(
    "git",
    ["--no-replace-objects", "merge-tree", "--stdin", "-z", "--name-only", "--no-messages"],
    root,
    refs.map((ref) => `${head} ${ref}\n`).join(""),
  );
  const results = raw.split("\0\0");
  return new Map(
    refs.map((ref, index) => {
      const [clean, tree, ...paths] = results[index].split("\0");
      if (!["0", "1"].includes(clean) || !oid.safeParse(tree).success)
        throw new Error("Invalid merge-tree response");
      return [ref, paths] as const;
    }),
  );
}

export async function conflictReport(
  { root, originRepo, repo, head }: Snapshot,
  number: number,
  main: string,
  candidates = list,
  fetch = fetchObjects,
): Promise<MergeConflict> {
  const result: MergeConflict = { main, files: [], pulls: [], peers: [], partial: false };
  // GitHub's DIRTY state remains authoritative if the local Git version, network,
  // or history doesn't allow us to reconstruct all the conflicts.
  try {
    oid.parse(main);
    await fetch(root, originRepo, [main]);
    result.files = (await compare(root, head, [main])).get(main) ?? [];
    if (!result.files.length) result.partial = true;
    const history = new Set(
      (await git(root, "rev-list", "--first-parent", `${head}..${main}`)).split("\n"),
    );
    for (const state of ["open", "merged"] as const) {
      try {
        const rows = await candidates(repo, state);
        if (rows.length > limit) result.partial = true;
        const peers = rows
          .slice(0, limit)
          .filter(
            (p) =>
              p.number !== number &&
              p.baseRefName === "main" &&
              p.state.toLowerCase() === state &&
              (p.state === "OPEN"
                ? p.headRefOid !== head
                : p.mergeCommit && history.has(p.mergeCommit.oid)),
          );
        if (!peers.length) continue;
        if (state === "open")
          await fetch(
            root,
            originRepo,
            peers.map((p) => p.headRefOid),
          ).catch(() => {
            // A single inaccessible fork should not hide PRs we can still compare locally.
            result.partial = true;
          });
        const pairs = [];
        for (const peer of peers) {
          if (peer.state === "MERGED" && peer.mergeCommit) {
            const tip = peer.mergeCommit.oid;
            pairs.push({ peer, tip, before: `${tip}^1` });
          } else {
            const tip = peer.headRefOid;
            const before = await git(root, "merge-base", main, tip).catch(() => "");
            if (before) pairs.push({ peer, tip, before });
            else result.partial = true;
          }
        }
        if (!pairs.length) continue;
        const paths = await compare(
          root,
          head,
          pairs.flatMap(({ tip, before }) => [tip, before]),
        );
        for (const { peer, tip, before } of pairs) {
          // Exclude conflicts inherited from main, e.g. every newer PR branched
          // after an incompatible squash. Same-file edits alone aren't conflicts.
          const files = paths
            .get(tip)
            ?.filter(
              (f) =>
                !paths.get(before)?.includes(f) && (peer.state === "OPEN" || result.files.includes(f)),
            );
          if (files?.length)
            result.pulls.push({
              number: peer.number,
              title: peer.title,
              state: peer.state,
              sha: tip,
              files,
            });
        }
      } catch {
        result.partial = true;
      }
    }
  } catch {
    result.partial = true;
  }
  return result;
}
