# Orca Board runbook

This runbook assumes the built CLI at `dist/cli.js`. If you linked the package (`pnpm link --global`), use `orca-board` instead of `node dist/cli.js`. All state lives under `$ORCA_BOARD_HOME` (default `~/.orca-board`):

```text
~/.orca-board/
  config.json    host/port/token/dbPath/poll intervals (mode 0600)
  board.db       SQLite database (WAL mode)
  board.db-wal   write-ahead log (present while the server is running)
  board.db-shm   shared-memory file (present while the server is running)
  server.log     stdout/stderr of the background server
  pid            background server pid
  port           actual listening port (written for loopback binds)
```

## Start, stop, status

```bash
# First time only
node dist/cli.js init

# Background start (health-polls up to 10 s, writes pid)
node dist/cli.js start
node dist/cli.js start --open        # also open the board in Orca/browser

# Foreground (logs to the terminal; Ctrl-C performs a clean shutdown)
node dist/cli.js serve
node dist/cli.js serve --port 4318 --fake   # fake adapter, no Orca needed

# Inspect
node dist/cli.js status
node dist/cli.js doctor
node dist/cli.js doctor --json

# Stop (SIGTERM, waits up to 5 s, removes pid)
node dist/cli.js stop
```

`start` is idempotent: if the pid in `pid` is alive it prints the existing URL instead of spawning another server. If `start` times out, read `server.log`.

`serve --fake` sets `ORCA_BOARD_FAKE=1`, which uses `FakeOrcaAdapter` (in-memory repos/agents, no real worktrees). `ORCA_BOARD_FAKE=1` has the same effect for `start`/`pnpm dev`.

## Configuration

`config.json` is created by `init` with a random 32-byte hex token and mode `0600`. Environment variables override connection-critical settings at load time:

| Variable                            | Meaning                                                    |
| ----------------------------------- | ---------------------------------------------------------- |
| `ORCA_BOARD_HOME`                   | State directory (default `~/.orca-board`)                  |
| `ORCA_BOARD_HOST`                   | Bind host (default `127.0.0.1`)                            |
| `ORCA_BOARD_PORT`                   | Port (default `4317`)                                      |
| `ORCA_BOARD_TOKEN`                  | Bearer token                                               |
| `ORCA_BOARD_DB`                     | SQLite path                                                |
| `ORCA_BOARD_WEB`                    | Built web directory                                        |
| `ORCA_CLI` / `ORCA_CLI_COMMAND`     | Orca executable (default `orca`)                           |
| `ORCA_BOARD_WEBHOOK_SECRET`         | GitHub HMAC secret                                         |
| `ORCA_BOARD_REQUIRE_WEBHOOK_SECRET` | Refuse webhooks while no secret is set (default: off)      |
| `ORCA_BOARD_POLL_RUNNING_MS`        | Poll interval for running runs (default 10000)             |
| `ORCA_BOARD_POLL_BLOCKED_MS`        | Poll interval for blocked/missing agents (default 30000)   |
| `ORCA_BOARD_POLL_ERROR_MS`          | Backoff after a poll error (default 60000)                 |
| `ORCA_BOARD_MAX_RUN_MINUTES`        | Timeout for a running run (default 60)                     |
| `ORCA_BOARD_MAX_ACTIVE_RUNS`        | Board-wide cap on active runs per project (default: none)  |
| `ORCA_BOARD_ALLOW_NON_LOOPBACK`     | Set to `1` to permit a non-loopback bind (not recommended) |

## Logs

```bash
tail -f ~/.orca-board/server.log
```

Background `start` opens `server.log` in append mode and points both stdout and stderr at it. Foreground `serve` logs to the terminal. The CLI itself only prints a short startup/status line.

Useful lines to look for:

- `orca-board listening on http://127.0.0.1:4317`
- `orca-board-mcp ... connected to ...` (MCP stderr, not in the board log)
- `Dispatch failed`, `Run timed out`, `Run lost`, `Agent needs attention` notifications (also visible over SSE)

## Database backup

Stop the server for the simplest consistent copy:

