<p align="center">
  <img src="public/kestrel.svg" width="96" height="96" alt="Kestrel logo">
</p>

<h1 align="center">Kestrel</h1>

<p align="center">A local issue tracker for macOS with optional GitHub sync and T3 Code integration.</p>

Keep a backlog, plan work on a board, and link commits to tickets. The Mac app, browser, and MCP clients share one SQLite database on your Mac. You can start tracking work without a GitHub account or an AI provider.

## Install on macOS

Use Node.js 24.15 or newer, npm, Git and the Xcode Command Line Tools. GitHub features use a signed-in GitHub CLI (`gh auth status`). For AI resolution, install the T3 CLI at `~/.t3/bin/t3` and configure the Codex provider with access to GPT-5.6 Luna.

```sh
git clone https://github.com/Hamish-Leahy/Kestrel.git
cd Kestrel
npm ci
npm run install:mac
open ~/Applications/Kestrel.app
```

The installer builds and ad-hoc signs the app, installs a per-user launch agent, and checks the service at `http://127.0.0.1:4317/api/health`. It needs no administrator access. Rerun the installer after changing source. Reload the app with ⌘R to pick up a new build. `npm run uninstall:mac` removes the app, agent and runtime while retaining your data and backups.

## Try it out

1. Open the app or visit [Kestrel in your browser](http://127.0.0.1:4317/). Choose **Personal** and create a project.
2. Press **C** to create an issue. Move it to **Todo** on the board and use **⌘K** to find it again.
3. To track code changes, connect a local Git repository and include the issue key in a branch name or commit subject, for example `KES-42 Fix empty search results`.

GitHub issue import is opt-in and leaves edits local. **Mark reviewed** on a linked T3 worktree can push code, open a pull request, and merge it once checks and approvals pass. Read the [review guide](docs/review.md) before using it.

## Guides

- [Projects and issues](docs/projects.md) covers repository discovery, GitHub imports, and shortcuts.
- [AI assignment and review](docs/review.md) explains worktrees, provider usage, and merge controls.
- [MCP setup](docs/mcp.md) lists available tools and permissions.
- [Data and recovery](docs/data.md) explains where your data lives and how to restore a snapshot.
- [Development](docs/development.md) covers isolated setup, tests, and the source layout.
