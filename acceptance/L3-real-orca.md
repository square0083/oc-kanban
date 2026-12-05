# L3 — real Orca smoke test

Date: 2026-12-05
Environment: Orca CLI 1.4.288, Node v26.13.1, Linux, local Orca server.

This is the real-integration evidence that complements the fake-adapter acceptance
scenarios (`S1`–`S14`). It used a throwaway git repository and cleaned up every
worktree/agent it created. Fixtures captured from this run live in
[`../fixtures/orca-json/`](../fixtures/orca-json/).

## 1. CLI JSON capture (M0 spike)

Created `/tmp/orca-board-sandbox`, added it to Orca, and captured the real shapes:

```bash
orca repo add --path /tmp/orca-board-sandbox --json
# repo.id = 4641fb96-a9d4-4697-b494-ec4c09e1389c

orca worktree create --repo id:4641fb96-... --name smoke-capture --no-parent --base-branch main --json
orca worktree create --repo id:4641fb96-... --name smoke-agent --no-parent --base-branch main \
  --agent codex --prompt "This is a smoke test. Do not modify files. Reply with OK and stop." --json
```

Key fields confirmed and used by `src/server/adapters/orca.ts`:

| Purpose               | Real JSON path                                                                    |
| --------------------- | --------------------------------------------------------------------------------- |
| workspace id          | `result.worktree.id` (`<repoId>::<path>`)                                         |
| worktree path         | `result.worktree.path`                                                            |
| branch                | `result.worktree.branch` (`refs/heads/<name>`, normalized by the adapter)         |
| agent terminal handle | `result.launch.outcome.handle`                                                    |
| operation id          | `result.launch.operationId`                                                       |
| agent list            | `result.agents[].orcaSessionId`, `.state`, `.worktreeId`, `.lastAssistantMessage` |

`orca agent list --json` reported the launched agent as `state: "done"` with
`lastAssistantMessage: "OK"`, and `orca worktree show`/`rm` accepted the
`path:` and `id:` selectors used by the adapter.

Fixtures:

- `fixtures/orca-json/repo-add.json`
- `fixtures/orca-json/worktree-create.json`
- `fixtures/orca-json/worktree-create-agent.json`
- `fixtures/orca-json/agent-list-smoke.json`
- `fixtures/orca-json/repo-list.json`, `worktree-list.json`, `project-list.json`

## 2. Board → real Orca dispatch

Started the real server (no fake adapter) with a temporary home, created project
`SMK` mapped to the sandbox repo and a one-line prompt template, then moved a
task to `doing`. The dispatcher created a real worktree and launched `codex`:

```json
{
  "state": "running",
  "agent": "codex",
  "workspaceId": "4641fb96-...::/home/square0083/orca/workspaces/orca-board-sandbox/SMK-1-l3-real-dispatch-smoke",
  "worktreePath": "/home/square0083/orca/workspaces/orca-board-sandbox/SMK-1-l3-real-dispatch-smoke",
  "branch": "SMK-1-l3-real-dispatch-smoke",
  "agentHandle": "term_3dd98af3-7779-4c70-b5ca-9ccd4e9b4815",
  "operationId": "1796439441298-59dbdca6937841648154cd6dc1f16014"
}
```

Observed from task creation to `running`: **~1.7 s** (well under the 30 s target).
The run was then cancelled through the API and the worktree removed with
`orca worktree rm --force --delete-branch`; `orca worktree list` confirmed only
the main sandbox worktree remained.

## 3. `board open` in Orca's browser tab

Using the built package (`dist/cli.js`) and a temp home:

```text
$ node dist/cli.js open
opened http://127.0.0.1:4402/?token=... in Orca
```

`orca tab list --json` showed the created browser tab with the board URL and
`loadError: null`; the tab was closed afterward with `orca tab close --page ...`.
The same run verified that the bundled server serves `dist/web` (HTML + hashed
JS asset returned `200`).

## 4. Cleanup

- Both smoke worktrees removed (`result.removed: true`).
- Sandbox repo hidden from the Orca sidebar (`orca repo hide`), so it no longer
  appears in the UI; the temporary directory is under `/tmp`.
- No user repository was used for worktree creation.

## Not covered

- A paired/remote Orca server (`--environment`) was not available; the adapter
  forwards the selector but remote dispatch still needs a separate smoke test.
- A real agent completing a task and calling MCP back end-to-end (the fake-agent
  scenarios S4/S5 cover the callback and polling logic deterministically).
