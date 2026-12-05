import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import type { Project, Run } from '../../core/types.ts'
import type { BoardStore } from '../db.ts'

const execFileAsync = promisify(execFile)

/** `gh pr list` must not hold the board hostage for longer than this. */
export const PR_LINK_TIMEOUT_MS = 15_000

export type PrRunner = (worktreePath: string, branch: string) => Promise<string>

export interface PrLinkOptions {
  /** Hard ceiling for the `gh` call. */
  timeoutMs?: number
}

interface PullRequestRow {
  url?: string
  number?: number
  state?: string
}

/**
 * Best-effort PR backlink for a finished run. Uses `gh pr list --head <branch>`
 * inside the worktree. Failures are silent: a missing `gh`, no PR, a timeout or
 * a remote workspace must never block task completion. Returns the PR url when
 * one was found and linked, `null` otherwise.
 */
export async function linkPullRequest(
  store: BoardStore,
  run: Run,
  project: Project,
  runner?: PrRunner,
  options: PrLinkOptions = {}
): Promise<string | null> {
  if (!run.worktreePath || !run.branch) return null
  if (project.orcaHostId !== 'local') return null
  if (!runner && !existsSync(run.worktreePath)) return null
  try {
    const stdout = runner
      ? await runner(run.worktreePath, run.branch)
      : (
          await execFileAsync(
            'gh',
            [
              'pr',
              'list',
              '--head',
              run.branch,
              '--state',
              'all',
              '--json',
              'url,number,state',
              '--limit',
              '1'
            ],
            {
              cwd: run.worktreePath,
              timeout: options.timeoutMs ?? PR_LINK_TIMEOUT_MS,
              maxBuffer: 1024 * 1024
            }
          )
        ).stdout
    const rows = JSON.parse(stdout || '[]') as PullRequestRow[]
    const url = rows[0]?.url
    if (!url) return null
    store.updateTask(run.taskId, { prUrl: url })
    store.recordActivity({
      kind: 'pr.linked',
      actor: 'system',
      projectId: run.projectId,
      taskId: run.taskId,
      payload: { url, branch: run.branch, runId: run.id }
    })
    return url
  } catch {
    return null
  }
}
