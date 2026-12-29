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

- [x] `src/shared/model.ts`: add Zod schemas and TypeScript types for `factories`, `factory_runs`, `cron_jobs`, `cron_runs`, `FactorySnapshot`, `ProviderHealth`, `ThreadSnapshot`, and pure `factoryLaneFor(issue, latestRun)` lane selector.
- [x] `src/server/storage.ts`: transactional migration from `user_version` 12 to 13 creating `factories`, `factory_runs`, `cron_jobs`, and `cron_runs` with indexes and strict checks.
- [x] `src/server/tracker.ts`: add `Tracker` methods for factory configs, enqueueing and updating runs with leases, cron job CRUD, idempotent `cron_runs` recording, and `factorySnapshot()`.
- [x] `tests/team.ts` and existing migration tests (`tests/desktop.test.ts`, `tests/search.test.ts`, `tests/update.test.ts`, `tests/reviews.test.ts`, `tests/planning.test.ts`): add `dropFactory` helper and update expected `user_version` to 13.
- [x] `tests/factory-storage.test.ts`: verify v12 to v13 migration on existing data, foreign keys, optimistic version/lease guards, and `factoryLaneFor` transitions.
- [x] Gate: `npm run check && npm test` passes and Wave 1 is committed.

## Wave 2A: Bulk T3 state reader, local cron scheduler, and worktree GC

- [x] `src/server/t3-state.ts`: read-only bulk query of `~/.t3/userdata/statev2.sqlite` returning `Map<string, BulkThreadSnapshot>` with safe fallback when T3 DB is missing or locked.
- [x] `src/shared/cron-schedule.ts` and `src/server/cron.ts`: zero-dependency 5-field cron + `@every <N>s` schedule parser, `nextCronRun()`, idempotent `tick()` using `cron_runs(jobId, scheduledFor)`, and built-in job handlers (`dispatch_sweep`, `worktree_gc`, `pr_integrate`, `repo_audit`, `custom_agent`).
- [x] `src/server/worktree-gc.ts` and `src/server/worktrees.ts`: safe worktree GC and manual removal guard respecting active `resolution_sessions`, `pull_requests`, and `factory_runs`.
- [x] `tests/t3-state.test.ts`, `tests/cron-schedule.test.ts`, `tests/cron.test.ts`, `tests/worktree-gc.test.ts`: full unit tests passing.
- [x] Gate: `npm run check && npm test` passes on worktree branches and merged cleanly.

## Wave 2B: Factory reconciler, bounded worker pool, verify loop, and merge queue

- [x] `src/server/verify-runner.ts` and `src/server/provider-pool.ts`: bounded local worktree verification runner with process-group abort/timeout and provider cooldown/failover governor.
- [x] `src/server/factory.ts`: `FactoryEngine` single-flight reconciler keeping all external I/O outside SQLite write transactions:
  - Reconcile active `factory_runs` via injected `pollThreads` (`t3-state.ts`) and verify runner.
  - Multi-stage progression: `implement` to `verify` (local `verifyCommand` with failure tail retry up to `maxAttempts`) to `review` (`checkSecrets` plus optional second-family review model) to `integrate` / `deconflict`.
  - Per-repository serialized merge queue reusing `Reviews`, `review-git.ts`, and `conflicts.ts`, enforcing `allowImportedAutoMerge` default false and confirmed GitHub `MERGED` state before `Done`.
  - Global, per-project, and per-provider WIP concurrency caps, daily USD budget guard, and provider cooldown/failover from `limits.ts`.
  - `stopAll()` integration with `stop.ts` and `setMode('running' | 'draining' | 'paused')`.
- [x] `tests/factory.test.ts`, `tests/verify-runner.test.ts`, `tests/provider-pool.test.ts`: fake T3 and GitHub test doubles covering bounded concurrency (50 queued issues capped at N slots, zero duplicates), verify retry loop, provider failover on rate limit, serialized merge queue, imported-issue auto-merge block, and a 200-issue simulated drain soak test.
- [x] Gate: `npm run check && npm test` passes on worktree branches and merged cleanly.

## Wave 2C: Software factory Kanban view, SSE hub, and Cron drawer

- [x] `src/server/factory-sse.ts` and `tests/factory-sse.test.ts`: debounced SSE broadcaster with heartbeats, client caps, and clean disconnect handling.
- [x] `src/web/factory.tsx`: six-lane Kanban board (`Queue`, `Implementing`, `Verifying`, `Needs Human`, `Merge Queue`, `Shipped`) with WIP headers, live worker cards, drag-and-drop actions, top control strip (`Running`/`Draining`/`Paused`, `Stop All`, telemetry counters, provider health pills, daily budget bar), project factory settings modal, Cron Jobs drawer (list, create, toggle, edit, run now, recent run log), bulk selection actions, and SSE subscription (`/api/factory/stream`).
- [x] `src/web/factory.css`: responsive board, lane, card, telemetry, and drawer styling aligned with Kestrel's design tokens and dark theme.
- [x] Gate: `npm run check` passes cleanly on worktree branch and merged cleanly.

## Wave 3: Integration, HTTP/SSE endpoints, MCP tools, and E2E tests

- [x] Merge Wave 2A, 2B, and 2C branches cleanly onto `t3/software-factory-kanban`.
- [x] `src/server/server.ts`: wire `FactoryEngine` single-flight tick loop (and SSE broadcaster), add `/api/factory/state`, `/api/factory/stream`, `/api/factory/config`, `/api/factory/mode`, `/api/factory/enqueue`, `/api/factory/run-action`, `/api/factory/stop-all`, `/api/factory/crons`, `/api/factory/cron-run`.
- [x] `src/server/mcp-tools.ts`: add `factory_status`, `enqueue_factory`, `set_factory_mode`, and `manage_cron_job` routed through `Tracker`.
- [x] `src/web/main.tsx`: register `Factory` in top-level sidebar navigation and render `FactoryView`.
- [x] `tests/factory-mcp.test.ts`: verify factory and cron MCP tools respect `aiWrites`, workspace scoping, and validation.
- [x] `tests/e2e/factory.spec.ts`: Playwright E2E test driving the Factory Kanban view, mode controls, project factory settings, bulk queue/stop-all, live SSE updates, HTTP security boundaries, and Cron drawer against the real built server.
- [x] Gate: `npm run format && CI=1 npm run verify` passes.

## Wave 4: Verification, code review, and sign-off

- [x] Run `npm run format`, `CI=1 npm run verify`, and macOS Swift/plist checks (`swiftc -typecheck` and `plutil -lint`).
- [x] Run two Gemini Neon security, concurrency, and contract audit passes on the full diff (cross-family review skipped per user's Neon-only credit constraint).
- [x] Fix all verified P0, P1, and P2 findings across four parallel worktree streams plus final server/engine polish, re-verify full suite green, and check off every item in this file.
