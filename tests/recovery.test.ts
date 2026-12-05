import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openStore, type BoardStore } from '../src/server/db.ts'
import { EventBus } from '../src/server/events.ts'
import { FakeOrcaAdapter } from '../src/server/adapters/fake-orca.ts'
import { adoptOrphanWorkspaces, findWorkspaceForRun } from '../src/server/jobs/recovery.ts'
import type { CreateTaskRecord } from '../src/server/db.ts'

function withStore(
  fn: (store: BoardStore, dir: string) => void | Promise<void>
): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orca-board-recovery-'))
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

/** Simulates a crash right after Orca created the worktree, before the board stored its id. */
function crashedDispatch(store: BoardStore, title: string) {
  const project = addProject(store, 'CRASH')
  const task = store.createTask(taskInput(project.id, title))
  store.setTaskStatusForSystem(task.id, 'doing', 'system', 'test setup')
  const run = store.createRun(task.id, 'fake')
  store.updateRun(run.id, { state: 'dispatching' })
  return { project, task, run }
}

test(
  'a worktree created before a crash is adopted and polling resumes',
  withStore(async (store) => {
    const { project, task, run } = crashedDispatch(store, 'Adopt me')
    const adapter = new FakeOrcaAdapter()
    const name = adapter.taskName(project, task)
    adapter.addWorkspace({
      path: `/tmp/orca-board-fake/${name}`,
      branch: name,
      repoId: project.orcaRepoId
    })

    const recovered = store.recoverInterruptedRuns()
    assert.equal(recovered.length, 1)
    assert.equal(recovered[0]?.action, 'requeued')
    assert.equal(store.getRun(run.id)?.state, 'queued')

    const adopted = await adoptOrphanWorkspaces({
      store,
      adapter,
      bus: new EventBus(),
      runs: recovered.map((item) => item.run),
      pollRunningMs: 1000
    })
    assert.equal(adopted.length, 1)

    const after = store.getRun(run.id)
    assert.equal(after?.state, 'running')
    assert.equal(after?.workspaceId, `fake-repo::/tmp/orca-board-fake/${name}`)
    assert.equal(after?.worktreePath, `/tmp/orca-board-fake/${name}`)
    assert.equal(after?.branch, name)
    assert.equal(after?.nextPollAt !== null, true)
    assert.equal(adapter.createCalls.length, 0)
  })
)

test(
  'a run without a matching worktree stays queued',
  withStore(async (store) => {
    const { run } = crashedDispatch(store, 'No worktree')
    const adapter = new FakeOrcaAdapter()

    const recovered = store.recoverInterruptedRuns()
    const adopted = await adoptOrphanWorkspaces({
      store,
      adapter,
      bus: new EventBus(),
      runs: recovered.map((item) => item.run),
      pollRunningMs: 1000
    })
    assert.equal(adopted.length, 0)
    assert.equal(store.getRun(run.id)?.state, 'queued')
  })
)

test(
  'a worktree of another repository is not adopted',
  withStore(async (store) => {
    const { project, task, run } = crashedDispatch(store, 'Foreign worktree')
    const adapter = new FakeOrcaAdapter()
    const name = adapter.taskName(project, task)
    adapter.addWorkspace({
      path: `/tmp/orca-board-fake/${name}`,
      branch: name,
      repoId: 'another-repo'
    })

    const recovered = store.recoverInterruptedRuns()
    const adopted = await adoptOrphanWorkspaces({
      store,
      adapter,
      bus: new EventBus(),
      runs: recovered.map((item) => item.run),
      pollRunningMs: 1000
    })
    assert.equal(adopted.length, 0)
    assert.equal(store.getRun(run.id)?.state, 'queued')
  })
)

test('a workspace is found by branch, directory or display name', () => {
  const workspaces = [
    {
      id: 'a',
      repoId: 'fake-repo',
      path: '/tmp/x/OTHER-1-thing',
      branch: 'refs/heads/CRASH-1-adopt-me',
      hostId: 'local',
      displayName: null
    },
    {
      id: 'b',
      repoId: 'fake-repo',
      path: '/tmp/x/CRASH-1-adopt-me-7',
      branch: 'board/other',
      hostId: 'local',
      displayName: null
    },
    {
      id: 'c',
      repoId: 'fake-repo',
      path: '/tmp/x/unrelated',
      branch: 'board/unrelated',
      hostId: 'local',
      displayName: 'CRASH-1-adopt-me'
    }
  ]
  assert.equal(findWorkspaceForRun(workspaces, 'CRASH-1-adopt-me', 'fake-repo')?.id, 'a')
  assert.equal(findWorkspaceForRun(workspaces, 'CRASH-2-missing', 'fake-repo'), null)
  assert.equal(findWorkspaceForRun(workspaces, 'CRASH-1-adopt-me', 'other-repo'), null)
})
