# WEB — Playwright acceptance suite (S1–S14 in the browser)

Date: 2026-12-05
Runner: Playwright 1.65 (Chromium), `web/playwright.config.ts`
Command:

```bash
pnpm build:web            # the suite runs against the built UI
pnpm test:e2e             # playwright test --config web/playwright.config.ts
```

Raw output: [`playwright.txt`](playwright.txt) — **21 passed** (14 acceptance scenarios + 7 UI interactions).

## How the suite is wired

- `web/e2e/seed.ts` starts the **real** board server in-process with the fake
  Orca adapter (fast polling: 200 ms) and seeds four projects:
  `DEMO` (mapped, auto-dispatch), `OTHER` (deliberately unmapped), `CAP`
  (concurrency 2) and `UI` (isolated project for the interaction suite).
- The suite talks to the **real MCP server over stdio** (`src/mcp/index.ts`) for
  the agent scenarios, so the agent path is the production path and not a REST
  shortcut.
- A test-only control server (inside `seed.ts`, never part of the product)
  exposes what a browser cannot reach: the fake agent state, the run rows, the
  change detector and a server restart on the same port and database.
- Drags use a real pointer sequence (`pointerdown` → 12 px → move → release);
  the drop point decides whether the card lands before or after the card under
  the pointer.

## Scenario mapping

| ID  | Acceptance criterion                                           | Playwright test                                                                 | What it proves                                                                                                            |
| --- | -------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| S1  | agent creates a card, visible in the UI within 1 s, id `KEY-N` | `S1 an agent card shows up in the UI within 1s and carries a KEY id`            | The card is created through the MCP stdio server and the browser shows `DEMO-N` within one second                         |
| S2  | a human move reaches a second tab within 1 s                   | `S2 a human move reaches a second tab within 1s`                                | Two tabs, one drag, the second tab follows via SSE inside one second                                                      |
| S3  | moving to `doing` dispatches a worktree + agent within 30 s    | `S3 moving a card to doing dispatches a worktree and an agent`                  | The card shows a `running` run pill; the run has a workspace id and a worktree path                                       |
| S4  | agent callback → card in `review`, `result_source=agent`       | `S4 the agent callback finishes the run and moves the card to review`           | MCP comment + move to review; the card lands in review and the run is `completed`/`agent`                                 |
| S5  | poll fallback → card in `review`, `unverified`                 | `S5 the poller fallback moves the card to review and marks it unverified`       | The fake agent finishes without calling back; the poller moves the card and the `unverified` badge appears                |
| S6  | blocked agent → `attention` + keeps polling                    | `S6 a blocked agent raises attention and keeps polling`                         | The `attention` badge shows up and the run stays `blocked` with a future `nextPollAt`                                     |
| S7  | finished without changes → stays in `doing` + `attention`      | `S7 an agent that finishes without changes keeps the card in doing`             | The card does not reach review, the `attention` badge appears                                                             |
| S8  | repeated dispatch → exactly one run and one worktree           | `S8 a repeated dispatch creates exactly one run and one worktree`               | Two dispatch calls, one run row, one fake workspace                                                                       |
| S9  | concurrency cap: at most N running, the rest queued            | `S9 the project concurrency cap limits the running worktrees`                   | With `concurrency: 2` no more than two runs are active and the third stays queued                                         |
| S10 | projects stay isolated, `All` shows both with a badge          | `S10 projects stay isolated and the All view carries the project badge`         | The single-project view hides the other project's cards; `All` shows both with the project badge                          |
| S11 | unmapped project refuses dispatch with a repair hint           | `S11 an unmapped project refuses dispatch and explains how to fix it`           | `409 project_unmapped` from the API and the toast "not mapped to an Orca repo" in the UI                                  |
| S12 | restart keeps runs, reconnects the stream, no duplicates       | `S12 a restart keeps the runs, reconnects the stream and creates no duplicates` | The board restarts on the same port/database, every tab reconnects (`.connection-connected`) and one run per task remains |
| S13 | GitHub webhook is idempotent and does not loop                 | `S13 a repeated GitHub webhook creates one card and does not loop`              | Three `opened` deliveries create one card, three `closed` deliveries move it to `done`, no second card                    |
| S14 | missing/invalid token is rejected                              | `S14 the board rejects requests without a valid token`                          | `401` without a token and with a wrong token; a fresh browser context is asked for a token instead of showing the board   |

`S14` also covers the "non-loopback bind is refused" half of the criterion in the
node harness (`node scripts/verify.ts m0` → `S14`), because that behaviour is not
observable from a browser.

## UI interactions (not part of S1–S14)

`web/e2e/board.spec.ts`: board loads with the seeded card, creating a card
through the dialog, opening the drawer and adding a comment, the project
switcher, reordering a column by dragging, dragging onto a card of another
column and dragging onto an empty column.

## Defects the suite found

1. **Blocked agents were invisible in the UI.** The poller set `attention=true`
   but never published a `task.updated` event, so the card kept the stale
   "no attention" badge. Fixed in `src/server/jobs/poller.ts` (the blocked
   branch now publishes `run.updated` and `task.updated`).
2. **A restart hung on open event streams.** `server.close()` waits for the SSE
   connections to end, which never happens on their own. `RunningServer.close()`
   now accepts `{ force: true }` and drops the open connections.
3. **`startServer` could not be told how to detect changes.** The acceptance
   scenario "agent finished without changes" needs it; `StartOptions.checkChanges`
   was added for that.

## Known gaps

- The scenarios run against the fake Orca adapter; the real `orca` CLI path is
  covered by the L3 smoke test ([`../L3-real-orca.md`](../L3-real-orca.md)).
- The 1 s thresholds (S1, S2) are measured on loopback with a local SQLite
  database, so they are evidence rather than a guarantee.
