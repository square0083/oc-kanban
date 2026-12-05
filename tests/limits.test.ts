import test from 'node:test'
import assert from 'node:assert/strict'
import { startHarness, type Harness } from '../scripts/verify-lib.ts'
import type { Project, Run, Task } from '../src/core/types.ts'

interface Envelope<T> {
  ok: boolean
  data: T
  error?: { code: string; message: string; data?: unknown }
}

interface LimitData {
  project?: string
  limit?: number
  activeRuns?: number
}

async function createProject(
  h: Harness,
  overrides: Record<string, unknown> = {}
): Promise<Project> {
  const response = await h.api<Envelope<Project>>('POST', '/api/projects', {
    key: 'PAY',
    name: 'payments',
    repoPath: h.dir,
    orcaRepoId: 'fake-repo',
    defaultAgent: 'fake',
    concurrency: 2,
    autoDispatch: true,
    ...overrides
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body.data
}

async function createTask(
  h: Harness,
  project: string,
  overrides: Record<string, unknown> = {}
): Promise<Task> {
  const response = await h.api<Envelope<Task>>('POST', '/api/tasks', {
    project,
    title: 'Demo task',
    description: 'Verify the board',
    status: 'todo',
    priority: 2,
    sourceKind: 'agent',
    ...overrides
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body.data
}

async function dispatch(h: Harness, ref: string): Promise<{ status: number; body: unknown }> {
  const response = await h.api<Envelope<Run>>('POST', `/api/tasks/${ref}/dispatch`, {})
  return { status: response.status, body: response.body }
}

function errorOf(body: unknown): Envelope<never>['error'] {
  return (body as Envelope<never>).error
}

async function withHarness(
  fn: (h: Harness) => Promise<void>,
  options: Parameters<typeof startHarness>[0] = {}
): Promise<void> {
  const h = await startHarness(options)
  try {
    await fn(h)
  } finally {
    await h.close()
  }
}

test('a project without a hard cap keeps queueing work instead of refusing it', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { concurrency: 1 })
    const first = await createTask(h, project.key)
    const second = await createTask(h, project.key)

    const one = await dispatch(h, first.key!)
    const two = await dispatch(h, second.key!)
    assert.equal(one.status, 201)
    assert.equal(two.status, 201, 'without a hard cap the extra run is queued, not refused')
  }))

test('a project at its hard cap refuses a new dispatch with 429 concurrency_limited', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { concurrency: 1, maxActiveRuns: 1 })
    const first = await createTask(h, project.key)
    const second = await createTask(h, project.key)

    const one = await dispatch(h, first.key!)
    assert.equal(one.status, 201, JSON.stringify(one.body))

    const two = await dispatch(h, second.key!)
    assert.equal(two.status, 429, JSON.stringify(two.body))
    const error = errorOf(two.body)
    assert.equal(error?.code, 'concurrency_limited')
    const data = error?.data as LimitData
    assert.equal(data.limit, 1)
    assert.equal(data.activeRuns, 1)
    assert.equal(data.project, 'PAY')

    // The refused task keeps its old status: nothing was half-dispatched.
    const detail = await h.api<Envelope<Task>>('GET', `/api/tasks/${second.key}`)
    assert.equal(detail.body.data.status, 'todo')
    const runs = await h.api<Envelope<Run[]>>('GET', `/api/runs?project=${project.key}`)
    assert.equal(runs.body.data.length, 1)
  }))

test('moving a card to doing is refused at the cap and the card stays where it was', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { concurrency: 1, maxActiveRuns: 1 })
    const first = await createTask(h, project.key)
    const second = await createTask(h, project.key)
    assert.equal((await dispatch(h, first.key!)).status, 201)

    const move = await h.api<Envelope<Task>>('POST', `/api/tasks/${second.key}/move`, {
      status: 'doing'
    })
    assert.equal(move.status, 429, JSON.stringify(move.body))
    assert.equal(errorOf(move.body)?.code, 'concurrency_limited')

    const detail = await h.api<Envelope<Task>>('GET', `/api/tasks/${second.key}`)
    assert.equal(detail.body.data.status, 'todo', 'the card must not move into doing')
  }))

test('creating a card in doing is refused at the cap and creates nothing', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { concurrency: 1, maxActiveRuns: 1 })
    const first = await createTask(h, project.key)
    assert.equal((await dispatch(h, first.key!)).status, 201)

    const created = await h.api<Envelope<Task>>('POST', '/api/tasks', {
      project: project.key,
      title: 'Blocked by the cap',
      status: 'doing',
      sourceKind: 'agent'
    })
    assert.equal(created.status, 429, JSON.stringify(created.body))
    assert.equal(errorOf(created.body)?.code, 'concurrency_limited')

    const tasks = await h.api<Envelope<Task[]>>('GET', `/api/tasks?project=${project.key}`)
    assert.equal(tasks.body.data.length, 1, 'no card may be created for a refused dispatch')
  }))

test('finishing a run frees the slot again', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { concurrency: 1, maxActiveRuns: 1 })
    const first = await createTask(h, project.key)
    const second = await createTask(h, project.key)
    assert.equal((await dispatch(h, first.key!)).status, 201)
    assert.equal((await dispatch(h, second.key!)).status, 429)

    const review = await h.api<Envelope<Task>>('POST', `/api/tasks/${first.key}/move`, {
      status: 'review'
    })
    assert.equal(review.status, 200, JSON.stringify(review.body))

    const again = await dispatch(h, second.key!)
    assert.equal(again.status, 201, JSON.stringify(again.body))
  }))

test('the board-wide default caps projects without their own limit', () =>
  withHarness(
    async (h) => {
      const project = await createProject(h, { concurrency: 1 })
      const first = await createTask(h, project.key)
      const second = await createTask(h, project.key)
      assert.equal((await dispatch(h, first.key!)).status, 201)
      const refused = await dispatch(h, second.key!)
      assert.equal(refused.status, 429, JSON.stringify(refused.body))
      assert.equal(errorOf(refused.body)?.code, 'concurrency_limited')
    },
    { maxActiveRuns: 1 }
  ))

test('a project limit wins over the board-wide default', () =>
  withHarness(
    async (h) => {
      const project = await createProject(h, { concurrency: 1, maxActiveRuns: 2 })
      const first = await createTask(h, project.key)
      const second = await createTask(h, project.key)
      const third = await createTask(h, project.key)
      assert.equal((await dispatch(h, first.key!)).status, 201)
      assert.equal((await dispatch(h, second.key!)).status, 201)
      const refused = await dispatch(h, third.key!)
      assert.equal(refused.status, 429, JSON.stringify(refused.body))
      const data = errorOf(refused.body)?.data as LimitData
      assert.equal(data.limit, 2)
    },
    { maxActiveRuns: 1 }
  ))

test('a project can raise and clear its limit through the API', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { concurrency: 1 })
    assert.equal(project.maxActiveRuns, null)

    const patched = await h.api<Envelope<Project>>('PATCH', `/api/projects/${project.key}`, {
      maxActiveRuns: 1
    })
    assert.equal(patched.status, 200, JSON.stringify(patched.body))
    assert.equal(patched.body.data.maxActiveRuns, 1)

    const cleared = await h.api<Envelope<Project>>('PATCH', `/api/projects/${project.key}`, {
      maxActiveRuns: null
    })
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
    assert.equal(cleared.body.data.maxActiveRuns, null)
  }))
