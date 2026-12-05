# Acceptance matrix

This directory records the milestone acceptance runs for Orca Board. Every `verify.txt` is the raw stdout/stderr of the command shown in its milestone README, including the final `exit_code=...` line.

## Commands

```bash
pnpm install
pnpm build
node --test --test-reporter=spec tests/*.test.ts   # 89 tests
node scripts/verify.ts all                          # 32 checks
# or one milestone at a time:
node scripts/verify.ts m0
node scripts/verify.ts m1
node scripts/verify.ts m2
node scripts/verify.ts m3
node scripts/verify.ts m4
node scripts/verify.ts m5
```

The verify harness starts the real Hono app against a temporary SQLite database and uses `FakeOrcaAdapter`, so no Orca installation is required.

## Milestones

| Milestone             | Scope                                                                     | Checks | Result     | Evidence                             |
| --------------------- | ------------------------------------------------------------------------- | ------ | ---------- | ------------------------------------ |
| [M0](M0/README.md)    | Boot, per-project keys, move, sync, migrations, doctor, auth              | 6      | PASS 6/6   | [verify.txt](M0/verify.txt)          |
| [M1](M1/README.md)    | Board visibility and project isolation (S1, S2, S10)                      | 3      | PASS 3/3   | [verify.txt](M1/verify.txt)          |
| [M2](M2/README.md)    | Agent callback and MCP tool surface (S1, S4, MCP list + call)             | 4      | PASS 4/4   | [verify.txt](M2/verify.txt)          |
| [M3](M3/README.md)    | Dispatch, polling, concurrency, restart, crash recovery (S3-S9, S11, S12) | 13     | PASS 13/13 | [verify.txt](M3/verify.txt)          |
| [M4](M4/README.md)    | GitHub webhook idempotency, HMAC, PR backlink, issue sync (S13)           | 5      | PASS 5/5   | [verify.txt](M4/verify.txt)          |
| [M5](M5/README.md)    | Auth/loopback, CLI and offline doctor (S14, CLI help)                     | 3      | PASS 3/3   | [verify.txt](M5/verify.txt)          |
| [WEB](WEB/README.md)  | Playwright suite: acceptance scenarios S1-S14 in a real browser           | 21     | PASS 21/21 | [playwright.txt](WEB/playwright.txt) |
| [L4](L4-agent-e2e.md) | Real Orca worktree + real OpenCode agent + MCP callback                   | -      | PASS       | [L4-agent-e2e.md](L4-agent-e2e.md)   |
| [L5](L5-real-orca.md) | Real Orca + real agent + the hard cap and the webhook secret on it        | -      | PASS       | [L5-real-orca.md](L5-real-orca.md)   |
| all                   | Every scenario plus milestone extras                                      | 32     | PASS 32/32 | [verify-all.txt](verify-all.txt)     |

Raw all-milestone result: `32/32 checks passed` (Node v26.13.1). Real Orca L3 smoke: [L3-real-orca.md](L3-real-orca.md). Real agent + MCP callback: [L4-agent-e2e.md](L4-agent-e2e.md). Both again on the current build, with the hard cap and the mandatory webhook secret: [L5-real-orca.md](L5-real-orca.md). Real MCP clients: [M2/mcp-clients.md](M2/mcp-clients.md). Soak: `pnpm soak` (`SOAK_MINUTES=1440` for 24 h). Code-quality gates: [M5/quality.txt](M5/quality.txt) (typecheck, eslint, prettier). Browser acceptance: [WEB/playwright.txt](WEB/playwright.txt) (S1-S14 driven through Playwright).

## Scenario matrix

| ID  | Requirement                                                   | Milestones | Measured evidence (node harness)                                                        | Browser evidence (Playwright)                                      |
| --- | ------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| S1  | Agent creates a card that is immediately visible with `KEY-1` | M1, M2     | `AGT-1` visible in 34 ms in the all run                                                 | MCP card visible in the UI within 1 s                              |
| S2  | Human move is visible to a second client                      | M1         | `todo` seen in 31 ms in the all run                                                     | Second tab follows a drag within 1 s                               |
| S3  | Moving to `doing` dispatches a worktree and agent             | M3         | Worktree created in 40 ms in the all run                                                | Run pill `running` + workspace id and worktree path                |
| S4  | Agent callback completes the run with `resultSource=agent`    | M2, M3     | Run completed by agent                                                                  | MCP comment + move to review, run `completed`/`agent`              |
| S5  | Poller fallback moves to `review`, marks `unverified`         | M3         | Poll inferred review, `unverified=true`                                                 | Card in review with the `unverified` badge                         |
| S6  | Blocked agent raises attention and keeps polling              | M3         | Attention set, run has a future `nextPollAt`                                            | `attention` badge, run stays `blocked`                             |
| S7  | Finishing without changes stays in `doing` with attention     | M3         | Status `doing`, `attention=true`                                                        | Card stays in doing, `attention` badge                             |
| S8  | Repeated dispatch creates exactly one active run/worktree     | M3         | One run, one adapter create call                                                        | One run row, one fake workspace                                    |
| S9  | Project concurrency caps running worktrees                    | M3         | 2 running, 1 queued                                                                     | `concurrency: 2` project: at most 2 active, rest queued            |
| S10 | Project isolation and aggregate view                          | M1         | `AAA-1` and `BBB-1` isolated, aggregate has both                                        | Other project's cards hidden per project, `All` shows both + badge |
| S11 | Unmapped project refuses dispatch                             | M3         | `409 project_unmapped`                                                                  | `409` + toast "not mapped to an Orca repo"                         |
| S12 | Restart keeps runs and resumes polling without duplicates     | M3         | Run persisted, polling resumed, 1 run                                                   | Restart on the same port/database, tabs reconnect, 1 run           |
| S13 | GitHub webhooks are idempotent                                | M4         | One task after 3 opened + 3 closed deliveries; HMAC, PR and issue-sync extras also pass | 3 deliveries → one card, closed → `done`, no second card           |
| S14 | Auth and loopback bind enforcement                            | M0, M5     | `401` without token; non-loopback bind rejected                                         | `401` without/wrong token, token gate shown                        |

