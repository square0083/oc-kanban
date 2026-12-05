/**
 * Starts the real board server in-process with the fake Orca adapter, seeds one
 * project and one task, writes a JSON state file for Playwright, prints the
 * same JSON on stdout, then keeps the server running until it is signalled.
 *
 *   ORCA_BOARD_FAKE=1 node web/e2e/seed.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const stateFile = process.env.ORCA_E2E_STATE_FILE ?? path.join(here, '.state.json')

process.env.ORCA_BOARD_FAKE = '1'
process.env.ORCA_BOARD_HOME ??= mkdtempSync(path.join(tmpdir(), 'orca-board-e2e-'))
const home = process.env.ORCA_BOARD_HOME

const { startServer } = await import('../../src/server/main.ts')

const running = await startServer({ port: 0, host: '127.0.0.1', fake: true })
const { url, token } = running

interface Envelope<T> {
  ok: boolean
  data?: T
  error?: { code: string; message: string }
}

async function call<T>(method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${url}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const payload = (await response.json()) as Envelope<T>
  if (!response.ok || payload.ok !== true) {
    throw new Error(
      `${method} ${route} failed: ${response.status} ${payload.error?.code ?? ''} ${payload.error?.message ?? ''}`
    )
  }
  return payload.data as T
}

try {
  const project = await call<{ id: string; key: string; name: string }>('POST', '/api/projects', {
    key: 'DEMO',
    name: 'Demo Project',
    repoPath: process.cwd(),
    autoDispatch: false
  })

  const task = await call<{ id: string; key?: string; title: string }>('POST', '/api/tasks', {
    project: project.key,
    title: 'Seeded E2E task',
    description: 'Created by web/e2e/seed.ts',
    status: 'backlog',
    priority: 2,
    sourceKind: 'api'
  })

  const state = { url, token, project, task, home, pid: process.pid }
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(state)}\n`)

  let stopping = false
  const shutdown = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    await running.close()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // best effort
    }
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
} catch (error) {
  console.error(error)
  await running.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // best effort
  }
  process.exit(1)
}
