// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Starts `orca-board open` in a terminal of a workspace and reports what happened. */
    'board.open': { output: { message: string } }
  }
}