```bash
node dist/cli.js stop
cp ~/.orca-board/board.db       ~/orca-board-backup-$(date +%F).db
cp ~/.orca-board/board.db-wal   ~/orca-board-backup-$(date +%F).db-wal 2>/dev/null || true
cp ~/.orca-board/board.db-shm   ~/orca-board-backup-$(date +%F).db-shm 2>/dev/null || true
```

Copying only `board.db` while `board.db-wal` contains committed transactions loses data. Either copy all three files or checkpoint first.

Online backup with Node's built-in SQLite (works while the server is running):

```bash
node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.HOME + '/.orca-board/board.db');
db.exec(\"VACUUM INTO '/tmp/orca-board-backup.db'\");
db.close();
"
```

Restore by stopping the server, replacing `board.db` (and removing stale `-wal`/`-shm`), then starting again. The schema is initialized with `CREATE TABLE IF NOT EXISTS` and `meta.schema_version = 1`.

## Recovery after restart

The database is the source of truth; a restart does not lose cards or run history.

1. `node dist/cli.js start`
2. Startup reconciles interrupted runs: a `dispatching` run with a recorded `workspace_id` becomes `running` and resumes polling; one without a workspace goes back to `queued` so the dispatcher retries it.
3. Before that retry, the board looks for a worktree that Orca created under the run's deterministic name (`KEY-SEQ-slug`). If it finds one, it adopts it: the run becomes `running` with that `workspace_id`, and polling continues on the existing worktree instead of asking Orca for a second one with the same name.
4. The poller resumes `running` and `blocked` runs whose `next_poll_at` is due (or has no value).
5. A run whose agent disappeared is marked `lost` and the task gets `attention=true` after roughly 120 seconds of not being visible.
6. A run that exceeds `ORCA_BOARD_MAX_RUN_MINUTES` is marked `failed` and the task gets `attention=true`.

If no matching worktree exists, the run is dispatched normally. If a retry still fails because an orphan worktree exists under a different name, remove that worktree (next section), cancel the failed run, then dispatch again. The task is flagged `attention=true`; no work is silently lost.

## Unmapped repository

Symptom: dispatch returns `409` with code `project_unmapped`, or `doctor` reports `projects ... unmapped`.

```bash
# 1. See what Orca knows
orca repo list --json

# 2. Re-match registered projects (exact path, display name, then basename)
node dist/cli.js project sync PAY
node dist/cli.js project sync            # or sync all

# 3. Inspect the result
node dist/cli.js project show PAY
node dist/cli.js doctor
```

If matching fails, register the project with the correct path or explicit repo id:

```bash
node dist/cli.js project add PAY /absolute/path/to/payments --orca-repo-id repo-123
# or patch an existing project through the API
curl -s -X PATCH http://127.0.0.1:4317/api/projects/PAY \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"orcaRepoId":"repo-123"}'
```

An archived project must be set back to `active` (PATCH `state`) before it will dispatch.

## Project is at its run limit

Symptom: dispatching or moving a card to `doing` returns `429` with code `concurrency_limited`. The project holds as many active runs (queued, dispatching, running or blocked) as its hard cap allows.

```bash
# What is running right now
node dist/cli.js project list
node dist/cli.js task list --project PAY

# Raise the cap for this project (or "none" to remove it)
node dist/cli.js project limit PAY 4
```

A limit comes from the project (`maxActiveRuns`) or, when the project sets none, from the board-wide default (`ORCA_BOARD_MAX_ACTIVE_RUNS` / `orca-board config --max-active-runs N`). A project limit always wins over the board-wide default. The board-wide default is read at startup, so change it with a restart.

The soft limit is a different thing: `concurrency` caps how many agents run at the same time, and the runs above it wait in the queue. The hard cap refuses new work instead of queueing it.

## Securing the GitHub webhook

`POST /api/webhooks/github` is the only route that does not need the bearer token. With a secret configured, every delivery must carry a matching `X-Hub-Signature-256` HMAC; without one, the endpoint accepts unsigned posts, which means any local process that can reach the port can create cards.

