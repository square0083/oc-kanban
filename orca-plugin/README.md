# Orca Board plugin (optional)

This folder is an optional [Orca](https://github.com/stablyai/orca) plugin that glues the local
**Orca Board** into Orca. The board works without it: the CLI (`orca-board`) and MCP server
(`orca-board-mcp`) are the real integration points.

## What it registers

- **MCP server `orca-board`** — adds a stdio MCP server named `orca-board` that runs
  `orca-board-mcp`, so agents Orca launches can use the board's tools. The plugin manifest
  deliberately contains no board token: the MCP server reads the token and URL from
  `~/.orca-board/config.json` (or `ORCA_BOARD_TOKEN` / `ORCA_BOARD_URL`).
- **Command `board.open`** — "Orca Board: Open board" in the command palette.
- **Status bar item `board-open`** — a small **Board** button that runs the same command.
- **Panel `orca-board`** — a right-sidebar panel with an **Open board** button.

The command and panel use Orca's host API to open a terminal in the focused workspace and run
`orca-board open` there. The sandboxed panel never touches the network or filesystem itself. If no
workspace is focused, the worker falls back to the first workspace it can see.

Because the worker runs a terminal command, the plugin asks for the `workspace:read` and
`terminal:send` capabilities and needs approval when it is loaded.

## Prerequisites

The plugin runs the `orca-board` and `orca-board-mcp` executables from `PATH`. Install the package
globally, or link this checkout:

```sh
pnpm install
pnpm build          # writes dist/cli.js and dist/mcp.js
pnpm link --global  # or: npm install -g .
```

Then initialize and start the board once so its config exists:

```sh
orca-board init
orca-board start      # or `orca-board open`
```

The MCP server reads `~/.orca-board/config.json`. If you use a non-default location, set
`ORCA_BOARD_HOME`.

## Install the plugin

From this folder:

```sh
orca plugin validate .                 # offline manifest/file check
orca plugin dev load ./orca-plugin     # development folder (re-add --approve <fingerprint> when asked)
```

Or install a copy:

```sh
orca plugin install ./orca-plugin       # add --approve <fingerprint> when asked
orca plugin enable orca-board           # if it is not enabled automatically
```

The plugin id is `orca-board`. A folder install is published as `local` by Orca.

## Develop

```sh
orca plugin types .        # writes .orca/types (when the Orca app resources are available)
orca plugin validate .
orca plugin test .         # runs src/panel.test.tsx with orca/testing
orca plugin dev watch .    # load, stream logs and reloads; Ctrl-C unloads
```

Orca transpiles `src/panel.tsx` and `src/worker.ts` when they load, so there is no build step for
the plugin itself. The panel/worker contract lives in `src/protocol.ts`.

## Layout

```text
orca-plugin.json      manifest: MCP server, command, status bar item, panel, worker
src/worker.ts         command handler -> host.terminal.create({ command: 'orca-board open' })
src/panel.tsx         sidebar panel (plugin.request -> worker)
src/protocol.ts       typed panel <-> worker request contract
src/panel.test.tsx    node:test check run by `orca plugin test`
```
