/**
 * Starts the real board server in-process with the fake Orca adapter, seeds two
 * projects (one mapped to the fake repo, one deliberately unmapped), writes a
 * JSON state file for Playwright, prints the same JSON on stdout, then keeps
 * the server running until it is signalled.
 *
 * A second, test-only control server exposes the internals the browser cannot
 * reach (fake agent state, run rows, a server restart). It is never part of
 * the product: it lives in this file and is only reachable through the port
 * written to the state file.
 *
 *   ORCA_BOARD_FAKE=1 node web/e2e/seed.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const stateFile = process.env.ORCA_E2E_STATE_FILE ?? path.join(here, '.state.json')

process.env.ORCA_BOARD_FAKE = '1'
process.env.ORCA_BOARD_HOME ??= mkdtempSync(path.join(tmpdir(), 'orca-board-e2e-'))
// Fast polling so the acceptance scenarios do not have to wait for the
// production intervals (10 s / 30 s).
process.env.ORCA_BOARD_POLL_RUNNING_MS ??= '200'
process.env.ORCA_BOARD_POLL_BLOCKED_MS ??= '500'
const home = process.env.ORCA_BOARD_HOME

const { startServer } = await import('../../src/server/main.ts')
const { FakeOrcaAdapter } = await import('../../src/server/adapters/fake-orca.ts')

/** Whether the poller should believe the agent changed something. */
let changesDetected = true

interface Envelope<T> {
  ok: boolean
  data?: T
  error?: { code: string; message: string }
}

let running = await startServer({
  port: 0,
  host: '127.0.0.1',
  fake: true,
  checkChanges: async () => changesDetected
})
// The dispatcher/poller tick much faster than in production.
running.jobs.start(200, 200)

async function call<T>(method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${running.url}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${running.token}`,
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

interface SeedProject {
  id: string
  key: string
  name: string
  repoPath: string
}

interface SeedTask {
  id: string
  key?: string
  title: string
}

const otherRepo = path.join(home, 'other-repo')
const capRepo = path.join(home, 'cap-repo')
let demo: SeedProject
let other: SeedProject
let cap: SeedProject
let ui: SeedProject
let demoTask: SeedTask
let otherTask: SeedTask

try {
  demo = await call<SeedProject>('POST', '/api/projects', {
    key: 'DEMO',
    name: 'Demo Project',
    // The repository root, so the MCP server can infer the project from `cwd`.
    repoPath: process.cwd(),
    orcaRepoId: 'fake-repo',
    autoDispatch: true,
    concurrency: 2,
    defaultAgent: 'fake'
  })

  other = await call<SeedProject>('POST', '/api/projects', {
    key: 'OTHER',
    name: 'Other Project',
    // Outside the repository root on purpose: this project stays unmapped and
    // must refuse dispatch (acceptance scenario S11).
    repoPath: otherRepo,
    autoDispatch: true,
    concurrency: 1,
    defaultAgent: 'fake'
  })

  ui = await call<SeedProject>('POST', '/api/projects', {
    key: 'UI',
    name: 'UI Project',
    // Isolated project for the UI suite, so the acceptance scenarios cannot
    // fill up its columns.
    repoPath: path.join(home, 'ui-repo'),
    autoDispatch: false,
    defaultAgent: 'fake'
  })

  cap = await call<SeedProject>('POST', '/api/projects', {
    key: 'CAP',
    name: 'Concurrency Project',
    // Isolated project with concurrency 2 for the acceptance scenario S9.
    repoPath: capRepo,
    orcaRepoId: 'fake-repo',
    autoDispatch: true,
    concurrency: 2,
    defaultAgent: 'fake'
  })

  demoTask = await call<SeedTask>('POST', '/api/tasks', {
    project: demo.key,
    title: 'Seeded E2E task',
    description: 'Created by web/e2e/seed.ts',
    status: 'backlog',
    priority: 2,
    sourceKind: 'api'
  })

  otherTask = await call<SeedTask>('POST', '/api/tasks', {
    project: other.key,
    title: 'Unmapped project task',
    description: 'Created by web/e2e/seed.ts',
    status: 'backlog',
    priority: 2,
    sourceKind: 'api'
  })
} catch (error) {
  console.error(error)
  await running.close()
  process.exit(1)
}

// ---------------------------------------------------------------------------
// Test-only control server
// ---------------------------------------------------------------------------

const control = createServer((req: IncomingMessage, res: ServerResponse) => {
  void handleControl(req, res).catch((error) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: String(error) }))
  })
})

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

async function handleControl(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const body = req.method === 'POST' ? await readBody(req) : {}
  const send = (payload: unknown): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  if (url.pathname === '/control/runs') {
    const project = url.searchParams.get('project')
    send({ ok: true, data: running.store.listRuns(project ? { project } : {}) })
    return
  }

  if (url.pathname === '/control/agent-state') {
    const adapter = running.adapter as FakeOrcaAdapter
    const workspaceId = String(body.workspaceId ?? '')
    const state = String(body.state ?? '')
    adapter.setStateByWorkspace(workspaceId, state)
    send({ ok: true, data: { workspaceId, state } })
    return
  }

  if (url.pathname === '/control/check-changes') {
    changesDetected = Boolean(body.changes)
    send({ ok: true, data: { changes: changesDetected } })
    return
  }

  if (url.pathname === '/control/adapter') {
    const adapter = running.adapter as FakeOrcaAdapter
    send({
      ok: true,
      data: {
        createCalls: adapter.createCalls.length,
        workspaces: [...adapter.agents.values()].map((agent) => ({
          workspaceId: agent.worktreeId,
          handle: agent.orcaSessionId,
          state: agent.state
        }))
      }
    })
    return
  }

  if (url.pathname === '/control/restart') {
    const port = running.config.port
    // `force` drops the open SSE streams, otherwise the restart would wait
    // for the browser tabs to disconnect on their own.
    await running.close({ force: true })
    running = await startServer({
      port,
      host: '127.0.0.1',
      fake: true,
      checkChanges: async () => changesDetected
    })
    running.jobs.start(200, 200)
    // Wait until the new server answers.
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${running.url}/healthz`)
        if (response.ok) break
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    send({ ok: true, data: { url: running.url } })
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'unknown control route' }))
}

await new Promise<void>((resolve) => {
  control.listen(0, '127.0.0.1', () => resolve())
})
const controlPort = (control.address() as { port: number }).port
const controlUrl = `http://127.0.0.1:${controlPort}`

const state = {
  url: running.url,
  token: running.token,
  project: demo,
  task: demoTask,
  projects: { demo, other, cap, ui },
  tasks: { demo: demoTask, other: otherTask },
  controlUrl,
  home,
  pid: process.pid
}
writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`)
process.stdout.write(`${JSON.stringify(state)}\n`)

let stopping = false
const shutdown = async (): Promise<void> => {
  if (stopping) return
  stopping = true
  control.close()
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
