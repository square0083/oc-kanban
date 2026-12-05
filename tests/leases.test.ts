import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openStore } from '../src/server/db.ts'

test('two database connections cannot both take the same poll lease', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-board-lease-'))
  const dbPath = path.join(dir, 'board.db')
  const writer = openStore(dbPath)
  const reader = openStore(dbPath)
  try {
    const project = writer.createProject({
      key: 'POL',
      name: 'polling',
      repoPath: dir,
      orcaRepoId: 'fake-repo'
    })
    const task = writer.createTask({
      projectId: project.id,
      title: 'Poll me',
      description: '',
      status: 'doing',
      priority: 2,
      labels: [],
      sourceKind: 'api'
    })
    const run = writer.createRun(task.id, 'codex')
    writer.updateRun(run.id, { state: 'running', startedAt: Date.now(), nextPollAt: 0 })

    const now = Date.now()
    assert.deepEqual(
      writer.listRunsDue(now).map((item) => item.id),
      [run.id]
    )
    assert.deepEqual(
      reader.listRunsDue(now).map((item) => item.id),
      [run.id]
    )

    assert.equal(reader.acquirePollLease(run.id, now, now + 30_000), true)
    assert.equal(writer.acquirePollLease(run.id, now, now + 30_000), false)
    assert.deepEqual(writer.listRunsDue(now + 1), [])
    assert.deepEqual(reader.listRunsDue(now + 1), [])

    // Once the lease expires the run becomes due again for either connection.
    const expired = now + 30_001
    assert.deepEqual(
      writer.listRunsDue(expired).map((item) => item.id),
      [run.id]
    )
    assert.equal(writer.acquirePollLease(run.id, expired, expired + 30_000), true)
    assert.equal(reader.acquirePollLease(run.id, expired, expired + 30_000), false)
  } finally {
    reader.close()
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('completed and queued runs are never due for polling', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-board-lease-'))
  const store = openStore(path.join(dir, 'board.db'))
  try {
    const project = store.createProject({
      key: 'NOT',
      name: 'not-due',
      repoPath: dir,
      orcaRepoId: 'fake-repo'
    })
    const makeTask = (title: string) =>
      store.createTask({
        projectId: project.id,
        title,
        description: '',
        status: 'doing',
        priority: 2,
        labels: [],
        sourceKind: 'api'
      })
    const queuedTask = makeTask('Still queued')
    const queued = store.createRun(queuedTask.id, 'codex')
    assert.equal(queued.state, 'queued')

    const doneTask = makeTask('Already done')
    const done = store.createRun(doneTask.id, 'codex')
    store.updateRun(done.id, { state: 'completed', finishedAt: Date.now(), nextPollAt: 0 })

    const runningTask = makeTask('Running')
    const running = store.createRun(runningTask.id, 'codex')
    store.updateRun(running.id, { state: 'running', startedAt: Date.now(), nextPollAt: 0 })

    assert.deepEqual(
      store.listRunsDue(Date.now()).map((item) => item.id),
      [running.id]
    )
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
