# Software factory codebase to-do list

Goal: add an autonomous software factory system and Kanban view inside Kestrel so local cron jobs and a bounded worker pool drain queued issues through coding, verification, review, and serialized merge.

## Throughput checkpoint

- **Blocking first steps.** Confirm clean baseline (`npm ci && npm run check && npm test`), then land Wave 1 (schema v13, shared Zod contracts and lane state machine in `src/shared/model.ts`, and `Tracker` factory/cron methods) and commit before fanning out.
- **Independent workstreams.** After Wave 1 commits, run three file-disjoint delegates in parallel worktrees on Gemini Neon:
  - 2A: `src/server/t3-state.ts`, `src/server/cron.ts`, `tests/cron.test.ts`
  - 2B: `src/server/factory.ts`, `tests/factory.test.ts`
  - 2C: `src/web/factory.tsx`, `src/web/factory.css`
- **Shared mutable state.** Keep `src/server/server.ts`, `src/server/mcp-tools.ts`, and `src/web/main.tsx` out of Wave 2. Wire them in one owner pass in Wave 3.
- **Smallest safe decomposition.** Three implementation waves plus one verification and review wave. All subagents use `antigravity/gemini-4-neon` (`thought_level: xhigh`) per user credit constraint.

## Wave 1: Schema v13, shared contracts, and Tracker CRUD (blocking foundation)

- [ ] `src/shared/model.ts`: add Zod schemas and TypeScript types for `factories`, `factory_runs`, `cron_jobs`, `cron_runs`, `FactorySnapshot`, `ProviderHealth`, `ThreadSnapshot`, and pure `factoryLaneFor(issue, latestRun)` lane selector.
- [ ] `src/server/storage.ts`: transactional migration from `user_version` 12 to 13 creating `factories`, `factory_runs`, `cron_jobs`, and `cron_runs` with indexes and strict checks.
- [ ] `src/server/tracker.ts`: add `Tracker` methods for factory configs, enqueueing and updating runs with leases, cron job CRUD, idempotent `cron_runs` recording, and `factorySnapshot()`.
- [ ] `tests/team.ts` and existing migration tests (`tests/desktop.test.ts`, `tests/search.test.ts`, `tests/update.test.ts`, `tests/reviews.test.ts`, `tests/planning.test.ts`): add `dropFactory` helper and update expected `user_version` to 13.
- [ ] `tests/factory-storage.test.ts`: verify v12 to v13 migration on existing data, foreign keys, optimistic version/lease guards, and `factoryLaneFor` transitions.
- [ ] Gate: `npm run check && npm test` passes and Wave 1 is committed.

## Wave 2A: Bulk T3 state reader, local cron scheduler, and worktree GC

- [ ] `src/server/t3-state.ts`: read-only bulk query of `~/.t3/userdata/statev2.sqlite` returning `Map<string, ThreadSnapshot>` with safe fallback when T3 DB is missing or locked.
- [ ] `src/server/cron.ts`: zero-dependency 5-field cron + `@every <N>s` schedule parser, `nextCronTime()`, idempotent `tickCrons()` using `cron_runs(jobId, scheduledFor)`, and built-in job handlers (`dispatch_sweep`, `worktree_gc`, `pr_integrate`, `repo_audit`, `custom_agent`).
- [ ] `tests/cron.test.ts`: test cron schedule parsing, next-run calculation, restart/sleep dedup, `dispatch_sweep`, and `worktree_gc` pruning only clean merged/canceled worktrees.
- [ ] Gate: `npm run check && npm test` passes on worktree branch.

## Wave 2B: Factory reconciler, bounded worker pool, verify loop, and merge queue

- [ ] `src/server/factory.ts`: `FactoryEngine` single-flight reconciler keeping all external I/O outside SQLite write transactions:
  - Reconcile active `factory_runs` via injected `pollThreads` (`t3-state.ts`) and verify runner.
  - Multi-stage progression: `implement` to `verify` (local `verifyCommand` with failure tail retry up to `maxAttempts`) to `review` (`checkSecrets` plus optional second-family review model) to `integrate` / `deconflict`.
  - Per-repository serialized merge queue reusing `Reviews`, `review-git.ts`, and `conflicts.ts`, enforcing `allowImportedAutoMerge` default false and confirmed GitHub `MERGED` state before `Done`.
  - Global, per-project, and per-provider WIP concurrency caps, daily USD budget guard, and provider cooldown/failover from `limits.ts`.
  - `stopAll()` integration with `stop.ts` and `setMode('running' | 'draining' | 'paused')`.
- [ ] `tests/factory.test.ts`: fake T3 and GitHub test doubles covering bounded concurrency (50 queued issues capped at N slots, zero duplicates), verify retry loop, provider failover on rate limit, serialized merge queue, imported-issue auto-merge block, and a 200-issue simulated drain stress test.
- [ ] Gate: `npm run check && npm test` passes on worktree branch.

## Wave 2C: Software factory Kanban view and Cron drawer

- [ ] `src/web/factory.tsx`: six-lane Kanban board (`Queue`, `Implementing`, `Verifying`, `Needs Human`, `Merge Queue`, `Shipped`) with WIP headers, live worker cards, drag-and-drop actions, top control strip (`Running`/`Draining`/`Paused`, `Stop All`, telemetry counters, provider health pills, daily budget bar), project factory settings modal, Cron Jobs drawer (list, create, toggle, edit, run now, recent run log), bulk selection actions, and SSE subscription (`/api/factory/stream`).
- [ ] `src/web/factory.css`: responsive board, lane, card, telemetry, and drawer styling aligned with Kestrel's design tokens and dark theme.
- [ ] Gate: `npm run check` passes cleanly on worktree branch.

## Wave 3: Integration, HTTP/SSE endpoints, MCP tools, and E2E tests

- [ ] Merge Wave 2A, 2B, and 2C branches cleanly onto `t3/software-factory-kanban`.
- [ ] `src/server/server.ts`: wire `FactoryEngine` single-flight tick loop (and SSE broadcaster), add `/api/factory/state`, `/api/factory/stream`, `/api/factory/config`, `/api/factory/mode`, `/api/factory/enqueue`, `/api/factory/run-action`, `/api/factory/stop-all`, `/api/factory/crons`, `/api/factory/cron-run`.
- [ ] `src/server/mcp-tools.ts`: add `factory_status`, `enqueue_factory`, `set_factory_mode`, and `manage_cron_job` routed through `Tracker`.
- [ ] `src/web/main.tsx`: register `Factory` in top-level sidebar navigation and render `FactoryView`.
- [ ] `tests/factory-mcp.test.ts`: verify factory and cron MCP tools respect `aiWrites`, workspace scoping, and validation.
- [ ] `tests/e2e/factory.spec.ts`: Playwright E2E test driving the Factory Kanban view, mode controls, project factory settings, drag/queue actions, and Cron drawer against the real built server.
- [ ] Gate: `npm run format && CI=1 npm run verify` passes.

## Wave 4: Verification, code review, and sign-off

- [ ] Run `npm run format`, `CI=1 npm run verify`, and macOS Swift/plist checks (`swiftc -typecheck` and `plutil -lint`).
- [ ] Run a fresh Gemini Neon code review pass on the full diff (noting cross-family independent review is skipped per user's Neon-only credit constraint).
- [ ] Fix any findings, re-verify green, and check off every completed item in this file.
