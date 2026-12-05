import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stateFile, type E2EState } from './state.ts'

const here = path.dirname(fileURLToPath(import.meta.url))

function readState(): E2EState | null {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')) as E2EState
  } catch {
    return null
  }
}

async function waitForState(
  child: ChildProcess,
  stderr: () => string,
  timeoutMs = 30_000
): Promise<E2EState | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`seed process exited with ${child.exitCode}\n${stderr()}`)
    }
    if (existsSync(stateFile)) {
      const state = readState()
      if (state?.url && state.token) return state
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${stateFile}\n${stderr()}`)
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const webDist = path.resolve(here, '../dist/index.html')
  if (!existsSync(webDist)) {
    throw new Error(
      `web build not found at ${webDist}; run "pnpm exec vite build --config web/vite.config.ts" first`
    )
  }
  rmSync(stateFile, { force: true })
  let stderr = ''
  const child = spawn(process.execPath, [path.join(here, 'seed.ts')], {
    env: {
      ...process.env,
      ORCA_BOARD_FAKE: '1',
      ORCA_E2E_STATE_FILE: stateFile
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })

  let state: E2EState
  try {
    state = (await waitForState(child, () => stderr)) as E2EState
  } catch (error) {
    child.kill('SIGKILL')
    const partial = readState()
    if (partial?.home) rmSync(partial.home, { recursive: true, force: true })
    rmSync(stateFile, { force: true })
    throw error
  }

  return async () => {
    const finalState = readState() ?? state
    if (finalState?.pid) {
      try {
        process.kill(finalState.pid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
        resolve()
      }, 5_000)
      if (child.exitCode !== null) {
        clearTimeout(timer)
        resolve()
        return
      }
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    if (finalState?.home) rmSync(finalState.home, { recursive: true, force: true })
    rmSync(stateFile, { force: true })
  }
}
