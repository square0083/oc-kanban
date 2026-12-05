# Orca Board MCP server

The MCP server (`src/mcp/index.ts`, bundled as `dist/mcp.js`) exposes the board over stdio to an MCP-capable agent. It is a thin HTTP client for the board REST API; the board server must be running.

## Configuration

The MCP server resolves its connection at startup:

1. `ORCA_BOARD_URL` (default: the URL derived from the board config, otherwise `http://127.0.0.1:4317`)
2. `ORCA_BOARD_TOKEN`, or the token in `$ORCA_BOARD_HOME/config.json` (default `~/.orca-board/config.json`)

If no token can be found the process exits with an error. A typical MCP client entry:

```json
{
  "mcpServers": {
    "orca-board": {
      "command": "node",
      "args": ["/absolute/path/to/orca-board/dist/mcp.js"],
      "env": {
        "ORCA_BOARD_HOME": "/home/you/.orca-board"
      }
    }
  }
}
```

Explicit connection (useful for tests or a non-default host/port):

```json
{
  "mcpServers": {
    "orca-board": {
      "command": "node",
      "args": ["/absolute/path/to/orca-board/dist/mcp.js"],
      "env": {
        "ORCA_BOARD_URL": "http://127.0.0.1:4317",
        "ORCA_BOARD_TOKEN": "<token from config.json>"
      }
    }
  }
}
```

Build the bundle first with `pnpm build`. During development the unbundled entrypoint is `node src/mcp/index.ts`.

## Tools

### `board_list_projects`

No arguments. Returns every project with key, name, repo path, state, mapping health, active runs and open task count.

### `board_create_task`

| Argument      | Type                                                 | Required | Notes                                                          |
| ------------- | ---------------------------------------------------- | -------- | -------------------------------------------------------------- |
| `title`       | string                                               | yes      | Short imperative title                                         |
| `description` | string                                               | no       | Full task body / acceptance criteria                           |
| `project`     | string                                               | no       | Project key, id or name                                        |
| `projectId`   | string                                               | no       | Project id                                                     |
| `cwd`         | string                                               | no       | Defaults to the MCP server's/agent's current working directory |
| `status`      | `backlog` \| `todo` \| `doing` \| `review` \| `done` | no       | Default `backlog`                                              |
| `priority`    | 0-3                                                  | no       | `0` urgent, `3` low                                            |
| `labels`      | string[]                                             | no       | E.g. `["bug", "frontend"]`                                     |
| `sourceKind`  | `ui` \| `agent` \| `github` \| `api`                 | no       | MCP defaults to `agent`                                        |

Returns the task including its human key (`PAY-42`). If the project cannot be inferred, the tool returns an error telling the caller to pass `project` or `projectId`.

### `board_list_tasks`

Arguments: `project?`, `status?`, `label?`, `q?`, `limit?`. Returns matching tasks.

### `board_get_task`

`id` (required): task key (`PAY-42`) or raw task id. Returns comments, activity timeline and run history.

### `board_update_task`

`id` required, plus any of: `title`, `description`, `priority`, `labels`, `attention`, `unverified`.

Use `attention: true` when a human needs to intervene. Use `unverified: false` only after a human has actually verified a polling-detected completion.

### `board_move_task`

`id` required; `status` required (`backlog` | `todo` | `doing` | `review` | `done`); optional fractional `position`.

Moving to `doing` triggers dispatch when the project has `autoDispatch`. Illegal moves return a tool error with the board's `invalid_transition` details.

A project at its hard cap on active runs refuses the move with `concurrency_limited` (HTTP 429); the card keeps its old status. See [API.md](API.md#error-codes).

### `board_comment`

`id` required; `body` required (markdown); optional `authorRef` (agent name or session id). The comment is stored with `authorKind: "agent"`.

### `board_claim_task`

`id` required; optional `agent`. Sets the task assignee so humans and other agents can see ownership. The default is `$ORCA_AGENT`, then `$ORCA_AGENT_NAME`, then `"agent"`.

### `board_dispatch_task`

`id` required; optional `agent` override. Queues a run and returns it. The project must be mapped to an Orca repo; unmapped projects return `project_unmapped`.

When the project already holds as many active runs as its hard cap allows, the call returns `concurrency_limited` (HTTP 429) with `data: { project, limit, activeRuns }` and nothing is queued. An agent should treat this as "try again later" instead of retrying in a loop.

## Project inference via cwd

`board_create_task` sends `cwd` to the server (defaulting to the MCP process's working directory). The server chooses the registered project whose `repoPath` is the longest prefix of that directory:

```text
/work/mono                 -> project MONO
/work/mono/packages/app    -> project APP (more specific)
/work/mono/packages/app/src/file.ts -> project APP
```

This means an agent launched in an Orca worktree normally does not need to pass a project. If no registered repo contains the cwd, the call fails with `invalid_params` and a hint to register the project with `orca-board project add`.

## Agent completion contract

The board treats the agent callback and polling as two independent completion signals. Agents should use the callback:

1. **Claim** the task when starting (recommended):
   ```
   board_claim_task({ id: "PAY-42", agent: "codex" })
   ```
2. **Do the work** in the worktree.
3. **Comment** with a summary, tests run, and PR/commit links:
   ```
   board_comment({ id: "PAY-42", body: "Implemented ...\nTests: ...\nPR: ..." })
   ```
4. **Move to review**:
   ```
   board_move_task({ id: "PAY-42", status: "review" })
   ```

Moving to `review` (or `done`) completes the active run with `resultSource: "agent"`.

If blocked:

```
board_update_task({ id: "PAY-42", attention: true })
board_comment({ id: "PAY-42", body: "Blocked on ...; need ..." })
```

Do not move a task to `done` unless a human explicitly asks; `done` is the human verification step. If the poller detected completion (`unverified: true`), a human clears it with `board_update_task({ id, unverified: false })` after checking the work.

If the agent finishes without the callback, the poller observes the Orca agent state:

- `done`/`completed` with changes -> run completed (`resultSource: "poll"`), task moved to `review`, `unverified: true`
- `done`/`completed` without changes -> run completed, task stays in `doing`, `attention: true`, system comment added
- `blocked`/`waiting` -> run `blocked`, `attention: true`, still polled
- agent disappears for more than 120 seconds -> run `lost`, `attention: true`

## Tool result format

Successful tools return text content plus `structuredContent` when the payload is an object. Errors set `isError: true` and include the board error code:

```text
orca-board error (invalid_transition): cannot move task from backlog to review
{ "from": "backlog", "to": "review", "allowed": ["todo", "doing", "done"] }
```
