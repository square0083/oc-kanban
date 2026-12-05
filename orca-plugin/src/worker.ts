// The plugin's worker. Orca transpiles this file when it loads: no build step.
// It runs `orca-board open` through the host's terminal API instead of reaching
// the network or filesystem from the sandboxed panel.

import type { OrcaWorkerApi } from 'orca/worker'

const COMMAND = 'board.open'
const BOARD_COMMAND = 'orca-board open'

async function launch(orca: OrcaWorkerApi): Promise<string> {
  const context = await orca.host.workspace.readContext()
  let workspaceId = context?.workspaceId

  if (!workspaceId) {
    const { workspaces } = await orca.host.workspace.list()
    workspaceId = workspaces[0]?.id
  }

  if (!workspaceId) {
    return 'Orca Board: open a workspace first, then run this command again.'
  }

  const { terminalId } = await orca.host.terminal.create({
    workspaceId,
    title: 'Orca Board',
    command: BOARD_COMMAND
  })

  return `Orca Board: launched \`${BOARD_COMMAND}\` in terminal ${terminalId}.`
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.commands.register(COMMAND, async () => launch(orca))
  orca.panels.handle(COMMAND, async () => ({ message: await launch(orca) }))
}
