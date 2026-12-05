import test from 'node:test'
import assert from 'node:assert/strict'
import { startHarness, type Harness } from '../scripts/verify-lib.ts'
import type {
  Comment,
  Project,
  ProjectWithHealth,
  Run,
  Task,
  TaskWithDetail
} from '../src/core/types.ts'

interface Envelope<T> {
  ok: boolean
  data: T
  error?: { code: string; message: string; data?: unknown }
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

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await startHarness()
  try {
    await fn(h)
  } finally {
    await h.close()
  }
}

test('healthz is public but API routes require the bearer token', () =>
  withHarness(async (h) => {
    const health = await h.api<Envelope<{ name: string }>>('GET', '/healthz', undefined, null)
    assert.equal(health.status, 200)
    assert.equal(health.body.data.name, 'orca-board')

    const missing = await h.api('GET', '/api/projects', undefined, null)
    assert.equal(missing.status, 401)
    assert.equal((missing.body as unknown as Envelope<never>).error?.code, 'unauthorized')

    const wrong = await h.api('GET', '/api/projects', undefined, 'wrong-token')
    assert.equal(wrong.status, 401)

    const viaQuery = await fetch(`${h.url}/api/projects?token=${encodeURIComponent(h.token)}`)
    assert.equal(viaQuery.status, 200)

    const valid = await h.api<Envelope<Project[]>>('GET', '/api/projects')
    assert.equal(valid.status, 200)
    assert.deepEqual(valid.body.data, [])
  }))

