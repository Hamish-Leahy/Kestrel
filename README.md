<div align="center">

<img src="public/kestrel.svg" width="72" alt="Kestrel logo" />

# Kestrel

**Your local AI planning hub.** Keep the first sketch, the feature brief and the work that ships it together.

[![macOS 13.5+](https://img.shields.io/badge/macOS-13.5%2B-111111?logo=apple&logoColor=white)](#install)
[![Node.js 24.15+](https://img.shields.io/badge/Node.js-24.15%2B-339933?logo=nodedotjs&logoColor=white)](#build-from-source)
[![Local first](https://img.shields.io/badge/data-local%20first-EA501C)](#data-security-and-recovery)
[![MCP compatible](https://img.shields.io/badge/MCP-compatible-C84012)](#connect-ai-agents)

[Features](#features) · [Screenshots](#screenshots) · [Install](#install) · [Using Kestrel](#using-kestrel) · [Connect AI agents](#connect-ai-agents) · [Data](#data-security-and-recovery) · [Development](#development)

Guides: [Projects and issues](docs/projects.md) · [From AI assignment to merge](docs/review.md) · [Connect an MCP client](docs/mcp.md) · [Data and recovery](docs/data.md) · [Development](docs/development.md)

</div>

Kestrel brings ideas, notes, issues and codebase documentation into one searchable Home on your Mac. Plan on your own, prepare a brief for an AI agent, or follow a change through review and merge. Everything stays in a local SQLite database.

## Features

| | |
| --- | --- |
| **Plan** | Capture ideas, features, tasks, bugs, research notes and documentation. Turn an idea into an issue or prepare an **AI brief** with a local template. |
| **Track** | Issues move through Backlog, Todo, In progress, In review and Done. Use the list, board, filters, bulk actions and a Roadmap of Now, Next and Later. |
| **Document** | Write Markdown with live preview, or generate a draft guide from a connected repository without running project scripts. |
| **Connect** | Sync issues from GitHub, link Git commits and branches, and let AI agents read and update work through MCP. |
| **Review** | Track AI sessions, review worktrees and publish reviewed changes as GitHub pull requests that merge only after checks and approvals. |
| **Own your data** | A single local database with encrypted desktop backups, no account and no password reset. Your data never leaves your Mac unless you connect an external service. |

## Screenshots

<div align="center">
  <img src="docs/images/home.png" alt="Kestrel Home showing items across types, projects and statuses" width="100%" />
</div>

<br />

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/roadmap.png" alt="Roadmap with Now, Next and Later columns" width="100%" />
      <p align="center"><b>Roadmap</b><br /><sub>Active work in Now, Next and Later, with plans and issues side by side.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/issues-board.png" alt="All issues board grouped by status" width="100%" />
      <p align="center"><b>Issue board</b><br /><sub>Backlog through Done, with projects, labels, priority and assignees.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/issue-detail.png" alt="Issue detail with AI context, activity and details panel" width="100%" />
      <p align="center"><b>Issue detail</b><br /><sub>Description, AI context, activity history and the suggested branch.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/documentation.png" alt="Documentation list for projects in a workspace" width="100%" />
      <p align="center"><b>Documentation</b><br /><sub>Markdown guides and generated codebase overviews, kept with each project.</sub></p>
    </td>
  </tr>
</table>

<p align="center"><sub>Demo data is fictional. Screenshots were taken from a temporary database.</sub></p>

## Install

### Kestrel Desktop for macOS

1. Open the DMG for your Mac, drag **Kestrel** to **Applications**, eject the disk image and open the copy in Applications. The desktop app requires macOS 13.5 or later. It uses macOS WebKit and includes Node, SQLite, the local server and the MCP bridge. The local build is ad-hoc signed. See **Install Help.txt** on the disk image for first-open instructions.
2. Review the local database location and choose whether to include example issues.
3. Choose and confirm a password of at least 12 characters. **Save it somewhere safe. There is no password reset.** The password protects the database and its backups.
4. Choose **Allow local MCP access** to set up clients or **Skip for now** to keep access off. You can return through **MCP server** in the sidebar.
5. Enter your display name and choose **Launch Kestrel**. On later launches, unlock the database with your password. If setup was interrupted, it resumes after unlock.

<details>
<summary><b>First-open and privacy prompts</b></summary>

<br />

If macOS cannot verify the developer, only proceed if you trust the source and have verified the download. After attempting to launch Kestrel, open **System Settings → Privacy & Security**, find Kestrel in Security and choose **Open Anyway**. Stop if macOS reports malware, damage or a threat to your computer. See [Apple’s guidance](https://support.apple.com/102445).

When connecting a repository, click **Allow** if macOS requests access to the folder or drive you selected. To revisit a denial, use **System Settings → Privacy & Security → Files & Folders → Kestrel**, then **Projects → Rescan**. You can use Personal without granting access to a repository.

The desktop app starts with a separate database under `~/Library/Application Support/Kestrel Desktop`. It leaves any existing Kestrel login service and data in place. The backend starts with the app and quits with it, so scheduled sync, review polling and MCP access require the app to be open and unlocked. Automatic T3 launches and GitHub sync start disabled. Optional repository, GitHub and T3 integrations require their respective tools.

</details>

### Build from source

On a Mac with Node.js 24.15 or newer and Xcode Command Line Tools, run `npm ci` and `npm run dmg:mac`. The build checks the pinned SHA-256 hashes for the Node 24.24.0 runtime and the Python tools used to lay out the installer. It strips debug symbols, signs the app and verifies the compressed image in `dist/`. The packaging tools run in a temporary directory and stay out of the app. The architecture follows the Node installation used to build it. The build does not install the app or start a login service.

<details>
<summary><b>Notarized release builds</b></summary>

<br />

For distribution, install your **Developer ID Application** identity in Keychain and configure a **notarytool** Keychain profile. Set `KESTREL_DEVELOPER_ID` to the full certificate name and `KESTREL_NOTARY_PROFILE` to the profile name. Run `npm run dmg:release` to sign the nested binaries, app and image, submit the DMG to Apple and staple the accepted ticket. The release command requires the credentials and outputs a separate `-notarized.dmg` only after validation. See [Apple’s notarization guide](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution).

</details>

### Login service for source checkouts

This separate installation uses an unencrypted SQLite database and starts at login. Running its installer restarts the service.

Use Node.js 24.15 or newer, npm, Git and the Xcode Command Line Tools. GitHub features use a signed-in GitHub CLI (`gh auth status`). For AI resolution, install the T3 CLI at `~/.t3/bin/t3` and choose a configured T3 provider and default model in **Settings → AI agents**. Use **Details → Model** on an issue to override the default before launch.

```sh
npm ci
npm run install:mac
open ~/Applications/Kestrel.app
```

The installer builds and ad-hoc signs the app, installs a per-user launch agent, and checks the service at `http://127.0.0.1:4317/api/health`. It needs no administrator access. `npm run uninstall:mac` removes the app, agent and runtime while retaining your data and backups.

## Update on a Mac

Quit Kestrel and stop development servers and MCP clients using its database. To install or update from a local source folder, run this in that folder in Terminal.

```sh
npm run update:mac
```

To install the Terminal shortcut, run `mkdir -p ~/.local/bin && cp -n scripts/kestrel ~/.local/bin/kestrel`. With `~/.local/bin` on your PATH, run this from any directory.

```sh
kestrel update
```

The shortcut runs the installed updater. If a local update package is staged, choose the installation to update. Otherwise the updater checks GitHub main for a compatible installer using your Git credentials.

Enter your update password in the Mac prompt. On first use, create and confirm one. The command opens Kestrel after the new service passes its health check. Reconnect MCP clients.

Kestrel keeps its SQLite database in `~/Library/Application Support/Kestrel`. Before replacing files, the installer snapshots existing data under `backups` and checks migrations on a temporary copy. The service applies pending migrations in place on startup. No export or import is needed. If startup fails before a schema change, the installer restores the previous files. If the schema already changed, it stops the service and prints the recovery paths. Follow the database recovery steps below before reverting to an older build.

The password confirms local updates only. SQLite and backups remain unencrypted. The installer saves a salted verifier in `.update-password` in the data folder. If you forget the password, move that file aside and create a new password on the next install. Anyone with write access to that folder can also reset it.

## Using Kestrel

<details open>
<summary><b>Home and new items</b></summary>

<br />

- **New item** or **N** opens the current section’s editor. Features opens a feature, Notes opens a note, and All issues opens an issue. Home remembers the last type you chose. Use the arrow to pick Issue, Idea, Feature, Task, Bug, Research, Note or Documentation. The local database remembers the choice across workspaces, the browser and the Mac app. **C** always opens a new issue.
- **All items** combines issues, plans and documents. Search their text or filter by type and project. The Workspace tabs open individual collections. Bugs and Features also include open issues with matching labels. **All issues** keeps the original list, board, filters and bulk actions.
- Choose **By project** in Home or a Workspace collection to see collapsible groups with counts and a separate **No project** group. Use **+** on a group to create there, or filter by a single project to prefill it in **New item**. Select **All projects** to clear the filter.
- **Roadmap** puts active work in Now, Next and Later. Drag a plan or change its horizon in the editor. Issues follow their status. In progress and In review appear in Now, Todo in Next and Backlog in Later.
- An idea needs only a title. Flesh it out with context and acceptance criteria, change its type to Feature, or preview and copy an **AI brief**. Kestrel assembles the brief with a local template. It never calls an AI provider to write it.
- **Turn into issue** creates one unassigned issue and links the original in **Archive**. Now becomes In progress, Next becomes Todo and Later becomes Backlog. No session starts on conversion. Moving or archiving a project includes its plans. Deleting a project keeps the plans and documents in the workspace with no project.

</details>

<details>
<summary><b>Find your work</b></summary>

<br />

- **My work** includes issues, ideas, features, tasks, bugs, research, notes and documentation assigned to you. Local plans and documents default to you. The eight choices in **New item** share the title and description while you switch types.
- **AI queue** shows open AI issues, planning items assigned to AI and drafts awaiting review. Assigning a plan or document makes it available to connected MCP clients without starting a T3 session. Use `search_plans` with `assignee: "AI"` and `needsReview: false` to find queued drafts.
- **AI review** shows AI issues awaiting human review, drafts created or edited by agents and saved documents generated from code. **Mark reviewed** on a plan or document acknowledges that version locally and returns AI assignments to you. Later AI edits reopen review. Issues with a worktree follow the separate publishing flow below.
- **Archive** includes archived issues, plans, documents and projects. Expand a project to see its contents. Restore the project to reopen them. Items archived separately stay in Archive. Originals linked to issues remain read-only.
- Each view supports search, type filters and **By project**. Choose **Issues** for the original issue tools.

</details>

<details>
<summary><b>Organize work and projects</b></summary>

<br />

- Use **+** in the workspace menu to add a workspace. New databases start with one Personal workspace and a Personal project. Optional sample issues are added to that project. Create a project or connect a local Git repository. Project prefixes are unique across workspaces.
- In **Settings → Git & sync**, select discovery folders, automatic connection, destination workspace and sync interval. The starting folder is `~/Desktop/Code` and the default destination is Personal. Use **Add folder** to choose folders on your Mac. In the project editor, **Choose repository** selects an individual Git root. Discovery skips hidden folders, symlinks and common dependency/build directories, stops at a Git root and groups worktrees. Each root is bounded to eight levels and 4,000 folders.
- Enable **Read GitHub issues** to import open and optionally closed issues from GitHub origins through the signed-in CLI. A source URL identifies each imported issue. Sync updates unedited imports and preserves local edits. When an imported issue is closed on GitHub, sync also moves an edited copy still in Backlog or Todo to Done, even when closed issues are not included. It does not publish local edits to GitHub issues. Discovery and GitHub import are opt-in on a fresh database.
- **Projects** supports custom logos, moving, archiving, restoring and selecting multiple projects for archive or deletion. Deletion requires typed confirmation and saves a database snapshot first. It removes local tracking data, leaves Git folders and GitHub untouched, and excludes the folder from automatic rediscovery. Reconnect the folder manually to include it again.
- In **All issues**, check individual rows or cards, or use a section checkbox to select all matching issues, including collapsed rows and items behind **Show more**. The bar at the top lets you select every filtered issue, archive, force stop or delete. Press **Esc** to clear the selection. Use **Archive → Issues** to restore multiple issues.
- **Force stop** lists the exact actions before you confirm. It pauses pending auto-merges, unassigns queued jobs and releases MCP claims. External MCP agents can continue running independently. For live T3 work, select every issue sharing the session. If prompted, follow the local T3 authorization link, then confirm again. Kestrel keeps access in memory until the service restarts or the grant expires. Stopping keeps the worktree and pull request.
- **Delete** saves a backup and removes the selected local issues, comments and links. Related issues and plans stay in Kestrel. Git files and GitHub are unchanged, so imported issues may return on a later sync.
- **⌘K** search ranks issues and plans together, with title matches first and the matching words highlighted. It matches whole words or the start of a word, and every word must match. `search_issues` and `search_plans` use the same order.
- Use **C** for a new issue, **⌘K** or **/** for search, **⌘Enter** to post a comment and **Esc** to close a panel. List, board and dropdowns follow Backlog → Todo → In progress → In review → Done, with Canceled last.
- Mention a local key such as `KES-42` in a commit subject or branch, or use a GitHub issue number such as `#42` within its project. You can also link recent commits manually.

</details>

<details>
<summary><b>Document a codebase</b></summary>

<br />

Open **Documentation → New item** to write Markdown and preview it. For an automatic draft, select a project with a connected repository and choose **Generate from code**. Review and edit the result before saving. Generating again asks before replacing existing text.

Kestrel inspects the latest local commit, lists languages and folders, and samples entry points, declarations, tests and documentation. It also lists package scripts and dependencies when available. It skips uncommitted edits, hidden paths, symbolic links and common build directories. It runs no project scripts and writes no repository files. The guide is a snapshot. Regenerate it when the code changes.

Plans and documents live in the same SQLite database as issues. Connected MCP clients can read saved content. GitHub sync, T3 sessions and PR publishing are separate integrations that can use external services.

</details>

<details>
<summary><b>Assign, review and merge</b></summary>

<br />

1. Assign an open ticket to **AI** and choose the human reviewer. Configure additional names in **Settings → AI agents**. By default, assigning from the app queues a T3 session and can consume provider credits. Blocked tickets wait. You can turn off automatic starts or use **Resolve with AI** on an individual ticket.
2. **Resolve with AI** lets you preview the issue details and up to eight recent comments (4,000 characters each) before starting T3 in a separate Git worktree. Open the issue to see the session status, branch and latest available assistant reply. Use **Open in T3** to answer a question. Posting a Kestrel comment does not send a message to a running session. Filter **Activity** by **AI** for recorded agent events or **Comments** for discussion.
3. A completed session on an active AI ticket moves it from **In progress** to **In review**. The reviewer receives an in-app alert on this Mac. Reviewer names are local labels. They do not create accounts, send email or grant GitHub approvals.
4. Inspect the worktree and tests, expand the file list, and review the editable PR title and description. The description includes issue context, the source link if available, the final T3 report, file summary and reviewer. Check that this text is suitable for the repository's audience.
5. On an issue with a linked worktree, **Mark reviewed** is the publishing action. It commits outstanding changes in the dedicated worktree, including non-ignored new files, pushes the reviewed branch, and creates or reconnects a GitHub PR targeting `origin/main`. The server resolves renamed repositories before writing. It checks the previewed tree and branch, pins the PR head, waits for checks and approvals and prefers a squash merge when available. It never force-pushes or bypasses branch rules.
6. The local service rechecks pending PRs every 30 seconds while your Mac is awake. Use **Pause auto-merge** while waiting to stop Kestrel's pending action. Failures and changed heads require another review. The PR link, activity and alerts stay with the ticket. Only a confirmed merge completes this workflow and moves the ticket to **Done**. The main checkout is left alone. Fetch or pull changes there on your own schedule.

Kestrel blocks the review and names the file and line when the added lines contain a likely secret, such as a provider token, private key or hard-coded credential. It never shows the value. Remove the secret to continue, and rotate it if it is real. The check covers the final reviewed files, not earlier commits on the branch, and cannot recognize every secret.

Publishing requires a GitHub origin with a matching push destination, a fetched `origin/main`, a Git author identity, and permission to push and merge. Reviews with no linked T3 worktree can be completed locally. Only connect trusted repositories. Git commands can run local repository hooks and filters.

</details>

<details>
<summary><b>Resolve merge conflicts</b></summary>

<br />

When GitHub reports a conflict with `main`, open the issue to see the conflicting files, PRs that introduced conflicts on `main`, and conflicting open PRs. Kestrel fetches missing Git objects and compares commits with `git merge-tree` without checking out branches. It checks up to 50 open and 50 merged PRs targeting `main` and flags incomplete scans. File overlap alone does not identify a conflict.

**Deconflict with AI** resumes the existing T3 session in the issue's clean worktree. The selected issue and the displayed linked open reviews in this project move to **In progress** together. Kestrel pauses their automatic merges. Merged PRs and PRs outside the project provide context only.

T3 works on the selected branch, merges `origin/main` locally, and checks compatibility with the other PRs. Open either issue to follow the same session. When T3 finishes, each issue returns to **In review** with its original reviewer and PR. Inspect the result and use **Mark reviewed** separately for each PR you want to publish or merge.

</details>

## Connect AI agents

### Kestrel Desktop

Open **MCP server** in the sidebar and turn on **Allow local MCP access**. MCP starts read-only. Enable writes in **Settings → AI agents** only for trusted clients. All connecting clients share the same permissions. They can read every workspace and may send results to their AI provider. The bridge connects over a local socket and never needs your database password.

| Client | How to connect |
| --- | --- |
| [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers) | Choose **Add to Claude** to merge the server into `~/Library/Application Support/Claude/claude_desktop_config.json`. Restart Claude and start a chat. |
| [ChatGPT desktop](https://developers.openai.com/plugins/build/plugins) | Choose **Register plugin**. Kestrel adds a local plugin under `~/.codex/plugins/kestrel` and registers it in `~/.agents/plugins/marketplace.json`. Restart ChatGPT, install Kestrel from the personal Plugins directory and use a local chat. This requires support for local plugins. |
| T3 Code | Choose **Copy T3 request**, paste it in a local T3 project, review the command and approve the change. Start a new thread. You can also copy the JSON to configure a stdio server manually. |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | Choose **Add to Gemini** to merge the server into `~/.gemini/settings.json`. Restart Gemini CLI and run `/mcp`. |

Each setup button changes only the selected client's files. Kestrel saves a private `.bak` beside an existing configuration before changing it. A conflicting Kestrel entry requires manual review. Keep the app at the installed path because clients use absolute paths. Ask the client to list Kestrel workspaces and look for its name in the connection panel. A saved configuration alone does not establish a connection. Turn access off to disconnect all clients. If a client started before unlock, restart its session after unlocking.

### Login service and source checkouts

Open **MCP server** in the sidebar and copy the generated stdio configuration. This uses the installed Node executable and runtime, including paths with spaces. Start a fresh client session after changing the configuration. For a source checkout, build first and use `node dist/mcp.mjs`. Standard output is reserved for MCP messages.

Clients can read all workspaces. Restrict writes and claims in **Settings → AI agents**. Claims are transactional and skip examples, blocked work and existing T3 jobs. MCP assignments do not start paid sessions. MCP has no PR approval, push or merge tool. Use the latest issue version for updates and re-read on conflict.

Use `search_plans`, `get_plan`, `create_plan` and `update_plan` for planning items and documentation. Documents use kind `Documentation` and store Markdown in `description`. Use `promote_plan` with a project and the latest plan version for an approved conversion to an issue. Documents stay separate from the issue queue.

### Kestrel skills for T3 Code

Add the generated `kestrel` server to T3 Code at the project level for one project or at the environment level for all local projects. To install the five skills for the local Codex provider, run these commands from this checkout. They skip existing files.

```sh
skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"
mkdir -p "$skills_dir"
cp -Rn skills/kestrel-* "$skills_dir/"
```

In a fresh T3 Code session, ask in plain language or name a skill with `$`. Substitute your project and ticket keys in these examples. Each skill starts with `list_workspaces` to resolve the correct project.

| Skill | Example request | Main MCP tools |
| --- | --- | --- |
| [`$kestrel-create-issue`](skills/kestrel-create-issue/SKILL.md) | File a High priority bug in APP for filters resetting on reload. | `create_issue` |
| [`$kestrel-triage`](skills/kestrel-triage/SKILL.md) | Set APP-7 to Urgent and add the Bug label. | `get_issue`, `update_issue`, `add_comment` |
| [`$kestrel-search`](skills/kestrel-search/SKILL.md) | Which APP tickets are blocked, and by what? | `search_issues`, `get_issue` |
| [`$kestrel-activity`](skills/kestrel-activity/SKILL.md) | Summarize today's APP changes and related commits. | `activity_since`, `git_activity` |
| [`$kestrel-work`](skills/kestrel-work/SKILL.md) | Claim the next eligible AI Todo in APP and report its key. | `claim_next`, `add_comment`, `update_issue` |

## Data, security and recovery

### Encrypted desktop database

The app keeps `kestrel.sqlite` in `~/Library/Application Support/Kestrel Desktop/`. It uses SQLite3 Multiple Ciphers in [SQLCipher 4 compatibility mode](https://utelle.github.io/SQLite3MultipleCiphers/docs/ciphers/cipher_sqlcipher/). The native window receives a fresh session token for each launch over a private pipe. The backend listens on a dynamically assigned loopback port. Use it on a trusted Mac account.

Use **Settings → Data → Back up now** and keep a separate copy of the encrypted snapshot from the `backups` folder. To restore, quit Kestrel, move the current database and any `-wal` and `-shm` files to a safe location together, then copy the chosen encrypted snapshot into the desktop folder as `kestrel.sqlite`. Open Kestrel and enter the password used for that snapshot. Keep the original files until you confirm your data. Removing the app leaves the database and backups in place.

### Login service and source databases

The service listens on IPv4 loopback only and validates the host, origin and a local JSON request header. It is designed for a trusted, single-user Mac. Local processes with access to your account can access the data. SQLite and snapshots are ordinary files. Keep them private.

| Location under your home directory | Contents |
| --- | --- |
| `Library/Application Support/Kestrel/kestrel.sqlite` | Workspaces, plans, documents, issues, activity, review state and settings |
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

`npm run verify` checks TypeScript and Biome, runs Node tests, builds the app and runs Playwright. Local browser tests use Chrome. For bundled Chromium run `npx playwright install chromium` then `CI=1 npm run verify`. Tests use temporary SQLite files, local Git worktrees and simulated GitHub and T3 responses. CI also checks Swift, the app plist and npm dependencies. To exercise onboarding against a mounted DMG after building the project, run `KESTREL_TEST_APP="/Volumes/Install Kestrel/Kestrel.app" npx playwright test tests/e2e/onboarding.spec.ts`. The tests use temporary home directories for both the database and the client configurations.

See [AGENTS.md](AGENTS.md) for the contributor workflow. The shared data contract is in [model.ts](src/shared/model.ts), migrations in [storage.ts](src/server/storage.ts), issue rules in [tracker.ts](src/server/tracker.ts), and the PR lifecycle in [reviews.ts](src/server/reviews.ts).

## License and contributing

Kestrel is licensed under the [Apache License 2.0](LICENSE). To report a bug or propose a change, read [CONTRIBUTING.md](CONTRIBUTING.md) first. It describes the local workflow, issue templates and what to remove from screenshots and logs.
