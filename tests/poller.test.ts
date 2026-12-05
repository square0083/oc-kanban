import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openStore, type BoardStore } from '../src/server/db.ts'
import { EventBus } from '../src/server/events.ts'
import { FakeOrcaAdapter } from '../src/server/adapters/fake-orca.ts'
import { Poller } from '../src/server/jobs/poller.ts'
import { linkPullRequest } from '../src/server/jobs/pr.ts'
import type { BoardEvent, Project, Run, Task } from '../src/core/types.ts'

type LinkStub = (run: Run, project: Project, store: BoardStore) => Promise<void>

interface HarnessOptions {
  linkPr?: LinkStub
  linkTimeoutMs?: number
}

interface Harness {
  dir: string
  store: BoardStore
  bus: EventBus
  adapter: FakeOrcaAdapter
  poller: Poller
  events: BoardEvent[]
  close: () => void
}

/** A minimal board: real store, real bus, fake Orca adapter, real poller. */
function createHarness(options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-board-poller-'))
  const store = openStore(path.join(dir, 'board.db'))
  const bus = new EventBus()
  const adapter = new FakeOrcaAdapter({
    repos: [{ id: 'fake-repo', path: dir, displayName: 'sandbox', kind: 'git' }]
  })
  const events: BoardEvent[] = []
  bus.subscribe((event) => events.push(event))
  const poller = new Poller({
    store,
    adapter,
    bus,
    pollRunningMs: 10,
    pollBlockedMs: 10,
    pollErrorMs: 10,
    maxRunMinutes: 60,
    checkChanges: async () => true,
    linkPr: options.linkPr ? (run, project) => options.linkPr!(run, project, store) : undefined,
    linkTimeoutMs: options.linkTimeoutMs ?? 200,
    linkMinIntervalMs: 0
  })
  return {
    dir,
    store,
    bus,
    adapter,
    poller,
    events,
    close: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function seedProject(h: Harness): Project {
  return h.store.createProject({
    key: 'POL',
    name: 'polling',
    repoPath: h.dir,
    orcaRepoId: 'fake-repo',
    defaultAgent: 'fake'
  })
}

/** A run that is due for polling and whose Orca agent already reports `done`. */
function seedDueRun(
  h: Harness,
  project: Project,
  title: string,
  index: number
): { task: Task; run: Run } {
  const task = h.store.createTask({
    projectId: project.id,
    title,
    description: '',
    status: 'doing',
    priority: 2,
    labels: [],
    sourceKind: 'api'
  })
  const run = h.store.createRun(task.id, 'fake')
  const handle = `agent-${index}`
  const workspaceId = `fake-repo::${path.join(h.dir, `wt-${index}`)}`
  h.adapter.agents.set(handle, {
    orcaSessionId: handle,
    kind: 'terminal',
    agent: 'fake',
    state: 'done',
    worktreeId: workspaceId,
    workspace: `wt-${index}`,
    hostId: 'local',
    paneKey: null,
    title: null
  })
  h.store.updateRun(run.id, {
    state: 'running',
    agentHandle: handle,
    workspaceId,
    worktreePath: h.dir,
    branch: `board/POL-${index}`,
    startedAt: Date.now(),
    nextPollAt: 0
  })
  return { task, run: h.store.requireRun(run.id) }
}

function taskUpdatedWithPr(h: Harness, prUrl: string): number {
  return h.events.filter((event) => event.type === 'task.updated' && event.task.prUrl === prUrl)
    .length
}

test('a slow PR backlink does not block the poll tick', async () => {
  let linkSettled = false
  let linkCalls = 0
  const h = createHarness({
    linkTimeoutMs: 1000,
    linkPr: async () => {
      linkCalls += 1
      await new Promise<void>((resolve) => setTimeout(resolve, 250))
      linkSettled = true
    }
  })
  try {
    const project = seedProject(h)
    const { task, run } = seedDueRun(h, project, 'Slow gh', 1)

    const started = Date.now()
    const observations = await h.poller.tick()
    const elapsed = Date.now() - started

    // The tick came back long before the (slow) backlink finished.
    assert.equal(linkSettled, false, 'the tick waited for the backlink')
    assert.ok(elapsed < 200, `tick took ${elapsed}ms`)
    assert.deepEqual(
      observations.map((item) => item.action),
      ['completed_by_poll']
    )

    // The run converged to its terminal state regardless of the backlink.
    const finished = h.store.getRun(run.id)
    assert.equal(finished?.state, 'completed')
    assert.equal(finished?.resultSource, 'poll')
    const updated = h.store.requireTask(task.id)
    assert.equal(updated.status, 'review')
    assert.equal(updated.unverified, true)

    await h.poller.awaitLinks()
    assert.equal(linkCalls, 1)
    assert.equal(linkSettled, true)
  } finally {
    h.close()
  }
})

test('a hanging PR backlink times out in the background without crashing the poller', async () => {
  const rejections: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    rejections.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const h = createHarness({
    linkTimeoutMs: 100,
    linkPr: async () => {
      await new Promise<void>(() => {})
    }
  })
  try {
    const project = seedProject(h)
    const { task, run } = seedDueRun(h, project, 'Hanging gh', 1)

    const observations = await h.poller.tick()
    assert.deepEqual(
      observations.map((item) => item.action),
      ['completed_by_poll']
    )
    assert.equal(h.store.getRun(run.id)?.state, 'completed')

    await h.poller.awaitLinks()

    // The timeout is recorded, but the terminal state of run and task is untouched.
    const detail = h.store.getTaskDetail(task.id)
    assert.ok(
      detail.activities.some((item) => item.kind === 'pr.link_failed'),
      'missing pr.link_failed activity'
    )
    const updated = h.store.requireTask(task.id)
    assert.equal(updated.status, 'review')
    assert.equal(updated.unverified, true)
    assert.equal(updated.prUrl ?? null, null)
    assert.deepEqual(rejections, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    h.close()
  }
})

test('a failing PR backlink keeps the terminal state of the run and the task', async () => {
  const rejections: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    rejections.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const h = createHarness({
    linkPr: async () => {
      throw new Error('gh exploded')
    }
  })
  try {
    const project = seedProject(h)
    const { task, run } = seedDueRun(h, project, 'Broken gh', 1)

    const observations = await h.poller.tick()
    assert.deepEqual(
      observations.map((item) => item.action),
      ['completed_by_poll']
    )
    await h.poller.awaitLinks()

    const finished = h.store.getRun(run.id)
    assert.equal(finished?.state, 'completed')
    assert.equal(finished?.resultSource, 'poll')
    assert.equal(finished?.lastPollError, null)
    const updated = h.store.requireTask(task.id)
    assert.equal(updated.status, 'review')
    assert.equal(updated.unverified, true)
    assert.equal(updated.attention, false)
    const detail = h.store.getTaskDetail(task.id)
    assert.ok(
      detail.activities.some((item) => item.kind === 'pr.link_failed'),
      'missing pr.link_failed activity'
    )
    assert.equal(
      detail.activities.some((item) => item.kind === 'pr.linked'),
      false
    )
    assert.deepEqual(rejections, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    h.close()
  }
})

test('one hanging backlink does not delay the reconciliation of the other due runs', async () => {
  const h = createHarness({
    linkTimeoutMs: 500,
    linkPr: async (run) => {
      if (run.branch === 'board/POL-1') await new Promise<void>(() => {})
    }
  })
  try {
    const project = seedProject(h)
    const stuck = seedDueRun(h, project, 'Stuck gh', 1)
    const healthy = seedDueRun(h, project, 'Healthy gh', 2)

    const started = Date.now()
    const observations = await h.poller.tick()
    const elapsed = Date.now() - started

    assert.equal(observations.length, 2)
    assert.ok(elapsed < 400, `tick took ${elapsed}ms`)
    assert.equal(h.store.getRun(stuck.run.id)?.state, 'completed')
    assert.equal(h.store.getRun(healthy.run.id)?.state, 'completed')
    assert.equal(h.store.requireTask(stuck.task.id).status, 'review')
    assert.equal(h.store.requireTask(healthy.task.id).status, 'review')

    await h.poller.awaitLinks()
    // The stuck run keeps its terminal state, the healthy one is untouched too.
    assert.equal(h.store.getRun(stuck.run.id)?.state, 'completed')
    assert.equal(h.store.getRun(healthy.run.id)?.state, 'completed')
  } finally {
    h.close()
  }
})

test('a successful backlink stores the PR url, records pr.linked and refreshes the card', async () => {
  const url = 'https://github.com/acme/repo/pull/9'
  const h = createHarness({
    linkPr: async (run, project, store) => {
      await linkPullRequest(store, run, project, async () =>
        JSON.stringify([{ url, number: 9, state: 'OPEN' }])
      )
    }
  })
  try {
    const project = seedProject(h)
    const { task, run } = seedDueRun(h, project, 'PR backlink', 1)

    await h.poller.tick()
    await h.poller.awaitLinks()

    const updated = h.store.requireTask(task.id)
    assert.equal(updated.prUrl, url)
    const detail = h.store.getTaskDetail(task.id)
    assert.ok(
      detail.activities.some((item) => item.kind === 'pr.linked'),
      'missing pr.linked activity'
    )
    assert.equal(taskUpdatedWithPr(h, url) >= 1, true, 'no task.updated event with the PR url')
    assert.equal(h.store.getRun(run.id)?.state, 'completed')
  } finally {
    h.close()
  }
})

test('a blocked agent publishes the attention flag to the board', async () => {
  const h = createHarness()
  try {
    const project = seedProject(h)
    const { task, run } = seedDueRun(h, project, 'blocked agent', 1)
    h.adapter.setAgentState(run.agentHandle!, 'blocked')

    await h.poller.tick()

    // The run is blocked and keeps polling ...
    const blocked = h.store.requireRun(run.id)
    assert.equal(blocked.state, 'blocked')
    assert.ok((blocked.nextPollAt ?? 0) > 0)
    // ... the task asks for attention ...
    assert.equal(h.store.requireTask(task.id).attention, true)
    // ... and the clients are told about it, otherwise the card keeps the
    // stale "no attention" badge in the UI.
    const published = h.events.filter(
      (event): event is Extract<BoardEvent, { type: 'task.updated' }> =>
        event.type === 'task.updated' && event.task.id === task.id
    )
    assert.ok(published.length >= 1, 'expected a task.updated event')
    assert.equal(published.at(-1)!.task.attention, true)
    assert.ok(
      h.events.some((event) => event.type === 'notification' && event.level === 'warning'),
      'expected a warning notification'
    )
  } finally {
    h.close()
  }
})
