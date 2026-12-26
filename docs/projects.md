[Kestrel](../README.md)

# Projects and issues

- Use **+** in the workspace menu to add a workspace. HLD and Personal are included. Create a project or connect a local Git repository. Project prefixes are unique across workspaces.
- In **Settings → Git & sync**, select discovery folders, automatic connection, destination workspace and sync interval. The starting folder is `~/Desktop/Code` and the default destination is HLD. Grant Desktop access in macOS if prompted. Discovery skips hidden folders, symlinks and common dependency/build directories, stops at a Git root and groups worktrees. Each root is bounded to eight levels and 4,000 folders.
- Enable **Read GitHub issues** to import open and optionally closed issues from GitHub origins through the signed-in CLI. A source URL identifies each imported issue. Sync updates unedited imports and preserves local edits. When an imported issue is closed on GitHub, sync also moves an edited copy still in Backlog or Todo to Done, even when closed issues are not included. It does not publish local edits to GitHub issues. Discovery and GitHub import are opt-in on a fresh database.
- **Projects** supports custom logos, moving, archiving, restoring and selecting multiple projects for archive or deletion. Deletion requires typed confirmation and saves a database snapshot first. It removes local tracking data, leaves Git folders and GitHub untouched, and excludes the folder from automatic rediscovery. Reconnect the folder manually to include it again.
- Use **C** for a new issue, **⌘K** or **/** for search, **⌘Enter** to post a comment and **Esc** to close a panel. List, board and dropdowns follow Backlog → Todo → In progress → In review → Done, with Canceled last.
- Mention a local key such as `KES-42` in a commit subject or branch, or use a GitHub issue number such as `#42` within its project. You can also link recent commits manually.

## Manage worktrees

Open **Git activity → Worktrees** and choose a repository. The largest checkouts appear first. Disk usage includes ignored files and, for the main checkout, shared Git data. Nested checkouts can count toward both folder sizes.

**Possibly abandoned** marks eligible checkouts whose folder, Git HEAD and available HEAD log have not changed in 30 days. Editors and other tools can still be using them. Check the path and close any active processes before choosing **Remove**.

Kestrel checks the checkout again when you confirm. It blocks removal of the main checkout, connected repositories, locked or detached worktrees, active Kestrel sessions, and checkouts with local changes, untracked files or ignored files. Removal permanently deletes the checkout through Git and keeps the branch and commits.

## Review changes

Open an issue and select **View diff** beside a linked branch or commit under **Git**. Commits compare against their first parent. Branches compare against their common ancestor with main or the default branch. In a T3 review, **View diff** includes the uncommitted changes in the review preview.

Choose a file and use the comment button beside a line to leave feedback. Comments appear in **Activity** and beside the line when you reopen the same comparison. They stay in Kestrel and do not publish to GitHub. The viewer accepts up to 4 MiB of Git output and displays patches of up to 5,000 lines per file.
