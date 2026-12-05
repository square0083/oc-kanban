import { AppError } from './errors.ts'

/**
 * Run states that still hold a slot: the task has work in flight, so the
 * project is carrying an agent.
 */
export const ACTIVE_RUN_STATES = ['queued', 'dispatching', 'running', 'blocked'] as const

export interface DispatchLimit {
  /** Hard cap of one project, or `null` when the project sets no cap. */
  projectLimit: number | null
  /** Board-wide default, used when the project sets no cap of its own. */
  boardLimit: number | null
  /** Active runs the project currently holds. */
  activeRuns: number
}

/**
 * The effective hard cap of a project: its own limit wins, the board-wide
 * default is the fallback and `null` means "no hard limit".
 *
 * The soft limit (`project.concurrency`) caps how many agents run at the same
 * time; this one caps how much work may pile up in total. Without it the queue
 * behind a saturated project grows without bound.
 */
export function effectiveMaxActiveRuns(limit: DispatchLimit): number | null {
  return limit.projectLimit ?? limit.boardLimit ?? null
}

/**
 * Throws `concurrency_limited` (HTTP 429) when the project already holds as
 * many active runs as its hard cap allows.
 */
export function assertDispatchLimit(projectKey: string, limit: DispatchLimit): void {
  const max = effectiveMaxActiveRuns(limit)
  if (max === null || limit.activeRuns < max) return
  throw new AppError(
    'concurrency_limited',
    `project ${projectKey} already runs ${limit.activeRuns} active tasks (limit ${max}); ` +
      'finish one before starting another',
    { project: projectKey, limit: max, activeRuns: limit.activeRuns }
  )
}