test('project create/list, task create/list/move and comment work over HTTP', () =>
  withHarness(async (h) => {
    const project = await createProject(h)
    assert.equal(project.key, 'PAY')
    assert.equal(project.state, 'active')

    const projects = await h.api<Envelope<ProjectWithHealth[]>>('GET', '/api/projects')
    assert.equal(projects.status, 200)
    assert.equal(projects.body.data.length, 1)
    assert.equal(projects.body.data[0]?.health.mapped, true)

    const task = await createTask(h, 'PAY', { title: 'Charge card' })
    assert.equal(task.key, 'PAY-1')

    const listed = await h.api<Envelope<Task[]>>('GET', '/api/tasks?project=PAY&status=todo')
    assert.equal(listed.status, 200)
    assert.deepEqual(
      listed.body.data.map((item) => item.key),
      ['PAY-1']
    )

    const moved = await h.api<Envelope<Task>>('POST', `/api/tasks/${task.key}/move`, {
      status: 'doing'
    })
    assert.equal(moved.status, 200)
    assert.equal(moved.body.data.status, 'doing')

    const commented = await h.api<Envelope<Comment>>('POST', `/api/tasks/${task.key}/comments`, {
      body: 'Looks good',
      authorKind: 'agent',
      authorRef: 'tester'
    })
    assert.equal(commented.status, 201)
    assert.equal(commented.body.data.body, 'Looks good')

    const detail = await h.api<Envelope<TaskWithDetail>>('GET', `/api/tasks/${task.key}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.body.data.comments.length, 1)
    assert.equal(detail.body.data.comments[0]?.authorRef, 'tester')
  }))

test('move and update attribute activity to the requested actor', () =>
  withHarness(async (h) => {
    await createProject(h, { autoDispatch: false })
    const task = await createTask(h, 'PAY')

    const moved = await h.api<Envelope<Task>>('POST', `/api/tasks/${task.key}/move`, {
      status: 'doing',
      actor: 'agent'
    })
    assert.equal(moved.status, 200)

    const patched = await h.api<Envelope<Task>>('PATCH', `/api/tasks/${task.key}`, {
      attention: true,
      actor: 'agent'
    })
    assert.equal(patched.status, 200)

    const humanMove = await h.api<Envelope<Task>>('POST', `/api/tasks/${task.key}/move`, {
      status: 'review'
    })
    assert.equal(humanMove.status, 200)

    const detail = await h.api<Envelope<TaskWithDetail>>('GET', `/api/tasks/${task.key}`)
    const movedToDoing = detail.body.data.activities.find(
      (activity) =>
        activity.kind === 'task.moved' && (activity.payload as { to?: string }).to === 'doing'
    )
    assert.equal(movedToDoing?.actor, 'agent')

    const flagged = detail.body.data.activities.find(
      (activity) =>
        activity.kind === 'task.updated' &&
        (activity.payload as { fields?: string[] }).fields?.includes('attention')
    )
    assert.equal(flagged?.actor, 'agent')

    const movedToReview = detail.body.data.activities.find(
      (activity) =>
        activity.kind === 'task.moved' && (activity.payload as { to?: string }).to === 'review'
    )
    assert.equal(movedToReview?.actor, 'human')
  }))

test('invalid task transitions return 409 invalid_transition', () =>
  withHarness(async (h) => {
    await createProject(h)
    const task = await createTask(h, 'PAY', { status: 'backlog' })
    const response = await h.api<Envelope<never>>('POST', `/api/tasks/${task.key}/move`, {
      status: 'review'
    })
    assert.equal(response.status, 409)
    assert.equal(response.body.error?.code, 'invalid_transition')
    assert.equal(
      response.body.error?.data && (response.body.error.data as { from?: string }).from,
      'backlog'
    )
  }))

test('task creation can infer the project from cwd', () =>
  withHarness(async (h) => {
    await createProject(h, { key: 'CWD', name: 'cwd-project' })
    const response = await h.api<Envelope<Task>>('POST', '/api/tasks', {
      cwd: h.dir,
      title: 'From cwd'
    })
    assert.equal(response.status, 201)
    assert.equal(response.body.data.key, 'CWD-1')

    const missing = await h.api<Envelope<never>>('POST', '/api/tasks', {
      cwd: '/definitely/not/registered',
      title: 'Nowhere'
    })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error?.code, 'invalid_params')
  }))

test('duplicate dispatch returns the existing run and creates one worktree', () =>
  withHarness(async (h) => {
    await createProject(h, { key: 'DSP', autoDispatch: false })
    const task = await createTask(h, 'DSP', { status: 'todo' })

    const first = await h.api<Envelope<Run>>('POST', `/api/tasks/${task.key}/dispatch`, {})
    const second = await h.api<Envelope<Run>>('POST', `/api/tasks/${task.key}/dispatch`, {})
    assert.equal(first.status, 201)
    assert.equal(second.status, 201)
    assert.equal(first.body.data.id, second.body.data.id)

    const running = await h.waitFor(
      () => h.store.listRuns({ project: 'DSP' }).find((run) => run.state === 'running'),
      5000,
      'running run'
    )
    assert.equal(running.id, first.body.data.id)
    assert.equal(h.adapter.createCalls.length, 1)

    const runs = await h.api<Envelope<Run[]>>('GET', '/api/runs?project=DSP')
    assert.equal(runs.status, 200)
    assert.equal(runs.body.data.length, 1)
  }))

test('dispatch on an unmapped project returns 409 project_unmapped', () =>
  withHarness(async (h) => {
    await createProject(h, { key: 'UMP', orcaRepoId: null })
    const task = await createTask(h, 'UMP', { status: 'todo' })
    const response = await h.api<Envelope<never>>('POST', `/api/tasks/${task.key}/dispatch`, {})
    assert.equal(response.status, 409)
    assert.equal(response.body.error?.code, 'project_unmapped')
    assert.equal(h.adapter.createCalls.length, 0)
  }))

test('project sync maps an unmapped project to the Orca repo', () =>
  withHarness(async (h) => {
    const project = await createProject(h, { key: 'SYN', orcaRepoId: null })
    assert.equal(project.state, 'unmapped')
    const synced = await h.api<Envelope<{ synced: boolean; repoId: string; state: string }>>(
      'POST',
      '/api/projects/SYN/sync',
      {}
    )
    assert.equal(synced.status, 200)
    assert.equal(synced.body.data.synced, true)
    assert.equal(synced.body.data.repoId, 'fake-repo')
    assert.equal(synced.body.data.state, 'active')

    const fetched = await h.api<Envelope<Project>>('GET', '/api/projects/SYN')
    assert.equal(fetched.body.data.state, 'active')
    assert.equal(fetched.body.data.orcaRepoId, 'fake-repo')
  }))

test('cancelling a run marks it failed and a second cancel is rejected', () =>
  withHarness(async (h) => {
    await createProject(h, { key: 'CAN', autoDispatch: false })
    const task = await createTask(h, 'CAN', { status: 'todo' })
    const dispatched = await h.api<Envelope<Run>>('POST', `/api/tasks/${task.key}/dispatch`, {})
    assert.equal(dispatched.status, 201)
    await h.waitFor(() => h.store.getActiveRun(task.id), 5000, 'active run')
    const cancelled = await h.api<Envelope<Run>>(
      'POST',
      `/api/runs/${dispatched.body.data.id}/cancel`
    )
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.body.data.state, 'failed')
    assert.equal(cancelled.body.data.resultSource, 'human')

    const again = await h.api<Envelope<never>>(
      'POST',
      `/api/runs/${dispatched.body.data.id}/cancel`
    )
    assert.equal(again.status, 409)
    assert.equal(again.body.error?.code, 'invalid_transition')
  }))

test('GitHub issue webhooks create once and update the same card', () =>
  withHarness(async (h) => {
    await createProject(h, {
      key: 'GH',
      name: 'loop-repo',
      repoPath: `${h.dir}/loop-repo`,
      orcaRepoId: null
    })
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
    for (let i = 0; i < 3; i += 1) assert.equal(await post(payload), 202)
    let tasks = h.store.listTasks({ project: 'GH' })
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]?.labels?.includes('bug'), true)
    assert.equal(tasks[0]?.sourceKind, 'github')

    const closed = { ...payload, action: 'closed', issue: { ...payload.issue, state: 'closed' } }
    for (let i = 0; i < 3; i += 1) assert.equal(await post(closed), 202)
    tasks = h.store.listTasks({ project: 'GH' })
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]?.status, 'done')
    assert.equal(h.store.findExternalLink('github', 'acme/loop-repo#7')?.taskId, tasks[0]?.id)
  }))

test('a failing background GitHub sync does not break the move request', () =>
  withHarness(async (h) => {
    await createProject(h, {
      key: 'GH',
      name: 'loop-repo',
      repoPath: `${h.dir}/loop-repo`,
      orcaRepoId: null
    })
    const task = await createTask(h, 'GH', {
      title: 'Issue backed card',
      status: 'todo',
      sourceKind: 'github'
    })
    h.store.upsertExternalLink({
      taskId: task.id,
      provider: 'github',
      externalId: 'acme/loop-repo#7',
      url: 'https://example.test/issues/7'
    })

    // Hide `gh` from the server so the outbound issue sync fails fast instead
    // of talking to GitHub: the background job must not break the request.
    const originalPath = process.env.PATH
    process.env.PATH = h.dir
    try {
      const moved = await h.api<Envelope<Task>>('POST', `/api/tasks/${task.key}/move`, {
        status: 'done'
      })
      assert.equal(moved.status, 200, JSON.stringify(moved.body))
      assert.equal(moved.body.data.status, 'done')
    } finally {
      process.env.PATH = originalPath
    }

    // The failure is recorded instead of being swallowed, and the board keeps
    // serving requests.
    const detail = h.store.getTaskDetail(task.id)
    const failure = detail.activities.find((item) => item.kind === 'github.sync.failed')
    assert.ok(failure, 'expected a github.sync.failed activity')
    const health = await h.api<Envelope<{ name: string }>>('GET', '/healthz')
    assert.equal(health.status, 200)
  }))

test('malformed JSON bodies return 400 invalid_params', () =>
  withHarness(async (h) => {
    const response = await fetch(`${h.url}/api/projects`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      body: '{not json'
    })
    assert.equal(response.status, 400)
    const body = (await response.json()) as Envelope<never>
    assert.equal(body.error?.code, 'invalid_params')
  }))
