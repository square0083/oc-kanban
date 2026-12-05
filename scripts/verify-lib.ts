import { serve } from '@hono/node-server'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApp, type AppDeps } from '../src/server/app.ts'
import { openStore, type BoardStore } from '../src/server/db.ts'
import { EventBus } from '../src/server/events.ts'
import { FakeOrcaAdapter } from '../src/server/adapters/fake-orca.ts'
import { Dispatcher } from '../src/server/jobs/dispatcher.ts'
import { Poller, type ChangeChecker } from '../src/server/jobs/poller.ts'
import { Jobs } from '../src/server/jobs/index.ts'
import { linkPullRequest } from '../src/server/jobs/pr.ts'
import { syncIssueState } from '../src/server/jobs/github-sync.ts'
import { defaultConfig, type BoardConfig } from '../src/server/config.ts'
import type { Project, Run, Task } from '../src/core/types.ts'

export interface HarnessOptions {
  dbPath?: string
  token?: string
  pollRunningMs?: number
  pollBlockedMs?: number
  pollErrorMs?: number
  checkChanges?: ChangeChecker
  adapter?: FakeOrcaAdapter
  maxRunMinutes?: number
  webhookSecret?: string | null
  /** Refuse every GitHub webhook delivery while no secret is configured. */
  requireWebhookSecret?: boolean
  /** Board-wide hard cap on the active runs of a project. */
  maxActiveRuns?: number | null
}

