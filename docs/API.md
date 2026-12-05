# Orca Board HTTP API

Base URL: `http://127.0.0.1:4317` by default (set `ORCA_BOARD_HOST` / `ORCA_BOARD_PORT`).

All `/api/*` routes require a bearer token except `POST /api/webhooks/github`. `GET /healthz` is public. The REST API accepts the token either as:

```http
Authorization: Bearer <token>
```

or as a query parameter (needed by browser `EventSource`, which cannot set headers):

```text
GET /api/events?token=<token>
```

Tokens come from `~/.orca-board/config.json` (or `ORCA_BOARD_TOKEN`).

## Response envelope

Successful JSON responses:

```json
{ "ok": true, "data": { "...": "..." } }
```

Errors:

```json
{
  "ok": false,
  "error": {
    "code": "invalid_transition",
    "message": "cannot move task from backlog to review",
    "data": { "from": "backlog", "to": "review", "allowed": ["todo", "doing", "done"] }
  }
}
```

`data` is omitted for errors without extra context. Unknown `/api/*` routes return `404` with code `not_found`. Malformed JSON or schema failures return `400` with code `invalid_params`.

## Error codes

Defined in `src/core/errors.ts`:

| Code                   | HTTP | Meaning                                                     |
| ---------------------- | ---- | ----------------------------------------------------------- |
| `invalid_params`       | 400  | Missing/invalid body, query, project key, or JSON           |
| `invalid_transition`   | 409  | Illegal task/run state change, or dispatching a `done` task |
| `not_found`            | 404  | Project, task, run, or API route not found                  |
| `conflict`             | 409  | Duplicate project key, or cancel with no active run         |
| `unauthorized`         | 401  | Missing or invalid bearer token                             |
| `project_unmapped`     | 409  | Dispatch refused because the project is not mapped/active   |
| `concurrency_limited`  | 429  | The project is at its hard cap on active runs               |
| `orca_cli_failed`      | 502  | The `orca` CLI failed or returned unusable output           |
| `orca_cli_missing`     | 503  | The `orca` executable was not found                         |
| `dispatch_in_progress` | 409  | A task already has an active run (store-level guard)        |
| `forbidden`            | 403  | Invalid GitHub webhook signature                            |
| `internal`             | 500  | Unhandled server error                                      |

`concurrency_limited` carries `data: { project, limit, activeRuns }`, so a client can tell how full the project is and retry later.

## Health and diagnostics

### `GET /healthz`

Public; no auth. Liveness probe.

```json
{ "ok": true, "data": { "name": "orca-board", "version": "0.1.0", "now": 1765000000000 } }
```

### `GET /api/doctor`

Auth required. Runs local checks and returns `ok: true` only when every required check passes. Non-required checks may fail without failing the report.

Checks: `database`, `schema`, `token` (length >= 16), `web` (built UI present), `orca-cli` (adapter can list repos), `projects` (all mapped), `webhook-secret` (a secret is configured when one is required).

```json
{
  "ok": true,
  "data": {
    "ok": true,
    "url": "http://127.0.0.1:4317",
    "checks": [
      {
        "name": "database",
        "ok": true,
        "detail": "/home/me/.orca-board/board.db",
        "required": true
      },
      { "name": "token", "ok": true, "detail": "64 chars", "required": true },
      { "name": "web", "ok": true, "detail": "/repo/dist/web", "required": false },
      { "name": "orca-cli", "ok": true, "detail": "orca-cli: 2 repositories", "required": false },
      { "name": "projects", "ok": true, "detail": "1 projects, 0 unmapped", "required": false }
    ]
  }
}
```

## Projects

### `GET /api/projects`

List projects with health/statistics.

```json
{
  "ok": true,
  "data": [
    {
      "id": "01J...",
      "key": "PAY",
      "name": "payments",
      "repoPath": "/work/payments",
      "orcaRepoId": "repo-123",
      "orcaHostId": "local",
      "orcaEnvironment": null,
      "defaultBaseBranch": "main",
      "defaultAgent": "codex",
      "promptTemplateId": null,
      "concurrency": 2,
      "maxActiveRuns": 3,
      "autoDispatch": true,
      "state": "active",
      "createdAt": 1765000000000,
      "updatedAt": 1765000000000,
      "health": {
        "mapped": true,
        "reason": null,
        "activeRuns": 1,
        "openTasks": 4
      }
    }
  ]
}
```

`health.mapped` is `Boolean(orcaRepoId) && state === "active"`. `reason` explains `unmapped`/`archived`.

### `POST /api/projects`

Create a project. Returns `201`.

