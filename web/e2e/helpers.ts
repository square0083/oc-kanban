import { spawn } from 'node:child_process'
import path from 'node:path'
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import type { E2EState } from './state.ts'

/**
 * Shared helpers for the Playwright suites:
 * - real pointer drag sequences for dnd-kit,
 * - a stdio client for the real MCP server (agent path),
 * - a client for the test-only control server,
 * - a REST helper that talks to the board with the bearer token.
 */

export interface ApiTask {
  id: string
  key?: string
  projectKey?: string
  title: string
  status: string
  position: number
  attention?: boolean
  unverified?: boolean
  run?: { state: string; resultSource?: string | null } | null
}

export interface ApiRun {
  id: string
  taskId: string
  projectId: string
  state: string
  agent: string
  workspaceId: string | null
  worktreePath: string | null
  branch: string | null
  resultSource: string | null
  nextPollAt: number | null
}

export async function api(
  request: APIRequestContext,
  state: E2EState,
  method: string,
  route: string,
  body?: unknown,
  token: string | null = state.token
): Promise<{ status: number; body: unknown }> {
  const response = await request.fetch(`${state.url}${route}`, {
    method,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    data: body === undefined ? undefined : JSON.stringify(body)
  })
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  return { status: response.status(), body: payload }
}

export async function createTask(
  request: APIRequestContext,
  state: E2EState,
  project: string,
  title: string,
  status = 'todo'
): Promise<ApiTask> {
  const response = await api(request, state, 'POST', '/api/tasks', {
    project,
    title,
    description: 'Created by the Playwright acceptance suite',
    status,
    priority: 2,
    sourceKind: 'api'
  })
  expect(response.status).toBe(201)
  return (response.body as { data: ApiTask }).data
}

export async function listTasks(
  request: APIRequestContext,
  state: E2EState,
  project?: string
): Promise<ApiTask[]> {
  const query = project ? `?project=${encodeURIComponent(project)}` : ''
  const response = await api(request, state, 'GET', `/api/tasks${query}`)
  expect(response.status).toBe(200)
  return (response.body as { data: ApiTask[] }).data
}

export async function listRuns(
  request: APIRequestContext,
  state: E2EState,
  project?: string
): Promise<ApiRun[]> {
  const query = project ? `?project=${encodeURIComponent(project)}` : ''
  const response = await api(request, state, 'GET', `/api/runs${query}`)
  expect(response.status).toBe(200)
  return (response.body as { data: ApiRun[] }).data
}

