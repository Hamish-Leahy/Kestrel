# Contributing to Kestrel

[Search existing issues](https://github.com/Hamish-Leahy/Kestrel/issues) or [open a bug report, feature request, or documentation issue](https://github.com/Hamish-Leahy/Kestrel/issues/new/choose). For a bug, include the smallest set of steps that reproduces it. Remove personal paths, private issue text, and tokens from screenshots and logs.

## Run a local copy

Fork Kestrel, clone your fork, and open the repository directory. Use Node.js 24.15 or newer, npm, and Git. On macOS, install the Xcode Command Line Tools for Swift checks.

```sh
git switch -c fix/issue-filter
npm ci
KESTREL_HOME="$(mktemp -d)" npm run dev
```

Open [the development app](http://127.0.0.1:5173/). The temporary home keeps test changes separate from your installed database. Each run of the command starts with a fresh directory. The Mac installer restarts the login service, so you can skip it for development.

## Make and test a change

- For documentation, check links and try any commands you changed in an isolated environment.
- For a bug fix, add a regression test. Keep shared validation in [model.ts](src/shared/model.ts) and route HTTP and MCP operations through [Tracker](src/server/tracker.ts).
- For database changes, add a versioned transaction in [storage.ts](src/server/storage.ts) and test an upgrade with existing data.
- For GitHub or T3 work, use temporary repositories and fake services as in [the review tests](tests/reviews.test.ts). **Mark reviewed** can publish and merge real code.

Run the checks from the repository root. The browser tests use Chrome by default.

```sh
npm run format
npm run verify
```

If Chrome is unavailable, run `npx playwright install chromium` and then `CI=1 npm run verify`. On macOS, also run the desktop checks.

```sh
swiftc -swift-version 6 -warnings-as-errors -typecheck macos/main.swift
swiftc -typecheck macos/icon.swift
plutil -lint macos/Info.plist
```

## Open a pull request

Push your branch to your fork and open a pull request against Kestrel’s `main` branch. Link the issue if there is one, describe the visible change, and list the checks you ran and any failures. For interface changes, include screenshots with sample data. Call out migrations, rollback steps, new permissions, and any data that leaves the Mac.

Keep local databases, backups, logs, and credentials out of commits. See the [development guide](docs/development.md) for the source layout and the [Apache License 2.0](LICENSE) for licensing terms.
