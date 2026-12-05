# L4 — real agent + MCP callback end to end

Date: 2026-12-05
Environment: Orca CLI 1.4.288, Node v26.13.1, OpenCode v2.4.4, local Orca server.

This closes the gap left open in [L3](L3-real-orca.md#not-covered): a real agent,
launched by the board into a real Orca worktree, reads the rendered prompt,
edits the checkout, and completes the run through the board MCP tools.

## Setup

- Throwaway git repo: `/tmp/orca-board-e2e/repo` (one seed commit, no remote).
- Board home: `/tmp/orca-board-e2e/home`, project `E2E`, `defaultAgent=opencode`,
  `concurrency=1`, repo mapped to Orca repo `5ad50e88-…`.
- Project-scoped prompt template told the agent to create `evidence.txt`, then
  call `board_comment` and `board_move_task(review)`, and explicitly **not** to
  commit, push, open a PR, or touch the network.
- The repo contains a project-level `opencode.json` that registers the board
  MCP server for the launched agent:

  ```json
  {
    "mcp": {
      "servers": {
        "orca-board": {
          "type": "local",
          "command": ["node", "/…/dist/mcp.js"],
          "environment": { "ORCA_BOARD_HOME": "/tmp/orca-board-e2e/home" }
        }
      }
    }
  }
  ```

No global agent or Orca configuration was modified.

## Result

Moving `E2E-2` to `doing` dispatched in **1.4 s**. The real OpenCode agent then
created the file and called the MCP tools; the run completed **7.6 s** after it
started.

```json
{
  "task": "E2E-2",
  "runId": "01M92DDZZY1PJ0ZRXMK89TFNFF",
  "workspaceId": "5ad50e88-…::/home/square0083/orca/workspaces/repo/E2E-2-real-agent-mcp-callback-smoke-actor-fix",
  "agent": "opencode",
  "agentState": "done",
  "runState": "completed",
  "resultSource": "agent",
  "lastPollError": null,
  "taskStatus": "review",
  "unverified": false,
  "commentAuthor": "agent",
  "comment": "真实 OpenCode agent 已写入 evidence.txt，并通过 MCP 回调完成任务。",
  "evidence": "orca-board real-agent e2e ok"
}
```

Activity attribution after the fix:

| Move               | Actor   |
| ------------------ | ------- |
| `todo` → `doing`   | `human` |
| `doing` → `review` | `agent` |

## Bug found and fixed

The first real run exposed that `POST /api/tasks/:ref/move` and
`PATCH /api/tasks/:ref` always recorded the activity actor as `human`, even
when the MCP server made the call. A completed agent run also stored the
success note `agent moved task to review` in `lastPollError`.

Fixed by adding `actor` (`human` | `agent` | `system`, default `human`) to the
task move/patch schemas; the MCP tools send `actor: "agent"`. Agent-driven
completion no longer writes a success note into the error column. The second
run above verifies both changes in the real path.

## Cleanup

- Both worktrees removed with `orca worktree rm --force --delete-branch`
  (`result.removed: true`); `orca worktree list` shows no `E2E-` entries.
- The sandbox repo was hidden from Orca (`orca repo hide`).
- The temporary board server was stopped; port 4317 is free again.
- No user repository, agent configuration, or Orca workspace was used.

## Not covered

- A remote/paired Orca server (`--environment`).
- A real `codex` launch (the same path was exercised with OpenCode; the adapter
  and agent launch are agent-agnostic).
- PR backlink: the sandbox has no remote, so no PR was created.
