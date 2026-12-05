# Orca Board

Orca Board is a local-first, multi-project task board for agentic development. It gives humans a Kanban UI and gives coding agents a small, stable MCP tool surface: create a card, claim it, comment, move it through review, and ask for attention when blocked. When a card enters `doing`, the board can create an Orca worktree, launch an agent with a rendered prompt, and track the run until the agent (or the poller) reports completion.

The board is deliberately small: one Node process, one SQLite database, a bearer token, and loopback-only networking by default.

## What is in the box

| Piece              | Location                                     | Responsibility                                                                                                                        |
| ------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Core domain        | `src/core/`                                  | IDs/ULIDs, project keys, task references (`PAY-42`), state machines, fractional positions, prompt rendering, zod schemas, error codes |
| HTTP server        | `src/server/`                                | Hono REST API, SQLite persistence (`node:sqlite`), SSE event stream, auth, dispatch/poll jobs, GitHub webhook                         |
| MCP server         | `src/mcp/index.ts`                           | stdio MCP tools used by agents (`board_create_task`, `board_comment`, ...)                                                            |
| Web UI             | `web/src/`                                   | React/Vite Kanban board (drag to reorder, SSE live updates) and task drawer                                                           |
| CLI                | `src/cli/index.ts`                           | `init`, `start`, `stop`, `open`, `project`, `task`, `prompt`, `doctor`, `config`, `verify`                                            |
| Orca integration   | `src/server/adapters/orca.ts`                | Shells out to the `orca` CLI to list repos, create worktrees and inspect agents                                                       |
| Fake Orca adapter  | `src/server/adapters/fake-orca.ts`           | Deterministic adapter used by tests and acceptance checks                                                                             |
| Orca plugin        | `orca-plugin/`                               | Optional thin glue: registers the `orca-board` MCP server, a `board.open` command and a status bar item                               |
| Acceptance harness | `scripts/verify-lib.ts`, `scripts/verify.ts` | Scenario checks S1-S14 and milestone runs                                                                                             |
| Browser acceptance | `web/e2e/acceptance.spec.ts`                 | The acceptance scenarios S1-S14 driven through a real browser (Playwright)                                                            |

The Orca plugin in `orca-plugin/` is optional: the board itself runs as a normal local server and the plugin only registers the MCP server and the `board.open` command. See [`orca-plugin/README.md`](orca-plugin/README.md).

## Requirements

- Node.js 26 or newer (the repository runs TypeScript directly via Node type stripping; verified on Node v26.13.1)
- pnpm 10 (verified on pnpm 10.28.0)
- The `orca` CLI on `PATH` for real dispatch (tests use the fake adapter and do not need Orca)

## Quickstart

```bash
pnpm install
pnpm build

# Run the built CLI directly:
node dist/cli.js init
node dist/cli.js start --open
```

### Git hooks

The repository ships `pre-commit` and `commit-msg` hooks in `.githooks/`. Install them once per clone:

```bash
pnpm hooks:install    # git config core.hooksPath .githooks
```

`pre-commit` runs the quality gates (typecheck, lint, format check, tests, acceptance checks) and
`commit-msg` enforces Conventional Commits. Set `SKIP_HOOKS=1` to skip them deliberately.
See [`AGENTS.md`](AGENTS.md) for the full working agreements.

`init` creates `~/.orca-board/` (override with `ORCA_BOARD_HOME`) with:

- `config.json` - host, port, token, database path, polling intervals; written with mode `0600`
- `board.db` - SQLite database (WAL mode)
- `server.log` - background server output once started
- `pid` / `port` - runtime files

To use the `orca-board` command name, link the package once:

```bash
pnpm link --global     # optional; bin points at ./dist/cli.js
orca-board init
orca-board start --open
```

During development you can run the TypeScript entrypoint directly:

```bash
pnpm board init
pnpm board start --open
pnpm dev              # foreground server with --watch
pnpm dev:web          # Vite dev server on :5173, proxying /api to :4317
pnpm typecheck        # tsc --noEmit
pnpm lint             # eslint
pnpm format           # prettier --write
```

