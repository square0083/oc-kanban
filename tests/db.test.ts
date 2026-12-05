import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openStore, type BoardStore } from '../src/server/db.ts'
import { AppError } from '../src/core/errors.ts'
import type { CreateTaskRecord } from '../src/server/db.ts'

function withStore(
  fn: (store: BoardStore, dir: string) => void | Promise<void>
): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orca-board-db-'))
    const store = openStore(path.join(dir, 'board.db'))
    try {
      await fn(store, dir)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function addProject(store: BoardStore, key: string, overrides: Record<string, unknown> = {}) {
  return store.createProject({
    key,
    name: key.toLowerCase(),
    repoPath: `/tmp/${key.toLowerCase()}`,
    orcaRepoId: 'fake-repo',
    ...overrides
  })
}

function taskInput(
  projectId: string,
  title: string,
  overrides: Partial<CreateTaskRecord> = {}
): CreateTaskRecord {
  return {
    projectId,
    title,
    description: '',
    status: 'todo',
    priority: 2,
    labels: [],
    sourceKind: 'api',
    ...overrides
  }
}

test(
  'task sequences are per project and start at KEY-1',
  withStore((store) => {
    const pay = addProject(store, 'PAY')
    const api = addProject(store, 'API')
    const pay1 = store.createTask(taskInput(pay.id, 'Pay one'))
    const pay2 = store.createTask(taskInput(pay.id, 'Pay two'))
    const api1 = store.createTask(taskInput(api.id, 'Api one'))
    assert.equal(pay1.seq, 1)
    assert.equal(pay1.key, 'PAY-1')
    assert.equal(pay2.seq, 2)
    assert.equal(pay2.key, 'PAY-2')
    assert.equal(api1.seq, 1)
    assert.equal(api1.key, 'API-1')
    assert.equal(store.resolveTask('PAY-2')?.id, pay2.id)
    assert.equal(store.resolveTask(pay1.id)?.key, 'PAY-1')
  })
)

test(
  'project and task queries stay isolated by project',
  withStore((store) => {
    const a = addProject(store, 'AAA')
    const b = addProject(store, 'BBB')
    const aTask = store.createTask(taskInput(a.id, 'Alpha'))
    const bTask = store.createTask(taskInput(b.id, 'Beta'))
    const onlyA = store.listTasks({ project: 'AAA' })
    const onlyB = store.listTasks({ project: b.id })
    assert.deepEqual(
      onlyA.map((task) => task.id),
      [aTask.id]
    )
    assert.deepEqual(
      onlyB.map((task) => task.id),
      [bTask.id]
    )
    const all = store.listTasks()
    assert.equal(all.length, 2)
    assert.deepEqual(new Set(all.map((task) => task.projectKey)), new Set(['AAA', 'BBB']))
  })
)

test(
  'duplicate project keys conflict case-insensitively',
  withStore((store) => {
    addProject(store, 'PAY')
    assert.throws(
      () => addProject(store, 'pay'),
      (error: unknown) => error instanceof AppError && error.code === 'conflict'
    )
    assert.throws(
      () => addProject(store, 'pAy'),
      (error: unknown) => error instanceof AppError && error.code === 'conflict'
    )
    assert.equal(store.listProjects().length, 1)
  })
)

test(
  'fractional moves can place a card before or after its neighbours',
  withStore((store) => {
    const project = addProject(store, 'ORD')
    const first = store.createTask(taskInput(project.id, 'First'))
    const second = store.createTask(taskInput(project.id, 'Second'))
    const third = store.createTask(taskInput(project.id, 'Third'))
    assert.deepEqual(
      store.listTasks({ project: 'ORD' }).map((task) => task.title),
      ['First', 'Second', 'Third']
    )

    store.moveTask(third.id, 'todo', undefined, undefined, first.id)
    let tasks = store.listTasks({ project: 'ORD' })
    assert.deepEqual(
      tasks.map((task) => task.title),
      ['Third', 'First', 'Second']
    )
    assert.ok(tasks[0]!.position < tasks[1]!.position)

    store.moveTask(third.id, 'todo', undefined, second.id)
    tasks = store.listTasks({ project: 'ORD' })
    assert.deepEqual(
      tasks.map((task) => task.title),
      ['First', 'Second', 'Third']
    )
    assert.ok(tasks[2]!.position > tasks[1]!.position)

    const moved = store.moveTask(first.id, 'backlog')
    assert.equal(moved.from, 'todo')
    assert.equal(moved.task.status, 'backlog')
    assert.equal(moved.task.position, 1024)
  })
)

test(
  'illegal task transitions are rejected by the store',
  withStore((store) => {
    const project = addProject(store, 'BAD')
    const task = store.createTask(taskInput(project.id, 'Illegal', { status: 'backlog' }))
    assert.throws(
      () => store.moveTask(task.id, 'review'),
      (error: unknown) => error instanceof AppError && error.code === 'invalid_transition'
    )
    assert.equal(store.requireTask(task.id).status, 'backlog')
  })
)

test(
  'a task can have at most one active run',
  withStore((store) => {
    const project = addProject(store, 'RUN')
    const task = store.createTask(taskInput(project.id, 'Run me'))
    const run = store.createRun(task.id, 'codex')
    assert.equal(run.state, 'queued')
    assert.throws(
      () => store.createRun(task.id, 'codex'),
      (error: unknown) => error instanceof AppError && error.code === 'dispatch_in_progress'
    )
    assert.equal(store.listRuns({ project: 'RUN' }).length, 1)
    store.updateRun(run.id, { state: 'completed', finishedAt: Date.now() })
    const next = store.createRun(task.id, 'codex')
    assert.notEqual(next.id, run.id)
    assert.equal(store.getActiveRun(task.id)?.id, next.id)
  })
)

test(
  'external link upsert is idempotent and re-points at the latest task',
  withStore((store) => {
    const project = addProject(store, 'LNK')
    const a = store.createTask(taskInput(project.id, 'From GitHub'))
    const b = store.createTask(taskInput(project.id, 'Re-pointed'))
    const first = store.upsertExternalLink({
      taskId: a.id,
      provider: 'github',
      externalId: 'acme/repo#7',
      url: 'https://example.test/7'
    })
    const second = store.upsertExternalLink({
      taskId: a.id,
      provider: 'github',
      externalId: 'acme/repo#7',
      url: 'https://example.test/7'
    })
    assert.equal(second.id, first.id)
    const repointed = store.upsertExternalLink({
      taskId: b.id,
      provider: 'github',
      externalId: 'acme/repo#7',
      url: 'https://example.test/7?updated=1'
    })
    assert.equal(repointed.id, first.id)
    const found = store.findExternalLink('github', 'acme/repo#7')
    assert.equal(found?.taskId, b.id)
    assert.equal(found?.url, 'https://example.test/7?updated=1')
    assert.ok((found?.lastSyncedAt ?? 0) > 0)
  })
)

test(
  'listRunsDue and acquirePollLease prevent double-processing',
  withStore((store) => {
    const project = addProject(store, 'POL')
    const task = store.createTask(taskInput(project.id, 'Poll me', { status: 'doing' }))
    const run = store.createRun(task.id, 'codex')
    store.updateRun(run.id, { state: 'running', startedAt: Date.now(), nextPollAt: 0 })
    const now = Date.now()
    assert.deepEqual(
      store.listRunsDue(now).map((item) => item.id),
      [run.id]
    )
    assert.equal(store.acquirePollLease(run.id, now, now + 30_000), true)
    assert.equal(store.acquirePollLease(run.id, now, now + 30_000), false)
    assert.deepEqual(store.listRunsDue(now + 1), [])
    const afterLease = now + 30_001
    assert.deepEqual(
      store.listRunsDue(afterLease).map((item) => item.id),
      [run.id]
    )
    assert.equal(store.acquirePollLease(run.id, afterLease, afterLease + 30_000), true)
  })
)

test(
  'findProjectForPath chooses the most specific registered repo',
  withStore((store) => {
    const outer = addProject(store, 'OUT', { repoPath: '/work/mono' })
    const inner = addProject(store, 'INN', { repoPath: '/work/mono/packages/app' })
    assert.equal(store.findProjectForPath('/work/mono/packages/app/src')?.id, inner.id)
    assert.equal(store.findProjectForPath('/work/mono/packages/other')?.id, outer.id)
    assert.equal(store.findProjectForPath('/work/elsewhere'), null)
  })
)

test(
  'listTasks filters by status, label and free text',
  withStore((store) => {
    const project = addProject(store, 'FLT')
    const bug = store.createTask(
      taskInput(project.id, 'Fix login', {
        status: 'backlog',
        labels: ['bug', 'auth'],
        description: 'Login fails on Safari'
      })
    )
    store.createTask(taskInput(project.id, 'Ship billing', { labels: ['feature'] }))
    assert.deepEqual(
      store.listTasks({ project: 'FLT', status: 'backlog' }).map((task) => task.id),
      [bug.id]
    )
    assert.deepEqual(
      store.listTasks({ project: 'FLT', label: 'auth' }).map((task) => task.id),
      [bug.id]
    )
    assert.deepEqual(
      store.listTasks({ project: 'FLT', q: 'Safari' }).map((task) => task.id),
      [bug.id]
    )
    assert.equal(store.listTasks({ project: 'FLT', q: 'nothing-here' }).length, 0)
    const detail = store.getTaskDetail(bug.id)
    assert.deepEqual(detail.labels, ['auth', 'bug'])
    assert.ok(detail.activities.some((activity) => activity.kind === 'task.created'))
  })
)

test(
  'task detail keeps comments and activity in creation order',
  withStore((store) => {
    const project = addProject(store, 'CMT')
    const task = store.createTask(taskInput(project.id, 'Comment me'))
    const first = store.addComment(task.id, { body: 'first', authorKind: 'agent', authorRef: 'a1' })
    const second = store.addComment(task.id, { body: 'second', authorKind: 'human' })
    const detail = store.getTaskDetail(task.id)
    assert.deepEqual(
      detail.comments.map((comment) => comment.body),
      ['first', 'second']
    )
    assert.equal(detail.comments[0]?.authorRef, 'a1')
    assert.equal(second.taskId, first.taskId)
    assert.ok(detail.activities.some((activity) => activity.kind === 'comment.created'))
  })
)

test(
  'project sync helper data is stored on createProject',
  withStore((store) => {
    const mapped = addProject(store, 'MAP')
    const unmapped = addProject(store, 'UNM', { orcaRepoId: null })
    assert.equal(mapped.state, 'active')
    assert.equal(unmapped.state, 'unmapped')
    const updated = store.updateProject(unmapped.id, { orcaRepoId: 'fake-repo' })
    assert.equal(updated.state, 'active')
    assert.equal(updated.orcaRepoId, 'fake-repo')
  })
)

test(
  'task labels are deduped and replaced on update',
  withStore((store) => {
    const project = addProject(store, 'LBL')
    const task = store.createTask(taskInput(project.id, 'Label me', { labels: ['a', 'a', 'b'] }))
    assert.deepEqual(store.requireTask(task.id).labels, ['a', 'b'])
    const updated = store.updateTask(task.id, { labels: ['c', 'c'] })
    assert.deepEqual(updated.labels, ['c'])
  })
)

test(
  'a neighbour from another column is ignored so positions stay unique',
  withStore((store) => {
    const project = addProject(store, 'XCL')
    const todoOne = store.createTask(taskInput(project.id, 'Todo one'))
    const todoTwo = store.createTask(taskInput(project.id, 'Todo two'))
    const doingOne = store.createTask(taskInput(project.id, 'Doing one', { status: 'doing' }))
    const doingTwo = store.createTask(taskInput(project.id, 'Doing two', { status: 'doing' }))

    // The drop points at a card that lives in another column. Its position
    // belongs to a different sequence, so it must not be reused here.
    store.moveTask(doingTwo.id, 'todo', undefined, doingOne.id)

    const todo = store.listTasks({ project: 'XCL', status: 'todo' })
    const positions = todo.map((task) => task.position)
    assert.equal(new Set(positions).size, positions.length)
    assert.deepEqual(
      todo.map((task) => task.title),
      ['Todo one', 'Todo two', 'Doing two']
    )
    // The card lands at the end of the target column.
    assert.equal(store.requireTask(doingTwo.id).position, 3072)
    assert.ok(todoOne.position < todoTwo.position)
  })
)

test(
  'a neighbour inside the column reorders the card without duplicating positions',
  withStore((store) => {
    const project = addProject(store, 'INS')
    const first = store.createTask(taskInput(project.id, 'First'))
    const second = store.createTask(taskInput(project.id, 'Second'))
    const third = store.createTask(taskInput(project.id, 'Third'))
    assert.deepEqual(
      store.listTasks({ project: 'INS' }).map((task) => task.position),
      [1024, 2048, 3072]
    )

    // Drop the third card right after the first one: First, Third, Second.
    store.moveTask(third.id, 'todo', undefined, first.id)

    const tasks = store.listTasks({ project: 'INS', status: 'todo' })
    assert.deepEqual(
      tasks.map((task) => task.title),
      ['First', 'Third', 'Second']
    )
    const positions = tasks.map((task) => task.position)
    assert.equal(new Set(positions).size, positions.length)
    assert.ok(positions[0]! < positions[1]! && positions[1]! < positions[2]!)
    assert.ok(positions[1]! > first.position && positions[1]! < second.position)
  })
)

test(
  'a before-neighbour from another column is ignored so positions stay unique',
  withStore((store) => {
    const project = addProject(store, 'XBC')
    store.createTask(taskInput(project.id, 'Todo one'))
    store.createTask(taskInput(project.id, 'Todo two'))
    const doingOne = store.createTask(taskInput(project.id, 'Doing one', { status: 'doing' }))
    const doingTwo = store.createTask(taskInput(project.id, 'Doing two', { status: 'doing' }))

    store.moveTask(doingTwo.id, 'todo', undefined, undefined, doingOne.id)

    const todo = store.listTasks({ project: 'XBC', status: 'todo' })
    const positions = todo.map((task) => task.position)
    assert.equal(new Set(positions).size, positions.length)
    assert.deepEqual(
      todo.map((task) => task.title),
      ['Todo one', 'Todo two', 'Doing two']
    )
    assert.equal(store.requireTask(doingTwo.id).position, 3072)
  })
)

test(
  'an unknown neighbour still fails with not_found',
  withStore((store) => {
    const project = addProject(store, 'UNK')
    const task = store.createTask(taskInput(project.id, 'Task'))
    assert.throws(
      () => store.moveTask(task.id, 'todo', undefined, 'missing-card'),
      (error: unknown) => error instanceof AppError && error.code === 'not_found'
    )
    assert.throws(
      () => store.moveTask(task.id, 'todo', undefined, undefined, 'missing-card'),
      (error: unknown) => error instanceof AppError && error.code === 'not_found'
    )
    assert.equal(store.requireTask(task.id).status, 'todo')
  })
)
