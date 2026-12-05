import type { OrcaAdapter, OrcaWorkspace, Run } from '../../core/types.ts'
import type { BoardStore } from '../db.ts'
import type { EventBus } from '../events.ts'

export interface AdoptionDeps {
  store: BoardStore
  adapter: OrcaAdapter
  bus: EventBus
  /** Runs that a restart requeued because no workspace had been recorded. */
  runs: Run[]
  pollRunningMs: number
  nowMs?: number
}

export interface AdoptedRun {
  run: Run
  workspace: OrcaWorkspace
}

/**
 * Finds the worktree that belongs to a run.
 *
 * The worktree name is deterministic (`KEY-SEQ-slug`), so a worktree that
 * Orca created before the board crashed can be recognized again even though
 * the board never recorded its id.
 */
export function findWorkspaceForRun(
  workspaces: OrcaWorkspace[],
  expectedName: string,
  repoId: string | null
): OrcaWorkspace | null {
  for (const workspace of workspaces) {
    if (repoId && workspace.repoId && workspace.repoId !== repoId) continue
    if (matchesName(workspace, expectedName)) return workspace
  }
  return null
}

/**
 * True when a workspace was created for the expected worktree name.
 *
 * Orca names the branch after the worktree, and the checkout lives in a
 * directory with the same name, so both are checked. The trailing `-<n>`
 * suffix of the fake adapter's path is tolerated as well.
 */
function matchesName(workspace: OrcaWorkspace, expectedName: string): boolean {
  const branch = workspace.branch?.split('/').pop() ?? ''
  if (branch === expectedName) return true
  const dir = workspace.path.split('/').pop() ?? ''
  if (dir === expectedName) return true
  if (dir.startsWith(`${expectedName}-`)) return true
  if (workspace.displayName === expectedName) return true
  return false
}

/**
 * Adopts worktrees that Orca created before the board crashed.
 *
 * `orca worktree create` makes the worktree and launches the agent in one
 * call, so a crash right after it returns leaves a live worktree that the
 * board knows nothing about. Re-dispatching that run fails, because Orca
 * refuses to create a second worktree with the same name. Instead of leaving
 * the operator with an orphan, the board looks the worktree up by name and
 * resumes polling it.
 */
export async function adoptOrphanWorkspaces(deps: AdoptionDeps): Promise<AdoptedRun[]> {
  const { store, adapter, bus, runs, pollRunningMs } = deps
  const nowMs = deps.nowMs ?? Date.now()
  if (runs.length === 0) return []

  const adopted: AdoptedRun[] = []
  const listed = new Map<string, OrcaWorkspace[] | null>()

  for (const run of runs) {
    let task
    let project
    try {
      task = store.requireTask(run.taskId)
      project = store.requireProject(run.projectId)
    } catch {
      continue
    }
    if (!project.orcaRepoId) continue

    const cacheKey = `${project.orcaEnvironment ?? ''}:${project.orcaRepoId}`
    if (!listed.has(cacheKey)) {
      listed.set(cacheKey, await listWorkspaces(adapter, project.orcaEnvironment))
    }
    const workspaces = listed.get(cacheKey)
    if (!workspaces) continue

    const expectedName = adapter.taskName(project, task)
    const workspace = findWorkspaceForRun(workspaces, expectedName, project.orcaRepoId)
    if (!workspace) continue

    const updated = store.updateRun(run.id, {
      state: 'running',
      workspaceId: workspace.id,
      worktreePath: workspace.path,
      branch: workspace.branch,
      startedAt: run.startedAt ?? nowMs,
      lastSignalAt: nowMs,
      nextPollAt: nowMs + pollRunningMs,
      pollLeaseUntil: null,
      lastPollError: 'adopted the worktree Orca created before the crash'
    })
    bus.publish({ type: 'run.updated', run: updated })
    bus.publish({
      type: 'notification',
      level: 'warning',
      title: 'Adopted an orphaned worktree',
      body: `${task.key ?? task.id} continues in ${workspace.path}`
    })
    adopted.push({ run: updated, workspace })
  }

  return adopted
}

async function listWorkspaces(
  adapter: OrcaAdapter,
  environment: string | null
): Promise<OrcaWorkspace[] | null> {
  try {
    return await adapter.listWorkspaces(environment)
  } catch {
    // The Orca CLI may be missing or broken. The run stays queued and is
    // dispatched normally; the operator sees the dispatch error instead.
    return null
  }
}