| Field               | Type                  | Required | Default   |
| ------------------- | --------------------- | -------- | --------- |
| `key`               | string, 2-6 chars     | yes      | -         |
| `name`              | string, 1-120         | yes      | -         |
| `repoPath`          | string                | yes      | -         |
| `orcaRepoId`        | string \| null        | no       | `null`    |
| `orcaHostId`        | string                | no       | `"local"` |
| `orcaEnvironment`   | string \| null        | no       | `null`    |
| `defaultBaseBranch` | string                | no       | `"main"`  |
| `defaultAgent`      | string                | no       | `"codex"` |
| `promptTemplateId`  | string \| null        | no       | `null`    |
| `concurrency`       | integer 1-16          | no       | `2`       |
| `maxActiveRuns`     | integer 1-100 \| null | no       | `null`    |
| `autoDispatch`      | boolean               | no       | `true`    |

Keys are normalized to uppercase and must match `^[A-Z][A-Z0-9]{1,5}$`. Duplicate keys (case-insensitive) return `409 conflict`. The project starts `active` when `orcaRepoId` is supplied, otherwise `unmapped`.

`concurrency` is the soft limit: how many agents may run at the same time. Extra runs wait in the queue. `maxActiveRuns` is the hard limit: how many runs (queued, dispatching, running or blocked) the project may hold at once. `null` means the project follows the board-wide default (`ORCA_BOARD_MAX_ACTIVE_RUNS`), which is unlimited unless it is set.

```http
POST /api/projects
Authorization: Bearer <token>
Content-Type: application/json

{ "key": "PAY", "name": "payments", "repoPath": "/work/payments", "orcaRepoId": "repo-123" }
```

### `GET /api/projects/:ref`

`:ref` may be a project id, key (case-insensitive), or name. Returns the project plus health.

### `PATCH /api/projects/:ref`

Partial update. Accepted fields: `name`, `repoPath`, `orcaRepoId`, `orcaHostId`, `orcaEnvironment`, `defaultBaseBranch`, `defaultAgent`, `promptTemplateId`, `concurrency`, `maxActiveRuns`, `autoDispatch`, `state` (`active` | `unmapped` | `archived`). Setting `orcaRepoId` also sets `state` to `active` (or `unmapped` when null). `maxActiveRuns: null` removes the project limit and hands the project back to the board-wide default. Returns the updated project.

### `POST /api/projects/:ref/sync`

Match the project against the adapter's Orca repository list and set `orcaRepoId`/`state`. Matching order: existing `orcaRepoId`, exact resolved `repoPath`, project name vs repo display name, project name vs repo basename.

```json
{
  "ok": true,
  "data": {
    "projectId": "01J...",
    "synced": true,
    "repoId": "repo-123",
    "state": "active",
    "reason": null
  }
}
```

If the CLI is unavailable or no repo matches, the project is marked `unmapped` and `synced` is `false` with a `reason`.

### `POST /api/projects/sync`

Sync every project. Returns an array of the same result objects.

### `GET /api/projects/:ref/templates`

List global prompt templates plus templates scoped to this project.

### `POST /api/projects/:ref/templates`

Create a project-scoped prompt template. Returns `201`.

```json
{ "name": "Concise", "body": "Do {{title}} in {{repoPath}} for {{task.key}}" }
```

