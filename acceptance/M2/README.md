# M2 - MCP callback surface

## Scope

- `S1` - task creation path used by agents.
- `S4` - agent comment + move to `review` completes the active run with `resultSource=agent`.
- `m2.mcp-tools` - the MCP server starts over stdio and lists the required board tools.
- `m2.mcp-call` - `board_create_task` actually creates a card (`MCP-1`) through the MCP protocol.

The required tools checked are `board_list_projects`, `board_create_task`, `board_list_tasks`, `board_get_task`, `board_update_task`, `board_move_task`, `board_comment`. The server currently exposes 9 tools (also `board_claim_task` and `board_dispatch_task`).

## How to run

```bash
node scripts/verify.ts m2
```

Raw output: [`verify.txt`](verify.txt).
Real MCP clients: [`mcp-clients.md`](mcp-clients.md) (Claude Code 2.1.336 and Codex CLI 0.174.0 each created and moved `AGT2-*` tasks through this server).

## Result

PASS - 4/4 checks, ~1.1 s (Node v26.13.1).

| Check        | Result | Detail                              |
| ------------ | ------ | ----------------------------------- |
| S1           | PASS   | AGT-1 visible in 13 ms              |
| S4           | PASS   | run `01M921NE` completed by agent   |
| m2.mcp-tools | PASS   | 9 tools, all required tools present |
| m2.mcp-call  | PASS   | `board_create_task` created MCP-1   |

## Known issues

No M2-specific failures. The real-client check required `autoDispatch=false` for the test project so the `todo -> doing -> review` flow did not try to create a worktree. See [`../../README.md`](../../README.md#known-issues-and-risks).
