import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Task, TaskStatus } from '../../core/types.ts'
import type { BoardStore } from '../db.ts'

const execFileAsync = promisify(execFile)

export type IssueRunner = (args: string[]) => Promise<void>

/**
 * Writes a board status change back to the linked GitHub issue. Only the
 * `done <-> open` edge is mirrored; the webhook handler ignores an echo because
 * it never moves a task that is already in the target status. Failures are
 * recorded as activity but never block the move (the board remains the source
 * of truth).
 */
export async function syncIssueState(
  store: BoardStore,
  task: Task,
  from: TaskStatus,
  to: TaskStatus,
  runner?: IssueRunner
): Promise<boolean> {
  if (task.sourceKind !== 'github') return false
  const shouldClose = to === 'done' && from !== 'done'
  const shouldReopen = from === 'done' && to !== 'done'
  if (!shouldClose && !shouldReopen) return false
  const link = store.findExternalLinkForTask(task.id, 'github')
  if (!link) return false
  const hash = link.externalId.lastIndexOf('#')
  if (hash === -1) return false
  const repo = link.externalId.slice(0, hash)
  const number = link.externalId.slice(hash + 1)
  if (!repo || !number) return false
  try {
    if (runner) {
      await runner([shouldClose ? 'close' : 'reopen', number, '--repo', repo])
    } else {
      await execFileAsync(
        'gh',
        ['issue', shouldClose ? 'close' : 'reopen', number, '--repo', repo],
        {
          timeout: 15_000,
          maxBuffer: 1024 * 1024
        }
      )
    }
    store.recordActivity({
      kind: shouldClose ? 'github.issue.closed' : 'github.issue.reopened',
      actor: 'system',
      projectId: task.projectId,
      taskId: task.id,
      payload: { repo, number: Number(number) }
    })
    return true
  } catch (error) {
    store.recordActivity({
      kind: 'github.sync.failed',
      actor: 'system',
      projectId: task.projectId,
      taskId: task.id,
      payload: {
        repo,
        number: Number(number),
        message: error instanceof Error ? error.message : String(error)
      }
    })
    return false
  }
}