See [Prompt templates](#prompt-templates) for placeholders.

## Tasks

### `GET /api/tasks`

Query parameters:

| Parameter  | Type          | Notes                                        |
| ---------- | ------------- | -------------------------------------------- |
| `project`  | string        | Project id/key/name                          |
| `status`   | enum          | `backlog`, `todo`, `doing`, `review`, `done` |
| `assignee` | string        | Matches `assigneeRef`                        |
| `label`    | string        | Exact label                                  |
| `q`        | string        | Substring over title/description             |
| `limit`    | integer 1-500 | Default 500                                  |

Returns tasks ordered by status, then fractional position, then creation time. Each task includes `key` (`PAY-42`), labels, and the active `run` if one exists.

### `POST /api/tasks`

Create a task. Returns `201`.

| Field              | Type                                 | Required                           | Default                                |
| ------------------ | ------------------------------------ | ---------------------------------- | -------------------------------------- |
| `title`            | string, 1-300                        | yes                                | -                                      |
| `description`      | string, <=100000                     | no                                 | `""`                                   |
| `project`          | string                               | one of `project`/`projectId`/`cwd` | inferred if exactly one project exists |
| `projectId`        | string                               | one of `project`/`projectId`/`cwd` | -                                      |
| `cwd`              | string                               | one of `project`/`projectId`/`cwd` | -                                      |
| `status`           | enum                                 | no                                 | `backlog`                              |
| `priority`         | integer 0-3                          | no                                 | `2`                                    |
| `labels`           | string[] (max 20, each <=40)         | no                                 | `[]`                                   |
| `assigneeKind`     | `human` \| `agent` \| null           | no                                 | `null`                                 |
| `assigneeRef`      | string \| null                       | no                                 | `null`                                 |
| `sourceKind`       | `ui` \| `agent` \| `github` \| `api` | no                                 | `api`                                  |
| `sourceExternalId` | string \| null                       | no                                 | `null`                                 |
| `sourceUrl`        | string \| null                       | no                                 | `null`                                 |

Project resolution order: `projectId`, then `project`, then `cwd` (longest registered repo-path prefix), then the only project if exactly one exists. Otherwise the request fails with `400 invalid_params`.

The sequence is per project; the first task in `PAY` is `PAY-1`. If the created task has `status: "doing"` and the project has `autoDispatch`, a run is queued immediately. The response body is the created task (the run may still be queued when the response arrives).

### `GET /api/tasks/:ref`

`:ref` is `PAY-42` or a raw task id. Returns the task plus `comments`, `activities` (up to 200, ascending), and `runs` (up to 50, newest first).

### `PATCH /api/tasks/:ref`

Update task fields: `title`, `description`, `priority`, `labels`, `attention`, `unverified`, `assigneeKind`, `assigneeRef`. Returns the updated task. `actor` (`human` | `agent` | `system`, default `human`) sets who the activity entry is attributed to; the MCP server always sends `agent`.

### `POST /api/tasks/:ref/move`

Move a task. Returns the updated task.

```json
{ "status": "review", "position": 1536, "afterId": "PAY-3", "beforeId": "PAY-4", "actor": "human" }
```

- `status` is required.
- `actor` (`human` | `agent` | `system`, default `human`) sets who the `task.moved` activity entry is attributed to; the MCP server always sends `agent`.
- Position precedence: explicit `position`, then `afterId`/`beforeId`, then the end of the target column (or the current position when moving within the same column).
- `afterId`/`beforeId` must reference a task **in the target column** (same project, target status). The card is then inserted next to that neighbour with the fractional `positionBetween` helper. A neighbour that lives in another column is ignored and the card is appended to the end of the target column, because a position from a different column would collide with the target column's own sequence. An unknown id returns `404 not_found`.
- Illegal transitions return `409 invalid_transition`.
- Moving to `review` or `done` completes the active run with `resultSource: "agent"`.
- Moving a `sourceKind: "github"` task to `done` calls `gh issue close` for its external link; moving it back out of `done` calls `gh issue reopen`. Failures are recorded as activity but do not block the move.
- After a run completes, the server calls `gh pr list --head <branch>` in the worktree and stores the first PR URL on the task as `prUrl` (best effort, local workspaces only). The lookup runs in a background queue, so a slow or missing `gh` never delays the run reconciliation; a failure is recorded as a `pr.link_failed` activity and leaves the run and task state untouched.
- Moving to `doing` triggers dispatch when the project has `autoDispatch`. A project at its `maxActiveRuns` hard cap returns `429 concurrency_limited` and the card keeps its old status: the limit is checked before the card moves, so a refused move leaves no half-dispatched card behind.

### `POST /api/tasks/:ref/claim`

Set the task assignee to an agent. Body: `{ "agent": "codex" }` (optional, defaults to `"agent"`). Returns the task.

### `POST /api/tasks/:ref/comments`

Add a comment. Returns `201`.

```json
{ "body": "Implemented and pushed PR #12", "authorKind": "agent", "authorRef": "codex" }
```

`body` is required (1-100000). `authorKind` is `human` | `agent` | `system` and defaults to `agent`. `authorRef` is optional.

### `POST /api/tasks/:ref/dispatch`

Queue a run for this task. Returns `201` with the run.

```json
{ "agent": "codex" }
```

`agent` is optional and overrides the project `defaultAgent`. Behaviour:

- If the task is already `done`: `409 invalid_transition`.
- If the project is not `active` (unmapped/archived): `409 project_unmapped`.
- If the project is at its `maxActiveRuns` hard cap: `429 concurrency_limited`, and nothing is changed.
- If the task already has an active run: that run is returned; no new worktree is created.
- If the task is `backlog` or `todo`, it is first moved to `doing` by the system.
- Dispatch is asynchronous: the dispatcher claims the run and creates the worktree/agent.

### `POST /api/tasks/:ref/cancel`

Cancel the task's active run. No body. Returns the updated run with `state: "failed"`, `resultSource: "human"`, `lastPollError: "cancelled by human"`, and clears task attention. Returns `409 conflict` when there is no active run.

## Runs

### `GET /api/runs`

Query parameters: `state` (run state), `project` (id/key/name), `limit` (1-500, default 200). Returns runs newest first.

### `GET /api/runs/:id`

Fetch one run. `404 not_found` if missing.

### `POST /api/runs/:id/cancel`

Cancel a run by id. Works for `queued`, `dispatching`, `running`, `blocked`. Returns the run. Terminal runs return `409 invalid_transition`.

## Events (SSE)

### `GET /api/events`

Auth required. Server-Sent Events stream.

- Event `ready`: `{ "now": 1765000000000, "clients": 1 }`
- Event `board`: a `BoardEvent` JSON payload:

```json
{ "type": "task.moved", "taskId": "01J...", "from": "todo", "to": "doing", "position": 2048 }
```

Event types: `task.created`, `task.updated`, `task.moved`, `task.deleted`, `comment.created`, `run.updated`, `notification`.

- Event `ping`: `{ "now": 1765000000000 }` every 20 seconds.

Because `EventSource` cannot set an `Authorization` header, use `?token=<token>`.

## GitHub webhooks

### `POST /api/webhooks/github`

No bearer token. Accepts `X-GitHub-Event: issues` payloads. If a webhook secret is configured (`ORCA_BOARD_WEBHOOK_SECRET` or config `webhookSecret`), the request must carry a valid `X-Hub-Signature-256` HMAC of the raw body; otherwise `403 forbidden`.

If the secret is required (`ORCA_BOARD_REQUIRE_WEBHOOK_SECRET=1`, config `requireWebhookSecret` or `orca-board config --require-webhook-secret`) and no secret is configured, **every** delivery is refused with `403 forbidden` and the message `GitHub webhooks are disabled: no webhook secret is configured`. The board keeps running; the endpoint simply stops accepting unsigned posts. The `webhook-secret` doctor check fails in that state, and the server posts a notification at startup.

Matching:

- Only `issues` events with `issue` and `repository` are processed; others return `202 { ignored: true }`.
- The project is matched by repository basename vs project repo path basename, project name, repo path suffix, or full name suffix. No match returns `202 { ignored: true }`.
- External id is `<full_name>#<issue.number>`, stored in `external_links` to make repeated deliveries idempotent.

Behaviour:

- New issue -> create a task with `sourceKind: "github"`, status `todo` (or `done` if the issue is already closed).
- Existing issue -> update title, description and labels; close the linked task when the issue closes; reopen to `todo` on `reopened` or when a closed task is updated to open. Board-initiated `done` moves mirror back to GitHub (`gh issue close`), while the webhook ignores an echo because it never moves a task that is already in the target status.
- Response is `202` with either `{ created: true, task }` or `{ updated: true, task }`.

Example payload:

```json
{
  "action": "opened",
  "issue": {
    "number": 7,
    "title": "Checkout retries",
    "body": "From GitHub",
    "state": "open",
    "html_url": "https://github.com/acme/payments/issues/7",
    "labels": [{ "name": "bug" }]
  },
  "repository": { "name": "payments", "full_name": "acme/payments" }
}
```

## Prompt templates

Templates are rendered by `renderPrompt` in `src/core/prompt.ts`. Supported placeholders:

`{{project.name}}`, `{{project.key}}`, `{{repoPath}}`, `{{task.key}}`, `{{task.id}}`, `{{task.seq}}`, `{{title}}`, `{{description}}`

Whitespace inside the braces is allowed (`{{ title }}`). Unknown placeholders are preserved verbatim. A blank template falls back to the built-in default. Tasks without a description render `（无描述）`.

## Data shapes

Task:

```json
{
  "id": "01J...",
  "projectId": "01J...",
  "seq": 42,
  "key": "PAY-42",
  "projectKey": "PAY",
  "title": "Fix checkout",
  "description": "...",
  "status": "doing",
  "priority": 2,
  "position": 2048,
  "attention": false,
  "unverified": false,
  "assignee": { "kind": "agent", "ref": "codex" },
  "sourceKind": "agent",
  "sourceExternalId": null,
  "sourceUrl": null,
  "prUrl": "https://github.com/acme/payments/pull/12",
  "labels": ["bug"],
  "run": { "...": "active run or null" },
  "createdAt": 1765000000000,
  "updatedAt": 1765000000000
}
```

Run:

```json
{
  "id": "01J...",
  "taskId": "01J...",
  "projectId": "01J...",
  "state": "running",
  "agent": "codex",
  "workspaceId": "repo-123::/work/payments/.orca/worktrees/PAY-42",
  "worktreePath": "/work/payments/.orca/worktrees/PAY-42",
  "branch": "board/PAY-42-fix-checkout",
  "agentHandle": "agent-...",
  "operationId": "op-1",
  "resultSource": null,
  "startedAt": 1765000000000,
  "finishedAt": null,
  "lastSignalAt": 1765000000000,
  "nextPollAt": 1765000010000,
  "pollLeaseUntil": null,
  "lastPollError": null,
  "createdAt": 1765000000000,
  "updatedAt": 1765000000000
}
```
