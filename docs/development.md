[Kestrel](../README.md)

# Development

```sh
npm ci
KESTREL_HOME="$(mktemp -d)" npm run dev
```

The Vite UI runs on 127.0.0.1 port 5173 with the API on port 4318. Without an explicit home, development uses the installed database when present or `.local/dev` otherwise. The installed service handles periodic sync. For a standalone production build use `npm run build` and `npm start`. Override `KESTREL_HOME` or `KESTREL_PORT` to isolate it from the installed service.

`npm run verify` checks TypeScript and Biome, runs Node tests, builds the app and runs Playwright. Local browser tests use Chrome. For bundled Chromium run `npx playwright install chromium` then `CI=1 npm run verify`. Tests use temporary SQLite files, local Git worktrees and simulated GitHub and T3 responses. CI also checks Swift, the app plist and npm dependencies.

Standard builds exclude the experimental Git activity view and interactive worktree map. To test them locally, run `npm run build`, then `npx vite build --mode git-preview` and `KESTREL_HOME="$(mktemp -d)" KESTREL_PORT=4318 npm start`. Run `npm run build` again to restore the standard UI.

See [AGENTS.md](../AGENTS.md) for the contributor workflow. The shared data contract is in [model.ts](../src/shared/model.ts), migrations in [storage.ts](../src/server/storage.ts), issue rules in [tracker.ts](../src/server/tracker.ts), and the PR lifecycle in [reviews.ts](../src/server/reviews.ts).