Turn the requirement on so the endpoint refuses to run unprotected:

```bash
# 1. Store the shared secret (the same value as the "Secret" in the GitHub
#    webhook settings). It lands in config.json, which is written 0600.
node dist/cli.js config --webhook-secret "<the shared secret>"

# 2. Make the secret mandatory
node dist/cli.js config --require-webhook-secret
```

From now on:

- while no secret is configured, every delivery is refused with `403 forbidden` and the board shows a notification;
- `orca-board doctor` reports the failed `webhook-secret` check;
- with a secret configured, unsigned deliveries are refused and signed ones are accepted.

Switch it off again with `node dist/cli.js config --require-webhook-secret false`.

## Cancel a stuck run

```bash
# By task key (cancels the active run, clears attention)
node dist/cli.js task cancel PAY-42

# By run id (also works for a stuck `dispatching` run)
curl -s -X POST http://127.0.0.1:4317/api/runs/<run-id>/cancel \
  -H "Authorization: Bearer $TOKEN"
```

Cancelling sets the run to `failed`, clears `next_poll_at`/`poll_lease_until`, records `resultSource: "human"` and `lastPollError: "cancelled by human"`. Then move/redispatch the task as needed. If the worktree was actually created, clean it up in Orca (`orca worktree rm ...`).

## Token rotation

The running server holds the token in memory. Saving a new token is not enough; restart:

```bash
node dist/cli.js stop
node dist/cli.js config --token "$(openssl rand -hex 32)"
node dist/cli.js start
```

Then:

- reopen the UI with `node dist/cli.js open`
- restart or reconfigure any MCP client that pins `ORCA_BOARD_TOKEN` (a client using `ORCA_BOARD_HOME` picks up the new config on restart)
- update any scripts that cached the old token

To rotate only the port, `node dist/cli.js config --port 4318` and restart.

## Soak and load check

```bash
pnpm soak                     # short run (1 minute by default)
SOAK_MINUTES=1440 pnpm soak   # 24 h acceptance run
```

The script uses the fake Orca adapter and drives project/task/comment/move calls over HTTP. It fails on request errors, more than one active run per task, future poll leases, or >10% heap growth after warm-up. Record the printed JSON in `acceptance/M5/soak.txt`. The 24 h run is the formal gate; a short run is useful after risky changes.

## Upgrade

```bash
# 1. Back up (see above)
node dist/cli.js stop

# 2. Update dependencies and rebuild
pnpm install
pnpm build

# 3. Optional smoke checks
node --test --test-reporter=spec tests/*.test.ts
node scripts/verify.ts all

# 4. Restart
node dist/cli.js start
node dist/cli.js doctor
```

`pnpm build` bundles `dist/cli.js`, `dist/mcp.js`, and the web UI into `dist/web`. MCP clients pointing at `dist/mcp.js` must be restarted after an upgrade. The schema is versioned in `meta.schema_version` (currently `3`). Migrations run automatically when the store opens; they can also be driven manually:

```bash
node scripts/migrate.ts status            # version + tables (read-only, creates nothing)
node scripts/migrate.ts up                # apply pending migrations
node scripts/migrate.ts down              # roll back one version
node scripts/migrate.ts reset             # roll back everything (drops all tables)
node scripts/migrate.ts status --db /tmp/scratch.db
```

`down`/`reset` are destructive: they drop board tables and their data. Back up `board.db` first. `status` is read-only and never creates the database file.

## Useful checks

```bash
node dist/cli.js status
node dist/cli.js doctor --json
curl -s http://127.0.0.1:4317/healthz
curl -s http://127.0.0.1:4317/api/doctor -H "Authorization: Bearer $TOKEN"
node scripts/verify.ts all
```

If the board is unreachable, verify that the port in `~/.orca-board/port` (or `status`) is listening and that no firewall/proxy is interfering with loopback. `orca-board doctor` still produces a report when the server is down: it falls back to local checks (token, database, schema version, web assets, Orca CLI) and marks the `server` check as failed, exiting with code `2`.
