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
- `e2e/` — Playwright suite plus a seeding helper.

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
`ORCA_BOARD_HOME`. It creates one project (`DEMO`) and one task, writes the
connection details to `e2e/.state.json`, and keeps the server running for the
suite. Teardown stops the server and removes the temporary home.

The suite covers: loading projects/tasks, creating a task through the UI,
opening a task drawer and adding a comment, and switching between **All** and a
single project.

If Chromium cannot launch, install the browser and its system dependencies:

```sh
pnpm exec playwright install chromium
pnpm exec playwright install-deps chromium
```

Minimal containers may also need fontconfig/fonts; without them Chromium can
crash while rendering text.