## Schema migrations

The database schema is versioned. Migrations run automatically when the store
opens; they can also be inspected and rolled back by hand:

```bash
pnpm migrate status            # current version of $ORCA_BOARD_HOME/board.db (read-only)
pnpm migrate up                # apply pending migrations
pnpm migrate down              # roll back one version
pnpm migrate reset             # roll back everything (drops all tables)
pnpm migrate status --db /tmp/scratch.db
```

`migrate down`/`reset` are destructive: they drop board tables and their data.
Back up `board.db` first (see [docs/RUNBOOK.md](docs/RUNBOOK.md#database-backup)).

## Project setup

```bash
# Register a repository. The key is 2-6 letters/digits, starting with a letter.
node dist/cli.js project add PAY /path/to/payments
node dist/cli.js project add API /path/to/api --agent codex --concurrency 2

# Match the project against `orca repo list` (also runs automatically when
# `project add` is given no --orca-repo-id).
node dist/cli.js project sync PAY
node dist/cli.js project list

# Hard cap on the active runs of a project (queued/running/blocked). Without
# it the board queues extra work; with it the API refuses it with 429.
node dist/cli.js project add PAY /path/to/payments --max-active-runs 4
node dist/cli.js project limit PAY 4      # change it later
node dist/cli.js project limit PAY none   # back to the board-wide default
```

A project is created as `unmapped` until an Orca repo id is known. Dispatch is refused while a project is unmapped; see [docs/RUNBOOK.md](docs/RUNBOOK.md#unmapped-repository).

Typical commands:

```bash
node dist/cli.js task create --project PAY --title "Fix checkout retry" --status todo
node dist/cli.js task list --project PAY
node dist/cli.js task show PAY-1
node dist/cli.js task move PAY-1 doing
node dist/cli.js task comment PAY-1 --body "Implemented and pushed PR #12"
node dist/cli.js task cancel PAY-1
node dist/cli.js prompt --task PAY-1
node dist/cli.js open --task PAY-1
```

## Architecture

```
                    +---------------------------+
  browser / Orca -> |  Hono HTTP server :4317   |
                    |  REST + SSE + web assets  |
                    +------------+--------------+
                                 |
                     +-----------+-----------+
                     | BoardStore (SQLite)   |
                     | projects/tasks/runs   |
                     +-----------+-----------+
                                 |
          +----------------------+----------------------+
          |                                             |
  +-------+--------+                          +---------+---------+
  | Dispatcher     |                          | Poller            |
  | queued -> doing|                          | running/blocked   |
  | create worktree|                          | reconcile agents  |
  +-------+--------+                          +---------+---------+
          |                                             |
          +------------------+--------------------------+
                             |
                    +--------+---------+
                    | Orca CLI adapter |
                    | (or fake adapter)|
                    +------------------+

  agents --stdio--> MCP server --HTTP--> REST API
```

### Implementation notes vs. the original plan

| Plan                                                           | Shipped                                                                | Why                                                                                                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pnpm workspace with `core`/`server`/`mcp`/`cli`/`web` packages | one package, folders under `src/` and `web/`                           | The packages never needed independent versioning; the CLI, MCP server and server share types, so a single package removes cross-package type duplication. |
| drizzle + `better-sqlite3`                                     | `node:sqlite` (`DatabaseSync`)                                         | Node 26 ships SQLite natively; no native build step, one less dependency to compile on a fresh machine.                                                   |
| vitest                                                         | `node --test` (`node:test`)                                            | The same runner ships with Node, so `pnpm test` works on a clean checkout with no extra install.                                                          |
| `tsc` emit                                                     | esbuild bundle (`scripts/bundle.mjs`)                                  | A single-file CLI/MCP bundle installs faster and keeps `node:sqlite` external.                                                                            |
| drizzle migrations                                             | versioned SQL migrations (`src/server/migrations.ts`) with `up`/`down` | Plain SQL keeps the down path explicit and verifiable (`pnpm migrate`, `m0.migrations`).                                                                  |

### Request and run flow

1. A human or agent creates a task. Each project has its own sequence, so the first task in `PAY` is `PAY-1` and the first in `API` is `API-1`.
2. Moving a card to `doing` (or creating it there when `autoDispatch` is on) calls `ensureDispatch`.
3. `ensureDispatch` reuses an existing active run or creates a queued run. The dispatcher claims queued runs subject to project concurrency, renders the prompt, and asks the adapter to create a worktree + agent. A project at its `maxActiveRuns` hard cap refuses the dispatch with `429 concurrency_limited` before anything changes.
4. The run becomes `running`. The poller periodically checks the Orca agent:
   - working/running/idle -> keep polling
   - blocked/waiting -> mark the run `blocked`, set task `attention=true`, keep polling
   - done/completed -> complete the run; if changes were detected, move the task to `review` and mark it `unverified=true`; if no changes were detected, keep it in `doing`, set attention and add a system comment
5. Agent callback: `board_comment` + `board_move_task` to `review` completes the active run with `result_source=agent`.
6. Humans verify the card in `review` and move it to `done`.

## Statuses and state machines

### Task statuses

`backlog -> todo -> doing -> review -> done`

Allowed transitions (from `src/core/ids.ts`):

| From      | Allowed to                 |
| --------- | -------------------------- |
| `backlog` | `todo`, `doing`, `done`    |
| `todo`    | `backlog`, `doing`, `done` |
| `doing`   | `todo`, `review`, `done`   |
| `review`  | `doing`, `done`            |
| `done`    | `review`, `todo`           |

Moving to the same status is a no-op transition and is allowed. Illegal moves return HTTP `409` with code `invalid_transition`.

### Run states

`queued -> dispatching -> running -> blocked -> completed | failed | lost`

Terminal states (`completed`, `failed`, `lost`) cannot transition further. A task may have at most one active run (`queued`, `dispatching`, `running`, `blocked`); the database enforces this with a partial unique index.

## MCP configuration

Build first, then point any MCP client at `dist/mcp.js`:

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

`ORCA_BOARD_HOME` lets the MCP server read the same `config.json` (and token) as the CLI. Alternatively set `ORCA_BOARD_URL` and `ORCA_BOARD_TOKEN` explicitly. The server uses the MCP client's working directory as the default `cwd` for `board_create_task`, so an agent running inside a registered repository does not need to pass a project key. See [docs/MCP.md](docs/MCP.md) for the full tool reference and completion contract.

## Acceptance summary

Run the checks yourself:

```bash
node --test --test-reporter=spec tests/*.test.ts
node scripts/verify.ts all
```

Last recorded run on Node v26.13.1:

- `tests/*.test.ts`: **89/89 pass** in ~3 s
- `node scripts/verify.ts all`: **32/32 checks pass** in ~4.5 s (raw output: [acceptance/verify-all.txt](acceptance/verify-all.txt))
- `pnpm test` (89 unit/integration tests) and `pnpm test:e2e` (21 Playwright tests) pass.
- `pnpm typecheck`, `pnpm lint` (eslint) and `pnpm format:check` (prettier) are clean — see [acceptance/M5/quality.txt](acceptance/M5/quality.txt).
- `pnpm soak` runs a short load/soak check with the fake adapter; set `SOAK_MINUTES=1440` for the 24 h acceptance run.

| Scenario | What it proves                                                               | Evidence                                                |
| -------- | ---------------------------------------------------------------------------- | ------------------------------------------------------- |
| S1       | Agent creates a card visible in the list with `KEY-1` in under 1 s           | `acceptance/verify-all.txt`, `acceptance/M1/verify.txt` |
| S2       | A human move is visible to a second client in under 1 s                      | `acceptance/M1/verify.txt`                              |
| S3       | Moving to `doing` dispatches one worktree/agent within 30 s                  | `acceptance/M3/verify.txt`                              |
| S4       | Agent comment + move to `review` completes the run with `resultSource=agent` | `acceptance/M2/verify.txt`, `M3`                        |
| S5       | Poller fallback moves to `review` and sets `unverified=true`                 | `acceptance/M3/verify.txt`                              |
| S6       | Blocked agent raises `attention` and keeps polling                           | `acceptance/M3/verify.txt`                              |
| S7       | Agent finishing without changes stays in `doing` with attention              | `acceptance/M3/verify.txt`                              |
| S8       | Repeated dispatch creates exactly one active run and one worktree            | `acceptance/M3/verify.txt`                              |
| S9       | Project concurrency caps running worktrees and queues the rest               | `acceptance/M3/verify.txt`                              |
| S10      | Projects stay isolated while the aggregate view includes both                | `acceptance/M1/verify.txt`                              |
| S11      | Unmapped project refuses dispatch with a repair hint                         | `acceptance/M3/verify.txt`                              |
| S12      | Restart keeps runs and resumes polling without duplicates                    | `acceptance/M3/verify.txt`                              |
| S13      | GitHub webhooks are idempotent and do not loop                               | `acceptance/M4/verify.txt`                              |
| S14      | Auth rejects missing/invalid tokens and non-loopback binds                   | `acceptance/M0/verify.txt`, `M5`                        |

M0 also covers health, per-project `KEY-1`, project sync, schema migrations (up/down) and doctor. M2 additionally verifies that the MCP server lists the required tools **and creates a card through `board_create_task`**. M3 additionally covers crash recovery during `dispatching`, the adoption of a worktree Orca created before a crash, the hard cap on active runs (`m3.concurrency-limit`) and a snapshot test against JSON captured from a real Orca run. M4 additionally verifies GitHub HMAC enforcement, the mandatory webhook secret (`m4.webhook-strict`), PR backlinks and issue close/reopen sync. M5 additionally verifies the CLI help output and that `doctor` still reports the environment when the board is down. Real MCP clients (Claude Code and Codex) are recorded in [acceptance/M2/mcp-clients.md](acceptance/M2/mcp-clients.md), a real Orca L3 smoke run (worktree create + agent launch + `board open` tab) is recorded in [acceptance/L3-real-orca.md](acceptance/L3-real-orca.md), a real OpenCode agent completing a task through the MCP callback is recorded in [acceptance/L4-agent-e2e.md](acceptance/L4-agent-e2e.md), and the same real chain plus the hard cap and the mandatory webhook secret is recorded again in [acceptance/L5-real-orca.md](acceptance/L5-real-orca.md). See [acceptance/README.md](acceptance/README.md) for the full matrix and quantitative targets.

## Known issues and risks

These are observations from running the repository, not acceptance failures.

1. **Remote/SSH Orca environments are passed through but not fully exercised.** The adapter forwards `--environment <selector>` and polls agents per environment, but the L3 smoke run used the local Orca server only. Validate against a paired server before relying on remote dispatch.
2. **`concurrency_limited` is the hard cap on active runs.** `project.concurrency` is the soft limit: how many agents run at the same time, with the rest queued. A project may also set `maxActiveRuns`, a hard cap on how many runs (queued, dispatching, running or blocked) it holds at once; past that, dispatch and moves to `doing` return `429 concurrency_limited` instead of queueing more work. `null` (the default) means the project follows the board-wide `ORCA_BOARD_MAX_ACTIVE_RUNS` default, which is unlimited unless it is set.
3. **Polling fallback uses a local git heuristic.** On a non-local `orcaHostId` the poller cannot inspect the worktree, so it assumes changes exist and marks the card `unverified` for human review instead of risking a false "no changes".
4. **Webhook HMAC is optional.** Set `ORCA_BOARD_WEBHOOK_SECRET` in real deployments; without it any process that can reach loopback can post issues. The signed path is covered by `m4.hmac`. `ORCA_BOARD_REQUIRE_WEBHOOK_SECRET=1` closes the gap: while no secret is configured, the endpoint refuses every delivery instead of trusting unsigned posts, and `doctor` reports the missing secret as a failed check.
5. **Playwright needs browser dependencies.** `playwright install-deps` only covers Ubuntu/Debian. On Arch the browser needs `at-spi2-core libx11 libxcomposite libxdamage libxext libxfixes libxrandr alsa-lib mesa libxcb libxkbcommon cairo pango cups libdrm fontconfig ttf-dejavu gdk-pixbuf2`; on other distributions use `pnpm exec playwright install --with-deps chromium`.
6. **Crash recovery adopts an orphaned worktree instead of duplicating it.** If the process dies after Orca creates the worktree but before the run row records `workspace_id`, restart requeues the run. Before dispatching again, the board looks for a worktree with the run's deterministic name (`KEY-SEQ-slug`) and adopts it, so polling continues on the existing checkout instead of asking Orca for a second worktree with the same name (which Orca rejects, leaving the run failed with `attention=true`). Adoption only matches worktrees of the same repository; a worktree recorded under a different name still needs an operator to clean it up.

## Security notes

- **Loopback by default.** The server binds `127.0.0.1` by default. Binding to a non-loopback address is refused unless `ORCA_BOARD_ALLOW_NON_LOOPBACK=1` is set; doing so exposes a bearer token over plain HTTP and is not recommended.
- **Bearer token.** Every `/api/*` route except `/api/webhooks/github` requires `Authorization: Bearer <token>` (or `?token=` for EventSource). The token is generated once during `init` and stored in `config.json` with mode `0600`.
- **Token in URLs.** `orca-board open` puts the token in the URL query string so the browser UI can authenticate; avoid sharing that URL.
- **Webhooks.** GitHub webhooks bypass the bearer token. Set `ORCA_BOARD_WEBHOOK_SECRET` (or `orca-board config --webhook-secret <secret>`) to require `X-Hub-Signature-256` HMAC validation; without it, any local process that can reach the port can post issues. Add `ORCA_BOARD_REQUIRE_WEBHOOK_SECRET=1` (or `orca-board config --require-webhook-secret`) to refuse _every_ delivery while no secret is configured, so the endpoint can never run unprotected.
- **No TLS.** The board expects to sit behind loopback. Use an SSH tunnel or a reverse proxy with TLS if you need remote access, and set `ORCA_BOARD_ALLOW_NON_LOOPBACK=1` only after understanding the risk.
- **Database contents.** `board.db` contains task text, prompts and run metadata. Back it up and treat it as sensitive.

## Troubleshooting

| Symptom                                   | Check / fix                                                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `board is not initialized`                | Run `node dist/cli.js init` (or set `ORCA_BOARD_HOME`).                                                                            |
| `cannot reach board at ...`               | `node dist/cli.js status`; start with `node dist/cli.js start`; inspect `~/.orca-board/server.log`.                                |
| `401 unauthorized`                        | The CLI/MCP must use the same token as the running server. Re-read `~/.orca-board/config.json` or restart after `config --token`.  |
| Dispatch rejected with `project_unmapped` | Run `node dist/cli.js project sync KEY`; verify `orca repo list` shows the repository.                                             |
| `orca_cli_missing` / `orca_cli_failed`    | Install the `orca` CLI or set `ORCA_CLI`; run `node dist/cli.js doctor`.                                                           |
| Card stuck in `doing`                     | `node dist/cli.js task cancel KEY` and dispatch again; inspect the run history in `task show`.                                     |
| Web UI is a placeholder page              | Run `pnpm build` (output is `web/dist` / `dist/web`) or use `pnpm dev:web`.                                                        |
| Port already in use                       | `node dist/cli.js status`; change `ORCA_BOARD_PORT` or `node dist/cli.js config --port 4318`.                                      |
| Tests or verify hang                      | They use temp databases and loopback ports; make sure no stale process holds `ORCA_BOARD_HOME`, and re-run with `node --test ...`. |

More operational detail: [docs/RUNBOOK.md](docs/RUNBOOK.md). API reference: [docs/API.md](docs/API.md). MCP reference: [docs/MCP.md](docs/MCP.md). Acceptance matrix: [acceptance/README.md](acceptance/README.md).

## License

MIT — see [LICENSE](LICENSE).
