[Kestrel](../README.md)

# Connect an MCP client

Open **MCP server** in the sidebar and copy the generated stdio configuration. This uses the installed Node executable and runtime, including paths with spaces. Start a fresh client session after changing the configuration. For a source checkout, build first and use `node dist/mcp.mjs`. Standard output is reserved for MCP messages.

| Goal | Tools |
| --- | --- |
| Locate work | `list_workspaces`, `search_issues`, `get_issue` |
| Maintain tickets | `create_issue`, `create_issues`, `update_issue`, `add_comment` |
| Claim a task | `claim_next` |
| Track changes | `activity_since`, `git_activity` |

Clients can read all workspaces. Restrict writes and claims in **Settings → AI agents**. Claims are transactional and skip examples, blocked work and existing T3 jobs. MCP assignments do not start paid sessions. MCP has no PR approval, push or merge tool. Use the latest issue version for updates and re-read on conflict.
