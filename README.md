<p align="center">
  <img src="public/kestrel.svg" width="72" alt="Kestrel logo">
</p>

<h1 align="center">Kestrel</h1>

<p align="center">A local issue tracker for macOS. Plan work across repositories and follow each issue through review.</p>

<p align="center">
  <a href="#install-on-macos">Install</a> ·
  <a href="#your-first-issue">Your first issue</a> ·
  <a href="#guides">Guides</a>
</p>

![Kestrel board showing Backlog, Todo, and In progress across three projects](docs/images/board.png)

Kestrel keeps your projects, issues, and comments in one SQLite database on your Mac. Switch between the desktop app and your browser, or connect an MCP client. GitHub and T3 Code are optional.

## Install on macOS

You'll need **Node.js 24.15 or later**, npm, Git, and the Xcode Command Line Tools.

```sh
git clone https://github.com/Hamish-Leahy/Kestrel.git
cd Kestrel
npm ci
npm run install:mac
open ~/Applications/Kestrel.app
```

The installer adds a login service for your account. You can also [open Kestrel in your browser](http://127.0.0.1:4317/) while the service is running.

<details>
<summary>Update or uninstall</summary>

After pulling changes, run `npm ci` and `npm run install:mac` again. The installer restarts the service. Press ⌘R in the app to reload.

Run `npm run uninstall:mac` to remove the app, service, and runtime. Your [database and backups](docs/data.md) stay on your Mac.

</details>

## Your first issue

1. Choose **Personal** and create a project or connect a local Git repository.
2. Press **C** to create an issue. Switch to **Board** and move it to **Todo**.
3. Include the issue key in a branch name or commit subject, such as `KES-42 Fix empty search results`. Press **⌘K** to find the issue again.

![An open Kestrel issue showing priority, assignee, human reviewer, Git branch, and activity](docs/images/issue.png)

## Guides

| Guide | What you'll learn |
| --- | --- |
| [Projects and issues](docs/projects.md) | Discover repositories, import GitHub issues, and link commits. |
| [T3 Code and review](docs/review.md) | Assign work to AI, inspect a worktree, and control merging. |
| [MCP setup](docs/mcp.md) | Connect a client and choose what it can change. |
| [Backups and recovery](docs/data.md) | Find your local data and restore a snapshot. |
| [Development](docs/development.md) | Run an isolated copy and test changes. |

> [!IMPORTANT]
> GitHub issue import keeps edits local. In a linked T3 worktree, **Mark reviewed** can push code, open a pull request, and merge it once checks and approvals pass.

## Contributing

[Report an issue](https://github.com/Hamish-Leahy/Kestrel/issues/new/choose) or read the [contributing guide](CONTRIBUTING.md) to set up a development copy, run tests, and open a pull request.

## License

Kestrel is licensed under the [Apache License 2.0](LICENSE).
