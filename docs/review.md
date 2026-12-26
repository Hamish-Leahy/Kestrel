[Kestrel](../README.md)

# From AI assignment to merge

Install the T3 CLI at `~/.t3/bin/t3` and configure the Codex provider with access to GPT-5.6 Luna. For GitHub publishing, sign in with the GitHub CLI and check `gh auth status`.

1. Assign an open ticket to **AI** and choose the human reviewer. Configure additional names in **Settings → AI agents**. By default, assigning from the app queues a GPT-5.6 Luna session and can consume provider credits. Blocked tickets wait. You can turn off automatic starts or use **Resolve with AI** on an individual ticket.
2. Kestrel sends the issue details and up to eight recent comments to T3. T3 uses a separate Git worktree and a unique issue branch. Open the linked session to inspect the work. Kestrel checks session state at startup, on focus, when you open the ticket and periodically. Stopped sessions, requests for input, failures and reported usage limits stay visible.
3. A completed session on an active AI ticket moves it from **In progress** to **In review**. The reviewer receives an in-app alert on this Mac. Reviewer names are local labels. They do not create accounts, send email or grant GitHub approvals.
4. Inspect the worktree and tests, expand the file list, and review the editable PR title and description. The description includes issue context, the source link if available, the final T3 report, file summary and reviewer. Check that this text is suitable for the repository's audience.
5. **Mark reviewed** is the publishing action. It commits outstanding changes in the dedicated worktree, including non-ignored new files, pushes the reviewed branch, and creates or reconnects a GitHub PR targeting `origin/main`. The server resolves renamed repositories before writing. It checks the previewed tree and branch, pins the PR head, waits for checks and approvals and prefers a squash merge when available. It never force-pushes or bypasses branch rules.
6. The local service rechecks pending PRs every 30 seconds while your Mac is awake. Use **Pause auto-merge** while waiting to stop Kestrel's pending action. Failures and changed heads require another review. The PR link, activity and alerts stay with the ticket. Only a confirmed merge completes this workflow and moves the ticket to **Done**. The main checkout is left alone. Fetch or pull changes there on your own schedule.

Kestrel blocks the review and names the file and line when the added lines contain a likely secret, such as a provider token, private key or hard-coded credential. It never shows the value. Remove the secret to continue, and rotate it if it is real. The check covers the final reviewed files, not earlier commits on the branch, and cannot recognize every secret.

Publishing requires a GitHub origin with a matching push destination, a fetched `origin/main`, a Git author identity, and permission to push and merge. Reviews with no linked T3 worktree can be completed locally. Only connect trusted repositories. Git commands can run local repository hooks and filters.
