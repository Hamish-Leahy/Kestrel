# Kestrel

A local issue tracker for macOS. Plan work in a list or board, assign a ticket to T3 Code, review the resulting change, and follow the pull request through to a confirmed merge. The Mac app, browser and MCP server share one SQLite database.

[Open Kestrel](http://127.0.0.1:4317/) · [HLD reviews](http://127.0.0.1:4317/#/hld/reviews) · [Personal](http://127.0.0.1:4317/#/personal/issues)

## Install on a Mac

Use Node.js 24.15 or newer, npm, Git and the Xcode Command Line Tools. GitHub features use a signed-in GitHub CLI (`gh auth status`). For AI resolution, install the T3 CLI at `~/.t3/bin/t3` and configure the Codex provider with access to GPT-5.6 Luna.

```sh
npm ci
npm run install:mac
open ~/Applications/Kestrel.app
```

The installer builds and ad-hoc signs the app, installs a per-user launch agent, and checks the service at `http://127.0.0.1:4317/api/health`. It needs no administrator access. Rerun the installer after changing source. Reload the app with ⌘R to pick up a new build. `npm run uninstall:mac` removes the app, agent and runtime while retaining your data and backups.

## Organize work

- Use **+** in the workspace menu to add a workspace. HLD and Personal are included. Create a project or connect a local Git repository. Project prefixes are unique across workspaces.
- In **Settings → Git & sync**, select discovery folders, automatic connection, destination workspace and sync interval. The starting folder is `~/Desktop/Code` and the default destination is HLD. Grant Desktop access in macOS if prompted. Discovery skips hidden folders, symlinks and common dependency/build directories, stops at a Git root and groups worktrees. Each root is bounded to eight levels and 4,000 folders.
- Enable **Read GitHub issues** to import open and optionally closed issues from GitHub origins through the signed-in CLI. A source URL identifies each imported issue. Sync updates unedited imports and preserves local edits. It does not publish local edits to GitHub issues. Discovery and GitHub import are opt-in on a fresh database.
- **Projects** supports custom logos, moving, archiving, restoring and selecting multiple projects for archive or deletion. Deletion requires typed confirmation and saves a database snapshot first. It removes local tracking data, leaves Git folders and GitHub untouched, and excludes the folder from automatic rediscovery. Reconnect the folder manually to include it again.
- Use **C** for a new issue, **⌘K** or **/** for search, **⌘Enter** to post a comment and **Esc** to close a panel. List, board and dropdowns follow Backlog → Todo → In progress → In review → Done, with Canceled last.
- Mention a local key such as `KES-42` in a commit subject or branch, or use a GitHub issue number such as `#42` within its project. You can also link recent commits manually.

## Assign, review and merge

1. Assign an open ticket to **AI** and choose the human reviewer. Configure additional names in **Settings → AI agents**. By default, assigning from the app queues a GPT-5.6 Luna session and can consume provider credits. Blocked tickets wait. You can turn off automatic starts or use **Resolve with AI** on an individual ticket.
2. Kestrel sends the issue details and up to eight recent comments to T3. T3 uses a separate Git worktree and a unique issue branch. Open the linked session to inspect the work. Kestrel checks session state at startup, on focus, when you open the ticket and periodically. Stopped sessions, requests for input, failures and reported usage limits stay visible.
3. A completed session on an active AI ticket moves it from **In progress** to **In review**. The reviewer receives an in-app alert on this Mac. Reviewer names are local labels. They do not create accounts, send email or grant GitHub approvals.
4. Inspect the worktree and tests, expand the file list, and review the editable PR title and description. The description includes issue context, the source link if available, the final T3 report, file summary and reviewer. Check that this text is suitable for the repository's audience.
5. **Mark reviewed** is the publishing action. It commits outstanding changes in the dedicated worktree, including non-ignored new files, pushes the reviewed branch, and creates or reconnects a GitHub PR targeting `origin/main`. The server resolves renamed repositories before writing. It checks the previewed tree and branch, pins the PR head, waits for checks and approvals and prefers a squash merge when available. It never force-pushes or bypasses branch rules.
6. The local service rechecks pending PRs every 30 seconds while your Mac is awake. Use **Pause auto-merge** while waiting to stop Kestrel's pending action. Failures and changed heads require another review. The PR link, activity and alerts stay with the ticket. Only a confirmed merge completes this workflow and moves the ticket to **Done**. The main checkout is left alone. Fetch or pull changes there on your own schedule.

Publishing requires a GitHub origin with a matching push destination, a fetched `origin/main`, a Git author identity, and permission to push and merge. Reviews with no linked T3 worktree can be completed locally. Only connect trusted repositories. Git commands can run local repository hooks and filters.

## Connect an MCP client

Open **MCP server** in the sidebar and copy the generated stdio configuration. This uses the installed Node executable and runtime, including paths with spaces. Start a fresh client session after changing the configuration. For a source checkout, build first and use `node dist/mcp.mjs`. Standard output is reserved for MCP messages.

| Goal | Tools |
| --- | --- |
| Locate work | `list_workspaces`, `search_issues`, `get_issue` |
| Maintain tickets | `create_issue`, `update_issue`, `add_comment` |
| Claim a task | `claim_next` |
| Track changes | `activity_since`, `git_activity` |

Clients can read all workspaces. Restrict writes and claims in **Settings → AI agents**. Claims are transactional and skip examples, blocked work and existing T3 jobs. MCP assignments do not start paid sessions. MCP has no PR approval, push or merge tool. Use the latest issue version for updates and re-read on conflict.

## Data and recovery

The service listens on IPv4 loopback only and validates the host, origin and a local JSON request header. It is designed for a trusted, single-user Mac. Local processes with access to your account can access the data. SQLite and snapshots are ordinary files. Keep them private.

| Location under your home directory | Contents |
| --- | --- |
| `Library/Application Support/Kestrel/kestrel.sqlite` | Workspaces, issues, activity, review state and settings |
| `Library/Application Support/Kestrel/backups/` | Consistent SQLite snapshots |
| `Library/Application Support/Kestrel/runtime/` | Installed web assets, HTTP and MCP bundles |
| `Library/Application Support/Kestrel/{server,error}.log` | Local service logs |
| `Library/LaunchAgents/local.kestrel.tracker.plist` | Login service definition |

Create a snapshot in **Settings → Data** or run `npm run backup` after building. Keep a copy on a separate volume. For recovery, stop the launch agent, dev server and connected MCP processes first. Preserve the current database together with its `-wal` and `-shm` files in a separate folder. Verify the selected snapshot with `sqlite3 "$snapshot" 'PRAGMA integrity_check; PRAGMA foreign_key_check;'`. Expect only `ok`. Restore a copy of the snapshot as `kestrel.sqlite` without old sidecars. Check for queued AI work and pending PRs before restarting. Reinstalling the Mac app restarts the service.

## Development

```sh
npm ci
KESTREL_HOME="$(mktemp -d)" npm run dev
```

The Vite UI runs on 127.0.0.1 port 5173 with the API on port 4318. Without an explicit home, development uses the installed database when present or `.local/dev` otherwise. The installed service handles periodic sync. For a standalone production build use `npm run build` and `npm start`. Override `KESTREL_HOME` or `KESTREL_PORT` to isolate it from the installed service.

`npm run verify` checks TypeScript and Biome, runs Node tests, builds the app and runs Playwright. Local browser tests use Chrome. For bundled Chromium run `npx playwright install chromium` then `CI=1 npm run verify`. Tests use temporary SQLite files, local Git worktrees and simulated GitHub and T3 responses. CI also checks Swift, the app plist and npm dependencies.

See [AGENTS.md](AGENTS.md) for the contributor workflow. The shared data contract is in [model.ts](src/shared/model.ts), migrations in [storage.ts](src/server/storage.ts), issue rules in [tracker.ts](src/server/tracker.ts), and the PR lifecycle in [reviews.ts](src/server/reviews.ts).