/** Calls the test-only control server that drives the fake Orca adapter. */
export async function control<T = unknown>(
  state: E2EState,
  route: string,
  body?: unknown
): Promise<T> {
  const response = await fetch(`${state.controlUrl}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const payload = (await response.json()) as { ok: boolean; data?: T; error?: string }
  if (!response.ok || payload.ok !== true) {
    throw new Error(`control ${route} failed: ${response.status} ${payload.error ?? ''}`)
  }
  return payload.data as T
}

/** Sets the state of the fake agent that belongs to a run. */
export async function setAgentState(
  state: E2EState,
  workspaceId: string,
  agentState: string
): Promise<void> {
  await control(state, '/control/agent-state', { workspaceId, state: agentState })
}

/** Controls whether the poller believes the agent changed anything. */
export async function setChangesDetected(state: E2EState, changes: boolean): Promise<void> {
  await control(state, '/control/check-changes', { changes })
}

/** Restarts the board server on the same port and database. */
export async function restartBoard(state: E2EState): Promise<void> {
  await control(state, '/control/restart')
}

/**
 * Cancels every active run of a project. The fake agents stay "working"
 * forever, so a test that needs the project's concurrency budget has to free
 * the slots first.
 */
export async function cancelActiveRuns(
  request: APIRequestContext,
  state: E2EState,
  project: string
): Promise<void> {
  const runs = await listRuns(request, state, project)
  for (const run of runs) {
    if (!['queued', 'dispatching', 'running', 'blocked'].includes(run.state)) continue
    await api(request, state, 'POST', `/api/runs/${run.id}/cancel`)
  }
}

export interface AdapterState {
  createCalls: number
  workspaces: Array<{ workspaceId: string; handle: string; state: string }>
}

export async function adapterState(state: E2EState): Promise<AdapterState> {
  return control<AdapterState>(state, '/control/adapter')
}

/**
 * Drags a card with a real pointer sequence. dnd-kit needs a `pointerdown`
 * followed by more than `distance` (6px) of movement before the drag starts,
 * and the drop position is decided by the pointer coordinates.
 */
export async function dragTo(
  page: Page,
  source: Locator,
  endX: number,
  endY: number
): Promise<void> {
  // The caller scrolls everything into view before measuring: scrolling here
  // would move the drop target away from the pointer coordinates.
  const from = await source.boundingBox()
  if (!from) throw new Error('card bounding box is unavailable')

  const startX = from.x + from.width / 2
  const startY = from.y + from.height / 2

  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX, startY + 12, { steps: 4 })
  await page.mouse.move(endX, endY, { steps: 15 })
  // Give dnd-kit a frame to register the last pointer position before the
  // button is released, otherwise the drop can resolve to a stale target.
  await page.waitForTimeout(150)
  await page.mouse.up()
}

/** Drops a card on the upper or lower half of the target card. */
export async function dragCard(
  page: Page,
  source: Locator,
  target: Locator,
  placement: 'before' | 'after'
): Promise<void> {
  // Both cards are scrolled into view before anything is measured.
  await source.scrollIntoViewIfNeeded()
  await target.scrollIntoViewIfNeeded()
  const to = await target.boundingBox()
  if (!to) throw new Error('card bounding box is unavailable')
  const endX = to.x + to.width / 2
  const endY = placement === 'after' ? to.y + to.height * 0.8 : to.y + to.height * 0.2
  await dragTo(page, source, endX, endY)
}

/** Drops a card on the background of a column (appends it to the end). */
export async function dragToColumn(page: Page, source: Locator, column: Locator): Promise<void> {
  const box = await column.boundingBox()
  if (!box) throw new Error('column bounding box is unavailable')
  await dragTo(page, source, box.x + box.width / 2, box.y + box.height - 14)
}

/** Index of a card inside its column, -1 when the card is not rendered. */
export async function cardIndex(column: Locator, testId: string): Promise<number> {
  return column.evaluate((node, wanted) => {
    const cards = Array.from(node.querySelectorAll('.card'))
    return cards.findIndex((card) => card.getAttribute('data-testid') === wanted)
  }, testId)
}

// ---------------------------------------------------------------------------
// MCP stdio client (the real agent path)
// ---------------------------------------------------------------------------

export interface McpResult {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
}

type JsonRpc = { id?: number; result?: unknown; error?: { message?: string } }

/**
 * Starts the real MCP server over stdio and calls one tool. This is the same
 * binary an agent uses, so the acceptance suite exercises the actual agent
 * path instead of a REST shortcut.
 */
export async function callMcpTool(
  state: E2EState,
  tool: string,
  args: Record<string, unknown>,
  cwd = process.cwd()
): Promise<McpResult> {
  const child = spawn(process.execPath, [path.resolve('src/mcp/index.ts')], {
    cwd,
    env: {
      ...process.env,
      ORCA_BOARD_URL: state.url,
      ORCA_BOARD_TOKEN: state.token,
      ORCA_BOARD_HOME: state.home
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let buffer = ''
  const waiters = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) {
        try {
          const message = JSON.parse(line) as JsonRpc
          if (message.id != null) {
            const waiter = waiters.get(message.id)
            if (waiter) {
              waiters.delete(message.id)
              if (message.error) waiter.reject(new Error(message.error.message ?? 'MCP error'))
              else waiter.resolve(message.result)
            }
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
      index = buffer.indexOf('\n')
    }
  })

  let nextId = 1
  const call = (method: string, params: unknown): Promise<unknown> => {
    const id = nextId++
    const promise = new Promise<unknown>((resolve, reject) => {
      waiters.set(id, { resolve, reject })
      setTimeout(() => {
        if (waiters.delete(id)) reject(new Error(`MCP request timed out: ${method}`))
      }, 10_000).unref()
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return promise
  }

  try {
    await call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'playwright-e2e', version: '0' }
    })
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
    )
    const result = (await call('tools/call', { name: tool, arguments: args })) as McpResult
    return result
  } finally {
    child.kill()
  }
}

/** Text payload of an MCP tool result. */
export function mcpText(result: McpResult): string {
  return result.content.map((entry) => entry.text ?? '').join('\n')
}
