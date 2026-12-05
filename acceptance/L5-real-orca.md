orca-board L5 — real Orca + real agent + the hard cap on the real path

Date: 2026-12-05
Environment: Orca CLI 1.4.288, Node v26.13.1, OpenCode v2.4.4, local Orca server.

This complements [L3](L3-real-orca.md) (real Orca dispatch) and
[L4](L4-agent-e2e.md) (real agent + MCP callback). It re-runs the same real
chain on the current build and adds the two features that landed after L4:

- the hard cap on active runs (`maxActiveRuns`, `429 concurrency_limited`),
- the mandatory GitHub webhook secret (`ORCA_BOARD_REQUIRE_WEBHOOK_SECRET`).

Raw command output: [`L5-real-orca.txt`](L5-real-orca.txt).

## Setup

- Throwaway git repo: `/tmp/orca-board-l5/repo` (one seed commit, no remote).
- The repo carries an `opencode.json` that registers the board MCP server for
  the launched agent, exactly like L4:

  ```json
  {
    "mcp": {
      "servers": {
        "orca-board": {
          "type": "local",
          "command": ["node", "/home/square0083/projects/dev/my-workspace/dist/mcp.js"],
          "environment": { "ORCA_BOARD_HOME": "/tmp/orca-board-l5/home" }
        }
      }
    }
  }
  ```

- Board home `/tmp/orca-board-l5/home`, project `L5` mapped to Orca repo
  `38853054-…`, `defaultAgent=opencode`, `concurrency=1`, **`maxActiveRuns=1`**,
  and a project prompt template that asks the agent to write `evidence.txt` and
  call `board_comment` + `board_move_task(review)` without committing or pushing.
- Real server on port 4394 (`node dist/cli.js serve --port 4394`, no fake
  adapter), so every dispatch went through the real `orca` CLI.

No user repository, agent configuration or Orca workspace was touched.

## Result — real dispatch and real agent callback

Moving `L5-1` to `doing` answered in **136 ms**; the dispatcher then created a
real worktree and launched a real OpenCode agent through Orca. The agent wrote
the file and called back over MCP, which completed the run **15.5 s** after it
started.

```json
{
  "id": "01M92X2DR2S03H5866N325DMNZ",
  "state": "completed",
  "agent": "opencode",
  "resultSource": "agent",
  "startedAt": 1796467670484,
  "finishedAt": 1796467686009,
  "worktreePath": "/home/square0083/orca/workspaces/repo/L5-1-l5-real-agent-mcp-callback-smoke",
  "branch": "L5-1-l5-real-agent-mcp-callback-smoke",
  "workspaceId": "38853054-1670-4b27-821e-678eb333b7a7::/home/square0083/orca/workspaces/repo/L5-1-l5-real-agent-mcp-callback-smoke",
  "agentHandle": "term_25cffac0-e82f-47e8-9993-0e9cf1a9776c",
  "operationId": "1796467669104-256dec9cdfbf4bf38937432ef9bfd95b",
  "lastPollError": null
}
```

The card ended in `review` with `attention=false` and `unverified=false` (the
agent called back, so the poller never had to guess), one comment by
`authorKind=agent`, and the activity trail attributed correctly:

| Move               | Actor   |
| ------------------ | ------- |
| `todo` → `doing`   | `human` |
| `doing` → `review` | `agent` |

The agent's own summary confirmed all four instructions, including that it left
the file untracked and made no commit:

> Task L5-1 complete. All four requirements verified … The file is left
> untracked in the worktree as instructed — no commit was made.

`evidence.txt` in the worktree contained the expected single line
`orca-board L5 real smoke ok`.

## The hard cap on the real path

While the first run was still active, a second dispatch was refused:

```text
$ node dist/cli.js task dispatch L5-2
error: concurrency_limited: project L5 already runs 1 active tasks (limit 1); finish one before starting another
{
  "project": "L5",
  "limit": 1,
  "activeRuns": 1
}
```

`L5-2` stayed in `todo` — the refusal happens before any state changes, so no
card is left in `doing` without a run. After the first run completed, the slot
was free again and the very same command dispatched `L5-2` successfully (a
second real worktree and agent, later removed as well). That is the whole
contract of the cap on the production path: refuse while full, allow again
once a run finishes.

## The mandatory webhook secret on the real server

With `requireWebhookSecret` on and no secret configured, the running server
refuses every delivery and reports the missing secret:

```json
{
  "name": "webhook-secret",
  "ok": false,
  "detail": "required but not configured: GitHub webhooks are refused",
  "required": true
}
```

`doctor` returned `ok: false` for the whole board while the secret was missing.

## Cleanup

- Both worktrees removed with `orca worktree rm --force --delete-branch`
  (`result.removed: true` for each).
- The sandbox repo hidden from the Orca sidebar (`orca repo hide`), like L3 and
  L4 did.
- `/tmp/orca-board-l5` (repo, board home, logs) removed; the server stopped and
  port 4394 released.
- Two empty worktree folders left over from the earlier orphan-adoption run
  (`E2E-3-orphan-adoption-real-check*`) were removed as well.
- `orca worktree list` shows no `L5-` entry; the only remaining worktrees are
  the user's own repositories and the L3/L4 sandboxes.

## Not covered

- A remote/paired Orca server (`--environment`).
- A real `codex` launch — the same adapter path ran with OpenCode, and the
  agent choice is agent-agnostic.
- PR backlink: the sandbox repo has no remote, so no PR could be created.
- A signed GitHub delivery against a live repository (the HMAC path is covered
  by `m4.hmac` and `m4.webhook-strict`).