## Quantitative targets

| Target                  | Threshold   | Evidence                                                                                  | Caveat                                                                                                                                 |
| ----------------------- | ----------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Card -> UI              | <= 1 s      | S1: 34 ms (all run), 18 ms (M1)                                                           | HTTP + SQLite with fake adapter; no browser render measured                                                                            |
| Dispatch -> agent       | <= 30 s     | S3: 40 ms (all run), 36 ms (M3)                                                           | Fake adapter creates the worktree immediately                                                                                          |
| Callback -> UI          | <= 1 s      | S2: 31 ms; S4: 64 ms                                                                      | Measured as API round-trip on loopback                                                                                                 |
| Poll convergence        | <= 2 cycles | S5, S6, S12 each converge on one `poller.tick()`                                          | Runs are forced due (`nextPollAt=0`); production interval defaults to 4 s (`Jobs.start`) / 10 s running poll                           |
| Duplicate dispatch      | zero        | S8; `tests/api.test.ts` duplicate dispatch; `tests/leases.test.ts` cross-connection lease | Fake adapter counts `createWorkspace` calls                                                                                            |
| Lost runs after restart | zero        | S12 + `m3.recovery` + `m3.adopt-orphan`                                                   | `dispatching` runs are reconciled on startup; a worktree Orca created before the crash is adopted instead of dispatching a second time |
| Duplicate poll leases   | zero        | `pnpm soak`                                                                               | Short acceptance soak only; run `SOAK_MINUTES=1440` for the full 24 h gate                                                             |

All timings come from the recorded run on this machine; they are evidence that the thresholds are comfortably met, not a performance guarantee.

## Unit and integration tests

`node --test --test-reporter=spec tests/*.test.ts` covers:

- `tests/core.test.ts` - project keys, task refs, slugify, task/run transitions, `positionBetween`, prompt rendering, schema defaults.
- `tests/db.test.ts` - per-project `KEY-1`, isolation, fractional moves, duplicate key conflict, one-active-run, external-link upsert, leases, path inference, filters, comments, labels.
- `tests/api.test.ts` - auth `401`, project/task create/list/move, invalid transition `409`, comments, cwd inference, dispatch idempotency, unmapped dispatch, sync, cancel, GitHub webhook idempotency, malformed JSON.
- `tests/leases.test.ts` - `listRunsDue` + `acquirePollLease` across two SQLite connections; terminal/queued runs are not due.
- `tests/limits.test.ts` - the hard cap on active runs: a dispatch, a move to `doing` and a card created in `doing` are all refused with `429 concurrency_limited`, the refused card keeps its status, a finished run frees the slot, and the board-wide default loses against a project limit.
- `tests/webhook.test.ts` - the mandatory webhook secret: every delivery is refused while no secret is configured, a configured secret still checks the signature, and the `webhook-secret` doctor check fails when the secret is required but missing.

Last recorded result: **89/89 passing** in ~2 s. Raw output: [`tests.txt`](tests.txt).

## Overall known issues and risks

See [the README section](../README.md#known-issues-and-risks) for details. Summary:

- Remote/SSH Orca environments are forwarded but not validated end-to-end.
- The hard cap on active runs (`maxActiveRuns`) is opt-in: without it, excess runs are queued as before.
- The poller's change check is local-git based; remote workspaces are marked `unverified`.
- Webhook HMAC is optional (`ORCA_BOARD_WEBHOOK_SECRET`); the signed path is tested, and `ORCA_BOARD_REQUIRE_WEBHOOK_SECRET=1` refuses every delivery while no secret is set.
- Playwright needs system Chromium dependencies; on Arch the browser suite needs the packages listed in the README known issues.
- A crash between worktree creation and recording `workspace_id` leaves a worktree the board adopts on restart (matched by its `KEY-SEQ-slug` name); a worktree under a different name still needs manual cleanup.
