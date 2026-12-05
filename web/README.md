# Orca Board web UI

React 19 + Vite SPA for the Orca Board. It talks to the Hono API in `src/server`
with a bearer token. The token can be supplied once via `/?token=...`; it is then
stored in `localStorage`.

## Layout

- `src/App.tsx` — shell, project switcher, filters, query/SSE wiring.
- `src/components/Board.tsx` — columns, drag-and-drop, task cards.
- `src/components/TaskDrawer.tsx` — task detail, moves, dispatch, comments.
- `src/components/NewTaskDialog.tsx` — create task form.
- `src/api.ts` — bearer-token fetch helper and SSE client.
- `e2e/` — Playwright suites plus the seeding helper:
  - `board.spec.ts` — UI interactions (loading, creating a card, drawer and
    comment, project switcher, drag and drop).
  - `acceptance.spec.ts` — the acceptance scenarios **S1-S14** driven through a
    real browser, including the agent path over the real MCP stdio server.
  - `helpers.ts` — drag helpers, REST client, MCP stdio client, control client.
  - `seed.ts` — boots the real server with the fake Orca adapter and exposes a
    test-only control server (fake agent state, runs, restart).

## Develop

Run the API and the Vite dev server in separate terminals:

```sh
pnpm dev
pnpm dev:web
```

Vite proxies `/api` and `/healthz` to `http://127.0.0.1:4317` by default. Set
`ORCA_BOARD_URL` to point at a different board.

## Build and typecheck

From the repo root:

```sh
pnpm exec tsc --noEmit
pnpm exec vite build --config web/vite.config.ts
```

The build writes `web/dist/index.html`; the server serves that directory.

## E2E tests

Build the SPA first (the suite serves the built assets), then run Playwright:

```sh
pnpm exec vite build --config web/vite.config.ts
pnpm exec playwright test --config web/playwright.config.ts
```

`e2e/global-setup.ts` starts `e2e/seed.ts`, which boots the real server
in-process with the fake Orca adapter on a random loopback port and a temporary
`ORCA_BOARD_HOME`. It creates four projects (`DEMO` mapped with auto-dispatch,
`OTHER` deliberately unmapped, `CAP` with concurrency 2, `UI` for the
interaction suite) plus seeded tasks, writes the connection details to
`e2e/.state.json`, and keeps the server running for the suite. Teardown stops the
server and removes the temporary home.

`e2e/acceptance.spec.ts` implements the acceptance boundaries:

| Scenario | Checked in the browser                                              |
| -------- | ------------------------------------------------------------------- |
| S1       | A card created through the MCP stdio server is visible within 1 s   |
| S2       | A drag in one tab reaches a second tab within 1 s                   |
| S3       | Moving to `doing` shows a running run with a workspace              |
| S4       | The agent callback moves the card to review, the run ends `agent`   |
| S5       | The poller fallback moves the card to review with `unverified`      |
| S6       | A blocked agent shows the `attention` badge and keeps polling       |
| S7       | Finishing without changes keeps the card in `doing` with attention  |
| S8       | A repeated dispatch creates one run and one worktree                |
| S9       | `concurrency: 2` never runs more than two worktrees                 |
| S10      | Projects stay isolated, `All` shows both with a project badge       |
| S11      | An unmapped project refuses dispatch and explains the fix           |
| S12      | A restart keeps the runs, reconnects the tabs, creates no duplicate |
| S13      | Repeated GitHub webhooks create one card and do not loop            |
| S14      | Missing or wrong tokens are rejected, the UI asks for a token       |

The mapping and the recorded run are archived in
[`../acceptance/WEB/README.md`](../acceptance/WEB/README.md).

If Chromium cannot launch, install the browser and its system dependencies:

```sh
pnpm exec playwright install chromium
pnpm exec playwright install-deps chromium
```

Minimal containers may also need fontconfig/fonts; without them Chromium can
crash while rendering text.
