# M2 — real MCP client verification

Date: 2026-12-05
Board: `node src/cli/index.ts serve --foreground --fake` on `127.0.0.1:4415`
(temp `ORCA_BOARD_HOME`, bearer token from `config.json`).
MCP command: `node /home/square0083/projects/dev/my-workspace/src/mcp/index.ts`
with `ORCA_BOARD_URL`, `ORCA_BOARD_TOKEN`, `ORCA_BOARD_HOME` in the server env.
Project `AGT2` was created with `autoDispatch=false` so the `todo -> doing -> review`
flow does not attempt a dispatch.

## Claude Code 2.1.336

Command (abridged):

```bash
claude -p "Use the orca-board MCP tools. Call board_create_task ... then
  board_move_task ... doing ... then ... review." \
  --mcp-config /tmp/orca-mcp.json --strict-mcp-config \
  --allowedTools "mcp__orca-board__board_create_task" "mcp__orca-board__board_move_task" \
  --output-format text
```

Result (exit 0):

```text
三步都已完成：
- 任务 key：AGT2-2
- 最终状态：review
流转过程：todo → doing → review（标题 "Created by Claude 2"，项目 AGT2）
```

A first attempt that asked for `todo -> review` directly was rejected by the
server state machine (`invalid_transition`; allowed next states were
`backlog / doing / done`), which is the intended guard.

## Codex CLI 0.174.0

MCP was injected without touching the global config:

```bash
codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox \
  -c 'mcp_servers.orca_board.command="node"' \
  -c 'mcp_servers.orca_board.args=["/home/square0083/projects/dev/my-workspace/src/mcp/index.ts"]' \
  -c 'mcp_servers.orca_board.env.ORCA_BOARD_URL="http://127.0.0.1:4415"' \
  -c 'mcp_servers.orca_board.env.ORCA_BOARD_TOKEN="<token>"' \
  -c 'mcp_servers.orca_board.env.ORCA_BOARD_HOME="<temp home>"' \
  "Use the orca-board MCP tools. ..."
```

Result (exit 0, tool log shows all three MCP calls completed):

```text
mcp: orca_board/board_create_task started
mcp: orca_board/board_create_task (completed)
mcp: orca_board/board_move_task started
mcp: orca_board/board_move_task (completed)
mcp: orca_board/board_move_task started
mcp: orca_board/board_move_task (completed)

Done.
- Task key: AGT2-3
- Final status: review
```

## Board state after both clients

`GET /api/tasks?project=AGT2` returned:

```text
AGT2-1  todo    Created by Claude        (first attempt; move rejected)
AGT2-2  review  Created by Claude 2
AGT2-3  review  Created by Codex
```

This satisfies the M2 exit criterion that MCP tools work in both Claude Code
and Codex, using the same stdio server and token auth as the acceptance harness.