export interface Harness {
  url: string
  token: string
  config: BoardConfig
  store: BoardStore
  bus: EventBus
  adapter: FakeOrcaAdapter
  dispatcher: Dispatcher
  poller: Poller
  jobs: Jobs
  dir: string
  api: <T = unknown>(
    method: string,
    pathname: string,
    body?: unknown,
    token?: string | null
  ) => Promise<{ status: number; body: T }>
  waitFor: <T>(
    fn: () => T | Promise<T>,
    timeoutMs?: number,
    label?: string
  ) => Promise<NonNullable<T>>
  close: () => Promise<void>
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = options.dbPath
    ? path.dirname(options.dbPath)
    : mkdtempSync(path.join(tmpdir(), 'orca-board-verify-'))
  const dbPath = options.dbPath ?? path.join(dir, 'board.db')
  const token = options.token ?? 'test-token-0123456789abcdef'
  const config: BoardConfig = {
    ...defaultConfig(),
    host: '127.0.0.1',
    port: 0,
    dbPath,
    token,
    webDist: '',
    orcaCli: 'orca',
    webhookSecret: options.webhookSecret ?? null,
    requireWebhookSecret: options.requireWebhookSecret ?? false,
    maxActiveRuns: options.maxActiveRuns ?? null
  }
  const store = openStore(dbPath, { maxActiveRuns: config.maxActiveRuns })
  const bus = new EventBus()
  const adapter =
    options.adapter ??
    new FakeOrcaAdapter({
      repos: [{ id: 'fake-repo', path: dir, displayName: 'sandbox', kind: 'git' }]
    })
  const dispatcher = new Dispatcher({ store, adapter, bus, pollRunningMs: 10 })
  const poller = new Poller({
    store,
    adapter,
    bus,
    pollRunningMs: options.pollRunningMs ?? 10,
    pollBlockedMs: options.pollBlockedMs ?? 10,
    pollErrorMs: options.pollErrorMs ?? 10,
    maxRunMinutes: options.maxRunMinutes ?? 60,
    checkChanges: options.checkChanges
  })
  const jobs = new Jobs(dispatcher, poller)
  const deps: AppDeps = { config, store, bus, adapter, jobs, webDist: '' }
  const app = createApp(deps)
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const instance = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
      resolve(instance)
    )
    instance.on('error', reject)
  })
  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : 0
  const url = `http://127.0.0.1:${port}`

  const api: Harness['api'] = async (method, pathname, body, overrideToken) => {
    const useToken = overrideToken === undefined ? token : overrideToken
    const response = await fetch(`${url}${pathname}`, {
      method,
      headers: {
        ...(useToken ? { authorization: `Bearer ${useToken}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const text = await response.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed as never }
  }

  const waitFor = async <T>(
    fn: () => T | Promise<T>,
    timeoutMs = 5000,
    label = 'condition'
  ): Promise<NonNullable<T>> => {
    const deadline = Date.now() + timeoutMs
    let lastError: unknown = null
    while (Date.now() < deadline) {
      try {
        const value = await fn()
        if (value) return value as NonNullable<T>
      } catch (error) {
        lastError = error
      }
      await sleep(20)
    }
    throw new Error(`timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`)
  }

  return {
    url,
    token,
    config,
    store,
    bus,
    adapter,
    dispatcher,
    poller,
    jobs,
    dir,
    api,
    waitFor,
    close: async () => {
      jobs.stop()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
      if (!options.dbPath) rmSync(dir, { recursive: true, force: true })
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface CheckResult {
  id: string
  name: string
  ok: boolean
  detail: string
  ms: number
}

export interface VerificationReport {
  ok: boolean
  milestone: string
  scenarios: string[]
  checks: CheckResult[]
  startedAt: number
  finishedAt: number
}

type CheckFn = (h: Harness) => Promise<string>

interface CheckDef {
  id: string
  name: string
  run: CheckFn
}

async function createProject(
  h: Harness,
  overrides: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const response = await h.api('POST', '/api/projects', {
    key: 'PAY',
    name: 'payments',
    repoPath: h.dir,
    orcaRepoId: 'fake-repo',
    defaultAgent: 'fake',
    concurrency: 2,
    autoDispatch: true,
    ...overrides
  })
  if (response.status !== 201)
    throw new Error(`create project failed: ${JSON.stringify(response.body)}`)
  return (response.body as unknown as { data: Record<string, unknown> }).data
}

async function createTask(
  h: Harness,
  project: string,
  overrides: Record<string, unknown> = {}
): Promise<Task> {
  const response = await h.api('POST', '/api/tasks', {
    project,
    title: 'Demo task',
    description: 'Verify the board',
    status: 'todo',
    priority: 2,
    sourceKind: 'agent',
    ...overrides
  })
  if (response.status !== 201)
    throw new Error(`create task failed: ${JSON.stringify(response.body)}`)
  return (response.body as unknown as { data: Task }).data
}

const checks: Record<string, CheckDef> = {
  health: {
    id: 'health',
    name: 'healthz reports the board',
    run: async (h) => {
      const response = await h.api('GET', '/healthz')
      if (response.status !== 200) throw new Error(`status ${response.status}`)
      return 'healthz ok'
    }
  },
  S1: {
    id: 'S1',
    name: 'agent creates a card that is immediately visible with KEY-1',
    run: async (h) => {
      await createProject(h, { key: 'AGT' })
      const started = Date.now()
      const task = await createTask(h, 'AGT', { title: 'Agent card', sourceKind: 'agent' })
      const elapsed = Date.now() - started
      if (task.key !== 'AGT-1') throw new Error(`expected AGT-1, got ${task.key}`)
      const listed = await h.api<Task[]>('GET', '/api/tasks?project=AGT')
      const items =
        (listed.body as unknown as { data: Task[] }).data ?? (listed.body as unknown as Task[])
      if (!Array.isArray(items) || !items.some((item) => item.key === 'AGT-1')) {
        throw new Error('task missing from list')
      }
      if (elapsed > 1000) throw new Error(`took ${elapsed}ms (>1000ms)`)
      return `AGT-1 visible in ${elapsed}ms`
    }
  },
  S2: {
    id: 'S2',
    name: 'human move is visible to a second client in under 1s',
    run: async (h) => {
      await createProject(h, { key: 'HUM' })
      const task = await createTask(h, 'HUM', {
        title: 'Human card',
        sourceKind: 'ui',
        status: 'backlog'
      })
      const started = Date.now()
      const moved = await h.api('POST', `/api/tasks/${task.key}/move`, { status: 'todo' })
      if (moved.status !== 200) throw new Error(`move failed: ${moved.status}`)
      const second = await h.api<Task[]>('GET', '/api/tasks?project=HUM')
      const data = (second.body as unknown as { data: Task[] }).data
      const found = data.find((item) => item.key === task.key)
      const elapsed = Date.now() - started
      if (found?.status !== 'todo') throw new Error(`expected todo, got ${found?.status}`)
      if (elapsed > 1000) throw new Error(`took ${elapsed}ms (>1000ms)`)
      return `second client saw todo in ${elapsed}ms`
    }
  },
  S3: {
    id: 'S3',
    name: 'moving to doing dispatches a worktree and agent within 30s',
    run: async (h) => {
      await createProject(h, { key: 'DSP' })
      const task = await createTask(h, 'DSP', { title: 'Dispatch me', status: 'backlog' })
      const started = Date.now()
      const moved = await h.api('POST', `/api/tasks/${task.key}/move`, { status: 'doing' })
      if (moved.status !== 200) throw new Error(`move failed: ${JSON.stringify(moved.body)}`)
      const run = await h.waitFor(
        () => {
          const runs = h.store.listRuns({ project: 'DSP' })
          return runs.find((item) => item.state === 'running')
        },
        30_000,
        'running run'
      )
      const elapsed = Date.now() - started
      if (h.adapter.createCalls.length !== 1)
        throw new Error(`expected 1 create call, got ${h.adapter.createCalls.length}`)
      if (!run.workspaceId) throw new Error('run has no workspace id')
      return `worktree ${run.workspaceId.split('::')[1] ?? run.workspaceId} in ${elapsed}ms`
    }
  },
  S4: {
    id: 'S4',
    name: 'agent callback completes the run with result_source=agent',
    run: async (h) => {
      await createProject(h, { key: 'CBK' })
      const task = await createTask(h, 'CBK', { title: 'Callback', status: 'doing' })
      await h.waitFor(() => h.store.getActiveRun(task.id), 5000, 'active run')
      await h.api('POST', `/api/tasks/${task.key}/comments`, {
        body: 'Implemented and pushed a PR',
        authorKind: 'agent',
        authorRef: 'fake-agent'
      })
      const moved = await h.api('POST', `/api/tasks/${task.key}/move`, { status: 'review' })
      if (moved.status !== 200) throw new Error(`move failed: ${JSON.stringify(moved.body)}`)
      const runs = h.store.listRuns({ project: 'CBK' })
      const completed = runs.find((run) => run.state === 'completed')
      if (!completed) throw new Error('no completed run')
      if (completed.resultSource !== 'agent')
        throw new Error(`resultSource=${completed.resultSource}`)
      return `run ${completed.id.slice(0, 8)} completed by agent`
    }
  },
  S5: {
    id: 'S5',
    name: 'poller falls back to review and marks the card unverified',
    run: async (h) => {
      await createProject(h, { key: 'POL' })
      const task = await createTask(h, 'POL', { title: 'Poll fallback', status: 'doing' })
      const run = await h.waitFor(() => h.store.getActiveRun(task.id), 5000, 'active run')
      h.adapter.setStateByWorkspace(run.workspaceId!, 'done')
      h.store.updateRun(run.id, { nextPollAt: 0 })
      await h.poller.tick()
      const updated = h.store.requireTask(task.id)
      if (updated.status !== 'review') throw new Error(`status=${updated.status}`)
      if (!updated.unverified) throw new Error('expected unverified=true')
      const completed = h.store
        .listRuns({ project: 'POL' })
        .find((item) => item.state === 'completed')
      if (completed?.resultSource !== 'poll')
        throw new Error(`resultSource=${completed?.resultSource}`)
      return 'poll inferred review, unverified=true'
    }
  },
  S6: {
    id: 'S6',
    name: 'blocked agent raises attention and keeps polling',
    run: async (h) => {
      await createProject(h, { key: 'BLK' })
      const task = await createTask(h, 'BLK', { title: 'Blocked', status: 'doing' })
      const run = await h.waitFor(() => h.store.getActiveRun(task.id), 5000, 'active run')
      h.adapter.setStateByWorkspace(run.workspaceId!, 'blocked')
      h.store.updateRun(run.id, { nextPollAt: 0 })
      await h.poller.tick()
      const updated = h.store.requireTask(task.id)
      if (!updated.attention) throw new Error('expected attention=true')
      const blocked = h.store.getRun(run.id)
      if (blocked?.state !== 'blocked') throw new Error(`run state=${blocked?.state}`)
      if (!blocked.nextPollAt) throw new Error('blocked run has no next poll')
      return 'attention set, run still polling'
    }
  },
  S7: {
    id: 'S7',
    name: 'agent finishing without changes stays in doing with attention',
    run: async (h) => {
      await createProject(h, { key: 'NOC' })
      const task = await createTask(h, 'NOC', { title: 'No changes', status: 'doing' })
      const run = await h.waitFor(() => h.store.getActiveRun(task.id), 5000, 'active run')
      h.adapter.setStateByWorkspace(run.workspaceId!, 'done')
      h.store.updateRun(run.id, { nextPollAt: 0 })
      await h.poller.tick()
      const updated = h.store.requireTask(task.id)
      if (updated.status !== 'doing') throw new Error(`status=${updated.status}`)
      if (!updated.attention) throw new Error('expected attention=true')
      return 'stayed in doing, attention raised'
    }
    // This check needs a harness with checkChanges that returns false.
  },
  S8: {
    id: 'S8',
    name: 'repeated dispatch creates exactly one active run and one worktree',
    run: async (h) => {
      await createProject(h, { key: 'IDM' })
      const task = await createTask(h, 'IDM', { title: 'Idempotent', status: 'todo' })
      const first = await h.api('POST', `/api/tasks/${task.key}/dispatch`, {})
      const second = await h.api('POST', `/api/tasks/${task.key}/dispatch`, {})
      if (first.status !== 201) throw new Error(`first dispatch ${first.status}`)
      const firstRun = (first.body as unknown as { data: Run }).data
      const secondRun = (second.body as unknown as { data: Run }).data
      if (firstRun.id !== secondRun.id) throw new Error('second dispatch created a new run')
      await h.waitFor(
        () => h.store.listRuns({ project: 'IDM' }).find((run) => run.state === 'running'),
        5000,
        'running'
      )
      await sleep(50)
      if (h.adapter.createCalls.length !== 1)
        throw new Error(`create calls=${h.adapter.createCalls.length}`)
      return 'one run, one worktree'
    }
  },
  S9: {
    id: 'S9',
    name: 'project concurrency caps running worktrees and queues the rest',
    run: async (h) => {
      await createProject(h, { key: 'CON', concurrency: 2 })
      const tasks: Task[] = []
      for (let i = 1; i <= 3; i += 1) {
        tasks.push(await createTask(h, 'CON', { title: `Concurrent ${i}`, status: 'todo' }))
      }
      for (const task of tasks) {
        const response = await h.api('POST', `/api/tasks/${task.key}/dispatch`, {})
        if (response.status !== 201)
          throw new Error(`dispatch ${task.key} failed: ${response.status}`)
      }
      await h.waitFor(
        () =>
          h.store.listRuns({ project: 'CON' }).filter((run) => run.state === 'running').length ===
          2,
        5000,
        'two running runs'
      )
      await sleep(100)
      const runs = h.store.listRuns({ project: 'CON' })
      const running = runs.filter((run) => run.state === 'running')
      const queued = runs.filter((run) => run.state === 'queued')
      if (running.length !== 2) throw new Error(`running=${running.length}`)
      if (queued.length !== 1) throw new Error(`queued=${queued.length}`)
      if (h.adapter.createCalls.length !== 2)
        throw new Error(`create calls=${h.adapter.createCalls.length}`)
      return '2 running, 1 queued'
    }
  },
  S10: {
    id: 'S10',
    name: 'projects stay isolated while the aggregate view includes both',
    run: async (h) => {
      await createProject(h, { key: 'AAA', name: 'alpha' })
      await createProject(h, { key: 'BBB', name: 'beta' })
      const a = await createTask(h, 'AAA', { title: 'Alpha card' })
      const b = await createTask(h, 'BBB', { title: 'Beta card' })
      if (a.key !== 'AAA-1' || b.key !== 'BBB-1') throw new Error(`keys ${a.key}/${b.key}`)
      const onlyA = await h.api<Task[]>('GET', '/api/tasks?project=AAA')
      const dataA = (onlyA.body as unknown as { data: Task[] }).data
      if (dataA.length !== 1 || dataA[0]?.projectId !== a.projectId)
        throw new Error('AAA board leaked')
      const all = await h.api<Task[]>('GET', '/api/tasks')
      const dataAll = (all.body as unknown as { data: Task[] }).data
      if (
        !dataAll.some((task) => task.projectKey === 'AAA') ||
        !dataAll.some((task) => task.projectKey === 'BBB')
      ) {
        throw new Error('aggregate view missing a project')
      }
      return 'AAA-1 and BBB-1 isolated, aggregate has both'
    }
  },
  S11: {
    id: 'S11',
    name: 'unmapped project refuses dispatch with a repair hint',
    run: async (h) => {
      await createProject(h, { key: 'UMP', orcaRepoId: null })
      const task = await createTask(h, 'UMP', { title: 'Unmapped', status: 'todo' })
      const response = await h.api('POST', `/api/tasks/${task.key}/dispatch`, {})
      if (response.status !== 409) throw new Error(`status=${response.status}`)
      const body = response.body as unknown as { error?: { code?: string; data?: unknown } }
      if (body.error?.code !== 'project_unmapped') throw new Error(`code=${body.error?.code}`)
      return 'dispatch rejected with project_unmapped'
    }
  },
  S12: {
    id: 'S12',
    name: 'restart keeps runs and resumes polling without duplicates',
    run: async (h) => {
      const dbPath = path.join(h.dir, 'restart.db')
      const first = await startHarness({ dbPath, checkChanges: async () => true })
      let run: Run
      try {
        await createProject(first, { key: 'RST' })
        const task = await createTask(first, 'RST', { title: 'Restart me', status: 'doing' })
        run = await first.waitFor(() => first.store.getActiveRun(task.id), 5000, 'active run')
      } finally {
        await first.close()
      }
      const second = await startHarness({ dbPath, checkChanges: async () => true })
      try {
        const restored = second.store.getRun(run.id)
        if (!restored || restored.state !== 'running')
          throw new Error(`restored state=${restored?.state}`)
        second.adapter.agents.set(run.agentHandle!, {
          orcaSessionId: run.agentHandle!,
          kind: 'terminal',
          agent: 'fake',
          state: 'done',
          worktreeId: run.workspaceId!,
          workspace: 'restart',
          hostId: 'local',
          paneKey: null,
          title: null
        })
        second.store.updateRun(run.id, { nextPollAt: 0 })
        await second.poller.tick()
        const task = second.store.requireTask(run.taskId)
        if (task.status !== 'review') throw new Error(`status after restart=${task.status}`)
        const runs = second.store.listRuns({ project: 'RST' })
        if (runs.length !== 1) throw new Error(`duplicate runs after restart: ${runs.length}`)
        return 'run persisted, polling resumed, no duplicate'
      } finally {
        await second.close()
        rmSync(dbPath, { force: true })
        rmSync(`${dbPath}-wal`, { force: true })
        rmSync(`${dbPath}-shm`, { force: true })
      }
    }
  },
  S13: {
    id: 'S13',
    name: 'GitHub webhooks are idempotent and do not loop',
    run: async (h) => {
      const repoPath = path.join(h.dir, 'loop-repo')
      await createProject(h, { key: 'GH', name: 'loop-repo', repoPath })
      const payload = {
        action: 'opened',
        issue: {
          number: 7,
          title: 'Webhook issue',
          body: 'from github',
          state: 'open',
          html_url: 'https://example.test/issues/7',
          labels: [{ name: 'bug' }]
        },
        repository: { name: 'loop-repo', full_name: 'acme/loop-repo' }
      }
      const post = async (body: unknown): Promise<number> => {
        const response = await fetch(`${h.url}/api/webhooks/github`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-github-event': 'issues' },
          body: JSON.stringify(body)
        })
        return response.status
      }
      for (let i = 0; i < 3; i += 1) {
        const status = await post(payload)
        if (status !== 202) throw new Error(`webhook status=${status}`)
      }
      let tasks = h.store.listTasks({ project: 'GH' })
      if (tasks.length !== 1) throw new Error(`expected 1 task, got ${tasks.length}`)
      const closed = { ...payload, action: 'closed', issue: { ...payload.issue, state: 'closed' } }
      for (let i = 0; i < 3; i += 1) {
        await post(closed)
      }
      tasks = h.store.listTasks({ project: 'GH' })
      if (tasks.length !== 1) throw new Error(`expected 1 task after close, got ${tasks.length}`)
      if (tasks[0]?.status !== 'done') throw new Error(`status=${tasks[0]?.status}`)
      return 'one task, no loop'
    }
  },
  S14: {
    id: 'S14',
    name: 'auth rejects missing tokens and non-loopback binds',
    run: async (h) => {
      const unauthorized = await h.api('GET', '/api/projects', undefined, null)
      if (unauthorized.status !== 401) throw new Error(`expected 401, got ${unauthorized.status}`)
      const wrong = await h.api('GET', '/api/projects', undefined, 'wrong-token')
      if (wrong.status !== 401) throw new Error(`expected 401 for wrong token, got ${wrong.status}`)
      const tempHome = mkdtempSync(path.join(tmpdir(), 'orca-board-bind-'))
      const previousHome = process.env.ORCA_BOARD_HOME
      process.env.ORCA_BOARD_HOME = tempHome
      try {
        const { startServer } = await import('../src/server/main.ts')
        let rejected = false
        try {
          const server = await startServer({
            host: '0.0.0.0',
            port: 0,
            dbPath: path.join(tempHome, 'bind.db')
          })
          await server.close()
        } catch {
          rejected = true
        }
        if (!rejected) throw new Error('non-loopback bind was not rejected')
      } finally {
        if (previousHome === undefined) delete process.env.ORCA_BOARD_HOME
        else process.env.ORCA_BOARD_HOME = previousHome
        rmSync(tempHome, { recursive: true, force: true })
      }
      return '401 without a valid token, non-loopback bind rejected'
    }
  }
}

export async function runScenario(
  id: string,
  options: { checkChanges?: ChangeChecker } = {}
): Promise<CheckResult> {
  const def = checks[id]
  if (!def) throw new Error(`unknown scenario: ${id}`)
  const harness = await startHarness({
    checkChanges: id === 'S7' ? async () => false : (options.checkChanges ?? (async () => true))
  })
  const started = Date.now()
  try {
    const detail = await def.run(harness)
    return { id, name: def.name, ok: true, detail, ms: Date.now() - started }
  } catch (error) {
    return {
      id,
      name: def.name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      ms: Date.now() - started
    }
  } finally {
    await harness.close()
  }
}

interface MilestoneDef {
  scenarios: string[]
  extra?: CheckDef[]
}

const milestoneDefs: Record<string, MilestoneDef> = {
  m0: {
    scenarios: [],
    extra: [
      checks.health!,
      {
        id: 'm0.keys',
        name: 'two projects get independent KEY-1 ids and can move cards',
        run: async (h) => {
          await createProject(h, { key: 'PAY', name: 'payments' })
          await createProject(h, { key: 'API', name: 'api' })
          const pay = await createTask(h, 'PAY', { title: 'Pay task' })
          const api = await createTask(h, 'API', { title: 'Api task' })
          if (pay.key !== 'PAY-1' || api.key !== 'API-1')
            throw new Error(`keys ${pay.key}/${api.key}`)
          const moved = await h.api('POST', '/api/tasks/PAY-1/move', { status: 'doing' })
          if (moved.status !== 200) throw new Error(`move failed ${moved.status}`)
          return 'PAY-1 and API-1 created, PAY-1 moved'
        }
      },
      {
        id: 'm0.sync',
        name: 'project sync maps the repo from orca repo list',
        run: async (h) => {
          await createProject(h, { key: 'SYN', orcaRepoId: null, repoPath: h.dir })
          const response = await h.api('POST', '/api/projects/SYN/sync', {})
          const body = response.body as unknown as { data?: { synced?: boolean; repoId?: string } }
          if (!body.data?.synced) throw new Error(`sync failed: ${JSON.stringify(body)}`)
          if (body.data.repoId !== 'fake-repo') throw new Error(`repo=${body.data.repoId}`)
          return 'mapped to fake-repo'
        }
      },
      {
        id: 'm0.migrations',
        name: 'schema migrations roll down and up again on a scratch database',
        run: async () => {
          const { currentVersion, migrateDown, migrateUp, SCHEMA_VERSION } =
            await import('../src/server/migrations.ts')
          // A scratch database keeps the harness data intact: the rollback
          // drops every table, which is exactly what the down path means.
          const dir = mkdtempSync(path.join(tmpdir(), 'orca-board-migrate-'))
          try {
            const store = openStore(path.join(dir, 'board.db'))
            try {
              const version = currentVersion(store.db)
              if (version !== SCHEMA_VERSION) throw new Error(`version=${version}`)
              const down = migrateDown(store.db, 0)
              if (down !== 0) throw new Error(`down=${down}`)
              const tables = (
                store.db
                  .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                  .all() as Array<{ name: string }>
              ).map((row) => row.name)
              if (tables.includes('tasks'))
                throw new Error(`tables survived the rollback: ${tables}`)
              const up = migrateUp(store.db)
              if (up !== SCHEMA_VERSION) throw new Error(`up=${up}`)
              const columns = (
                store.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
              ).map((row) => row.name)
              if (!columns.includes('pr_url')) throw new Error('pr_url column missing after up')
              const projectColumns = (
                store.db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
              ).map((row) => row.name)
              if (!projectColumns.includes('max_active_runs')) {
                throw new Error('max_active_runs column missing after up')
              }
              return `schema v${SCHEMA_VERSION}, rolled back and upgraded again`
            } finally {
              store.close()
            }
          } finally {
            rmSync(dir, { recursive: true, force: true })
          }
        }
      },
      {
        id: 'm0.doctor',
        name: 'doctor reports the local environment',
        run: async (h) => {
          const response = await h.api('GET', '/api/doctor')
          const body = response.body as unknown as { data?: { ok?: boolean; checks?: unknown[] } }
          if (!body.data?.checks?.length) throw new Error('no checks')
          return `${body.data.checks.length} checks`
        }
      },
      checks.S14!
    ]
  },
  m1: { scenarios: ['S1', 'S2', 'S10'] },
  m2: {
    scenarios: ['S1', 'S4'],
    extra: [
      {
        id: 'm2.mcp-tools',
        name: 'MCP server lists the board tools over stdio',
        run: async (h) => {
          const toolNames = await listMcpTools(h.url, h.token)
          const required = [
            'board_list_projects',
            'board_create_task',
            'board_list_tasks',
            'board_get_task',
            'board_update_task',
            'board_move_task',
            'board_comment'
          ]
          const missing = required.filter((name) => !toolNames.includes(name))
          if (missing.length) throw new Error(`missing tools: ${missing.join(', ')}`)
          return `${toolNames.length} tools`
        }
      },
      {
        id: 'm2.mcp-call',
        name: 'MCP board_create_task creates a card with a KEY-1 id',
        run: async (h) => {
          await createProject(h, { key: 'MCP' })
          const result = (await callMcpTool(h.url, h.token, 'board_create_task', {
            project: 'MCP',
            title: 'Created through MCP',
            cwd: h.dir
          })) as { content?: Array<{ text?: string }>; isError?: boolean }
          if (result.isError)
            throw new Error(result.content?.[0]?.text ?? 'MCP tool returned an error')
          const text = result.content?.[0]?.text ?? ''
          if (!text.includes('MCP-1'))
            throw new Error(`unexpected tool result: ${text.slice(0, 200)}`)
          const tasks = h.store.listTasks({ project: 'MCP' })
          if (tasks.length !== 1) throw new Error(`expected 1 task, got ${tasks.length}`)
          return 'board_create_task created MCP-1'
        }
      }
    ]
  },
  m3: {
    scenarios: ['S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S11', 'S12'],
    extra: [
      {
        id: 'm3.recovery',
        name: 'crash during dispatching is requeued, known workspaces resume polling',
        run: async (h) => {
          await createProject(h, { key: 'REC' })
          const task = await createTask(h, 'REC', { title: 'Crash recovery', status: 'todo' })
          h.store.setTaskStatusForSystem(task.id, 'doing', 'system', 'test setup')
          const run = h.store.createRun(task.id, 'fake')
          h.store.updateRun(run.id, { state: 'dispatching' })
          const recovered = h.store.recoverInterruptedRuns()
          if (recovered.length !== 1) throw new Error(`recovered=${recovered.length}`)
          if (h.store.getRun(run.id)?.state !== 'queued') throw new Error('run was not requeued')
          await h.dispatcher.kick()
          const running = await h.waitFor(
            () => h.store.listRuns({ project: 'REC' }).find((item) => item.state === 'running'),
            5000,
            'recovered run running'
          )
          if (h.adapter.createCalls.length !== 1)
            throw new Error(`create calls=${h.adapter.createCalls.length}`)
          h.store.updateRun(running.id, {
            state: 'dispatching',
            workspaceId: running.workspaceId ?? 'known'
          })
          const again = h.store.recoverInterruptedRuns()
          if (again[0]?.run.state !== 'running')
            throw new Error(`known workspace recovered as ${again[0]?.run.state}`)
          return 'requeued without duplicate, known workspace resumed'
        }
      },
      {
        id: 'm3.adopt-orphan',
        name: 'a worktree Orca created before a crash is adopted instead of dispatched twice',
        run: async (h) => {
          const { adoptOrphanWorkspaces } = await import('../src/server/jobs/recovery.ts')
          const project = (await createProject(h, { key: 'ADO' })) as unknown as Project
          const task = await createTask(h, 'ADO', { title: 'Orphan worktree', status: 'todo' })
          h.store.setTaskStatusForSystem(task.id, 'doing', 'system', 'test setup')
          const run = h.store.createRun(task.id, 'fake')
          h.store.updateRun(run.id, { state: 'dispatching' })

          // Orca created the worktree before the board crashed, but the board
          // never recorded its id.
          const expectedName = h.adapter.taskName(project, task)
          h.adapter.addWorkspace({
            path: `/tmp/orca-board-fake/${expectedName}`,
            branch: expectedName,
            repoId: project.orcaRepoId
          })

          const recovered = h.store.recoverInterruptedRuns()
          const requeued = recovered
            .filter((item) => item.action === 'requeued')
            .map((item) => item.run)
          const adopted = await adoptOrphanWorkspaces({
            store: h.store,
            adapter: h.adapter,
            bus: h.bus,
            runs: requeued,
            pollRunningMs: 10
          })
          if (adopted.length !== 1) throw new Error(`adopted=${adopted.length}`)
          const after = h.store.getRun(run.id)
          if (after?.state !== 'running') throw new Error(`run state=${after?.state}`)
          if (after.workspaceId !== `fake-repo::/tmp/orca-board-fake/${expectedName}`) {
            throw new Error(`workspace=${after.workspaceId}`)
          }
          if (after.worktreePath !== `/tmp/orca-board-fake/${expectedName}`) {
            throw new Error(`path=${after.worktreePath}`)
          }
          if (h.adapter.createCalls.length !== 0) {
            throw new Error(`create calls=${h.adapter.createCalls.length}`)
          }

          // A run without a matching worktree keeps waiting in the queue.
          const lonely = await createTask(h, 'ADO', { title: 'No worktree', status: 'todo' })
          h.store.setTaskStatusForSystem(lonely.id, 'doing', 'system', 'test setup')
          const lonelyRun = h.store.createRun(lonely.id, 'fake')
          h.store.updateRun(lonelyRun.id, { state: 'dispatching' })
          const lonelyRecovered = h.store.recoverInterruptedRuns()
          const lonelyRequeued = lonelyRecovered
            .filter((item) => item.action === 'requeued')
            .map((item) => item.run)
          const lonelyAdopted = await adoptOrphanWorkspaces({
            store: h.store,
            adapter: h.adapter,
            bus: h.bus,
            runs: lonelyRequeued,
            pollRunningMs: 10
          })
          if (lonelyAdopted.length !== 0) throw new Error(`adopted=${lonelyAdopted.length}`)
          if (h.store.getRun(lonelyRun.id)?.state !== 'queued') {
            throw new Error('run without a worktree left the queue')
          }
          return `adopted ${expectedName} without a second dispatch`
        }
      },
      {
        id: 'm3.concurrency-limit',
        name: 'a project at its hard cap refuses new dispatches with concurrency_limited',
        run: async (h) => {
          await createProject(h, { key: 'CAP', concurrency: 1, maxActiveRuns: 1 })
          const first = await createTask(h, 'CAP', { title: 'First', status: 'todo' })
          const second = await createTask(h, 'CAP', { title: 'Second', status: 'todo' })

          const one = await h.api('POST', `/api/tasks/${first.key}/dispatch`, {})
          if (one.status !== 201) throw new Error(`dispatch failed: ${one.status}`)

          const two = await h.api('POST', `/api/tasks/${second.key}/dispatch`, {})
          if (two.status !== 429) throw new Error(`expected 429, got ${two.status}`)
          const error = (two.body as unknown as { error?: { code?: string } }).error
          if (error?.code !== 'concurrency_limited') throw new Error(`code=${error?.code}`)

          // The refused card keeps its status and no second run was created.
          const detail = await h.api<Task>('GET', `/api/tasks/${second.key}`)
          const status = (detail.body as unknown as { data: Task }).data.status
          if (status !== 'todo') throw new Error(`status=${status}`)
          const runs = h.store.listRuns({ project: 'CAP' })
          if (runs.length !== 1) throw new Error(`runs=${runs.length}`)

          // Moving a card to doing is refused the same way.
          const move = await h.api('POST', `/api/tasks/${second.key}/move`, { status: 'doing' })
          if (move.status !== 429) throw new Error(`move status=${move.status}`)
          return 'second dispatch and move refused with 429, no card moved'
        }
      },
      {
        id: 'm3.adapter-snapshot',
        name: 'the Orca CLI adapter still parses the captured real JSON payloads',
        run: async () => {
          const { readFileSync } = await import('node:fs')
          const { OrcaCliAdapter } = await import('../src/server/adapters/orca.ts')
          const stdout = readFileSync(
            path.resolve('fixtures/orca-json/worktree-create-agent.json'),
            'utf8'
          )
          const adapter = new OrcaCliAdapter({
            cli: 'orca',
            runner: async () => ({ stdout, stderr: '' })
          })
          const project = {
            id: '01JPROJECT',
            key: 'SMK',
            name: 'sandbox',
            repoPath: '/tmp/orca-board-sandbox',
            orcaRepoId: '4641fb96-a9d4-4697-b494-ec4c09e1389c',
            orcaHostId: 'local',
            orcaEnvironment: null,
            defaultBaseBranch: 'main',
            defaultAgent: 'codex',
            promptTemplateId: null,
            concurrency: 2,
            maxActiveRuns: null,
            autoDispatch: true,
            state: 'active' as const,
            createdAt: 0,
            updatedAt: 0
          }
          const task = {
            id: '01JTASK',
            projectId: '01JPROJECT',
            seq: 1,
            title: 'Snapshot',
            description: '',
            status: 'doing' as const,
            priority: 2,
            position: 1024,
            attention: false,
            unverified: false,
            assignee: null,
            sourceKind: 'ui' as const,
            sourceExternalId: null,
            sourceUrl: null,
            createdAt: 0,
            updatedAt: 0
          }
          const result = await adapter.createWorkspace({ project, task, prompt: 'go' })
          if (!result.workspaceId.includes('smoke-agent'))
            throw new Error(`workspace=${result.workspaceId}`)
          if (result.branch !== 'smoke-agent') throw new Error(`branch=${result.branch}`)
          if (!result.agentHandle.startsWith('term_'))
            throw new Error(`handle=${result.agentHandle}`)
          return 'real CLI payload parsed'
        }
      }
    ]
  },
  m4: {
    scenarios: ['S13'],
    extra: [
      {
        id: 'm4.hmac',
        name: 'GitHub webhook HMAC signature is enforced',
        run: async () => {
          const { createHmac } = await import('node:crypto')
          const secured = await startHarness({ webhookSecret: 'top-secret' })
          try {
            await createProject(secured, {
              key: 'SEC',
              name: 'secret-repo',
              repoPath: path.join(secured.dir, 'secret-repo')
            })
            const payload = JSON.stringify({
              action: 'opened',
              issue: {
                number: 1,
                title: 'Signed',
                body: '',
                state: 'open',
                html_url: 'https://x/1',
                labels: []
              },
              repository: { name: 'secret-repo', full_name: 'acme/secret-repo' }
            })
            const unsigned = await fetch(`${secured.url}/api/webhooks/github`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-github-event': 'issues' },
              body: payload
            })
            if (unsigned.status !== 403) throw new Error(`unsigned status=${unsigned.status}`)
            const signature = `sha256=${createHmac('sha256', 'top-secret').update(payload).digest('hex')}`
            const signed = await fetch(`${secured.url}/api/webhooks/github`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-github-event': 'issues',
                'x-hub-signature-256': signature
              },
              body: payload
            })
            if (signed.status !== 202) throw new Error(`signed status=${signed.status}`)
            return '403 without signature, 202 with a valid HMAC'
          } finally {
            await secured.close()
          }
        }
      },
      {
        id: 'm4.webhook-strict',
        name: 'a required webhook secret refuses every delivery while none is configured',
        run: async () => {
          const { createHmac } = await import('node:crypto')
          const payload = JSON.stringify({
            action: 'opened',
            issue: {
              number: 2,
              title: 'Unsigned',
              body: '',
              state: 'open',
              html_url: 'https://x/2',
              labels: []
            },
            repository: { name: 'strict-repo', full_name: 'acme/strict-repo' }
          })
          const post = (url: string, headers: Record<string, string>) =>
            fetch(`${url}/api/webhooks/github`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-github-event': 'issues',
                ...headers
              },
              body: payload
            })

          // Strict mode without a secret: every delivery is refused, even a
          // correctly signed one, because there is no secret to sign with.
          const strict = await startHarness({ requireWebhookSecret: true })
          try {
            const refused = await post(strict.url, {})
            if (refused.status !== 403) throw new Error(`status=${refused.status}`)
            const body = (await refused.json()) as { error?: { code?: string } }
            if (body.error?.code !== 'forbidden') throw new Error(`code=${body.error?.code}`)

            const doctor = await strict.api<{
              data: { ok: boolean; checks: Array<{ name: string; ok: boolean }> }
            }>('GET', '/api/doctor')
            if (doctor.body.data.ok) throw new Error('doctor reported ok')
            const check = doctor.body.data.checks.find((item) => item.name === 'webhook-secret')
            if (!check || check.ok) throw new Error('webhook-secret check did not fail')
          } finally {
            await strict.close()
          }

          // Strict mode with a secret: unsigned is refused, signed is accepted.
          const secured = await startHarness({
            requireWebhookSecret: true,
            webhookSecret: 'top-secret'
          })
          try {
            const unsigned = await post(secured.url, {})
            if (unsigned.status !== 403) throw new Error(`unsigned status=${unsigned.status}`)
            const signature = `sha256=${createHmac('sha256', 'top-secret').update(payload).digest('hex')}`
            const signed = await post(secured.url, { 'x-hub-signature-256': signature })
            if (signed.status !== 202) throw new Error(`signed status=${signed.status}`)
          } finally {
            await secured.close()
          }

          // Without strict mode an unsigned delivery is still accepted, which
          // is the default behaviour the switch turns off.
          const relaxed = await startHarness({})
          try {
            const accepted = await post(relaxed.url, {})
            if (accepted.status !== 202) throw new Error(`relaxed status=${accepted.status}`)
          } finally {
            await relaxed.close()
          }
          return '403 without a secret, doctor fails, 202 with a valid HMAC'
        }
      },
      {
        id: 'm4.pr-link',
        name: 'a PR found in the worktree is linked back to the task',
        run: async (h) => {
          await createProject(h, { key: 'PRL' })
          const task = await createTask(h, 'PRL', { title: 'PR backlink', status: 'todo' })
          h.store.setTaskStatusForSystem(task.id, 'doing', 'system', 'test setup')
          const run = h.store.createRun(task.id, 'fake')
          h.store.updateRun(run.id, {
            state: 'running',
            worktreePath: h.dir,
            branch: 'board/PRL-1',
            startedAt: Date.now()
          })
          const url = await linkPullRequest(
            h.store,
            h.store.requireRun(run.id),
            h.store.requireProject('PRL'),
            async () =>
              JSON.stringify([
                { url: 'https://github.com/acme/repo/pull/9', number: 9, state: 'OPEN' }
              ])
          )
          if (url !== 'https://github.com/acme/repo/pull/9') throw new Error(`url=${url}`)
          const updated = h.store.requireTask(task.id)
          if (updated.prUrl !== url) throw new Error(`task.prUrl=${updated.prUrl}`)
          const activity = h.store
            .getTaskDetail(task.id)
            .activities.find((item) => item.kind === 'pr.linked')
          if (!activity) throw new Error('missing pr.linked activity')
          return 'PR url stored on the task'
        }
      },
      {
        id: 'm4.issue-sync',
        name: 'moving a linked GitHub issue to done closes the issue without a webhook loop',
        run: async (h) => {
          await createProject(h, {
            key: 'GH',
            name: 'gh-repo',
            repoPath: path.join(h.dir, 'gh-repo')
          })
          const task = await createTask(h, 'GH', {
            title: 'Synced issue',
            status: 'backlog',
            sourceKind: 'github'
          })
          h.store.upsertExternalLink({
            taskId: task.id,
            provider: 'github',
            externalId: 'acme/gh-repo#7',
            url: 'https://github.com/acme/gh-repo/issues/7'
          })
          const linked = h.store.requireTask(task.id)
          const calls: string[][] = []
          const okMoved = await syncIssueState(h.store, linked, 'review', 'done', async (args) => {
            calls.push(args)
          })
          if (!okMoved) throw new Error('syncIssueState returned false')
          if (calls.length !== 1 || calls[0]?.[0] !== 'close' || calls[0]?.[2] !== '--repo') {
            throw new Error(`unexpected gh args: ${JSON.stringify(calls)}`)
          }
          if (calls[0]?.[3] !== 'acme/gh-repo' || calls[0]?.[1] !== '7') {
            throw new Error(`unexpected issue target: ${JSON.stringify(calls[0])}`)
          }
          const activity = h.store
            .getTaskDetail(task.id)
            .activities.find((item) => item.kind === 'github.issue.closed')
          if (!activity) throw new Error('missing github.issue.closed activity')
          const reopened = await syncIssueState(
            h.store,
            h.store.requireTask(task.id),
            'done',
            'review',
            async (args) => {
              calls.push(args)
            }
          )
          if (!reopened) throw new Error('done -> review should reopen the issue')
          if (calls[1]?.[0] !== 'reopen') {
            throw new Error(`unexpected second call: ${JSON.stringify(calls[1])}`)
          }
          return 'gh issue close then reopen, no loop'
        }
      }
    ]
  },
  m5: {
    scenarios: ['S14'],
    extra: [
      {
        id: 'm5.cli',
        name: 'CLI help and config commands are wired',
        run: async () => {
          const { execFile } = await import('node:child_process')
          const { promisify } = await import('node:util')
          const run = promisify(execFile)
          const result = await run(process.execPath, [path.resolve('src/cli/index.ts'), '--help'], {
            env: {
              ...process.env,
              ORCA_BOARD_HOME: mkdtempSync(path.join(tmpdir(), 'orca-board-cli-'))
            }
          })
          if (!result.stdout.includes('orca-board')) throw new Error('help output missing name')
          if (!result.stdout.includes('doctor')) throw new Error('help output missing doctor')
          return 'CLI help ok'
        }
      },
      {
        id: 'm5.doctor-offline',
        name: 'doctor still reports the environment when the board is not running',
        run: async () => {
          const { execFile } = await import('node:child_process')
          const { promisify } = await import('node:util')
          const run = promisify(execFile)
          const home = mkdtempSync(path.join(tmpdir(), 'orca-board-doctor-'))
          try {
            const result = await run(
              process.execPath,
              [path.resolve('src/cli/index.ts'), 'doctor', '--json'],
              { env: { ...process.env, ORCA_BOARD_HOME: home } }
            ).catch((error: unknown) => {
              const failure = error as { stdout?: string; code?: number }
              return { stdout: failure.stdout ?? '', code: failure.code ?? 1 }
            })
            const report = JSON.parse(result.stdout || '{}') as {
              ok?: boolean
              checks?: Array<{ name: string; ok: boolean }>
            }
            const names = (report.checks ?? []).map((check) => check.name)
            for (const required of ['token', 'server']) {
              if (!names.includes(required)) throw new Error(`missing check ${required}`)
            }
            if (report.ok !== false) throw new Error('doctor should fail without a running board')
            return 'offline report produced'
          } finally {
            rmSync(home, { recursive: true, force: true })
          }
        }
      }
    ]
  }
}

export const ALL_SCENARIOS = Object.keys(checks).filter((id) => id.startsWith('S'))

export async function mcpSession<T>(
  url: string,
  token: string,
  fn: (call: (method: string, params: unknown) => Promise<unknown>) => Promise<T>
): Promise<T> {
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [path.resolve('src/mcp/index.ts')], {
    env: {
      ...process.env,
      ORCA_BOARD_URL: url,
      ORCA_BOARD_TOKEN: token,
      ORCA_BOARD_HOME: mkdtempSync(path.join(tmpdir(), 'orca-board-mcp-'))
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
          const msg = JSON.parse(line) as {
            id?: number
            result?: unknown
            error?: { message?: string }
          }
          if (msg.id != null) {
            const waiter = waiters.get(msg.id)
            if (waiter) {
              waiters.delete(msg.id)
              if (msg.error) waiter.reject(new Error(msg.error.message ?? 'MCP error'))
              else waiter.resolve(msg.result)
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
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    const promise = new Promise<unknown>((resolve, reject) => {
      waiters.set(id, { resolve, reject })
      setTimeout(() => {
        if (waiters.delete(id)) reject(new Error(`MCP request timed out: ${method}`))
      }, 10_000).unref()
    })
    child.stdin.write(payload)
    return promise
  }
  try {
    await call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'verify', version: '0' }
    })
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
    )
    return await fn(call)
  } finally {
    child.kill()
  }
}

export async function listMcpTools(url: string, token: string): Promise<string[]> {
  return mcpSession(url, token, async (call) => {
    const list = (await call('tools/list', {})) as { tools?: Array<{ name: string }> }
    return (list.tools ?? []).map((tool) => tool.name)
  })
}

export async function callMcpTool(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  return mcpSession(url, token, async (call) => call('tools/call', { name, arguments: args }))
}

export async function runVerification(options: {
  scenario?: string
  milestone?: string
  fake?: boolean
}): Promise<number> {
  const startedAt = Date.now()
  const results: CheckResult[] = []
  let milestone = options.milestone?.toLowerCase()
  let scenarios: string[] = []

  if (options.scenario) {
    const ids = options.scenario
      .split(',')
      .map((id) => id.trim().toUpperCase())
      .filter(Boolean)
    for (const id of ids) {
      results.push(await runScenario(id))
    }
    scenarios = ids
  } else {
    if (!milestone) milestone = 'all'
    const targets = milestone === 'all' ? Object.keys(milestoneDefs) : [milestone]
    for (const target of targets) {
      const def = milestoneDefs[target]
      if (!def) {
        process.stderr.write(`unknown milestone: ${target}\n`)
        return 2
      }
      for (const scenario of def.scenarios) {
        if (!scenarios.includes(scenario)) {
          results.push(await runScenario(scenario))
          scenarios.push(scenario)
        }
      }
      for (const check of def.extra ?? []) {
        const harness = await startHarness({
          checkChanges: check.id === 'S7' ? async () => false : async () => true
        })
        const checkStarted = Date.now()
        try {
          const detail = await check.run(harness)
          results.push({
            id: check.id,
            name: check.name,
            ok: true,
            detail,
            ms: Date.now() - checkStarted
          })
        } catch (error) {
          results.push({
            id: check.id,
            name: check.name,
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
            ms: Date.now() - checkStarted
          })
        } finally {
          await harness.close()
        }
      }
    }
  }

  const ok = results.every((result) => result.ok)
  const report: VerificationReport = {
    ok,
    milestone: milestone ?? 'scenarios',
    scenarios,
    checks: results,
    startedAt,
    finishedAt: Date.now()
  }
  printReport(report)
  return ok ? 0 : 1
}

function printReport(report: VerificationReport): void {
  const lines: string[] = []
  lines.push('')
  lines.push(`orca-board verify — ${report.milestone} — ${report.ok ? 'PASS' : 'FAIL'}`)
  lines.push('')
  for (const check of report.checks) {
    lines.push(
      `  ${check.ok ? 'PASS' : 'FAIL'}  ${check.id.padEnd(12)} ${check.ms.toString().padStart(5)}ms  ${check.name}`
    )
    lines.push(`        ${check.detail}`)
  }
  lines.push('')
  lines.push(
    `  ${report.checks.filter((check) => check.ok).length}/${report.checks.length} checks passed in ${report.finishedAt - report.startedAt}ms`
  )
  lines.push('')
  process.stdout.write(lines.join('\n'))
}

export { checks as scenarioChecks }
