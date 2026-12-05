import type { Hono } from 'hono'
import type { AppDeps } from '../app.ts'
import { AppError } from '../../core/errors.ts'
import { ok, readJson, readQuery } from '../http.ts'
import {
  claimSchema,
  commentSchema,
  dispatchSchema,
  taskCreateSchema,
  taskListQuerySchema,
  taskMoveSchema,
  taskPatchSchema
} from '../../core/schema.ts'
import type { Project, Task } from '../../core/types.ts'
import { assertTaskTransition } from '../../core/ids.ts'
import { linkPullRequest } from '../jobs/pr.ts'
import { syncIssueState } from '../jobs/github-sync.ts'

export function registerTaskRoutes(app: Hono, deps: AppDeps): void {
  app.get('/api/tasks', (c) => {
    const query = readQuery(c, taskListQuerySchema)
    return ok(c, deps.store.listTasks(query))
  })

  app.post('/api/tasks', async (c) => {
    const input = await readJson(c, taskCreateSchema)
    const project = resolveProject(deps, input)
    // A card that starts in `doing` is dispatched right away. Refuse the whole
    // request while the project is at its hard cap, so no card is created that
    // could never get a run.
    if (input.status === 'doing' && project.autoDispatch) {
      deps.store.assertDispatchAllowed(project)
    }
    const task = deps.store.createTask({
      projectId: project.id,
      title: input.title,
      description: input.description,
      status: input.status,
      priority: input.priority,
      labels: input.labels,
      assigneeKind: input.assigneeKind ?? null,
      assigneeRef: input.assigneeRef ?? null,
      sourceKind: input.sourceKind,
      sourceExternalId: input.sourceExternalId ?? null,
      sourceUrl: input.sourceUrl ?? null
    })
    deps.bus.publish({ type: 'task.created', task })
    if (task.status === 'doing' && project.autoDispatch) {
      await ensureDispatch(deps, task, project, undefined)
    }
    return ok(c, task, 201)
  })

  app.get('/api/tasks/:ref', (c) => {
    return ok(c, deps.store.getTaskDetail(c.req.param('ref')))
  })

  app.patch('/api/tasks/:ref', async (c) => {
    const { actor, ...input } = await readJson(c, taskPatchSchema)
    const task = deps.store.updateTask(c.req.param('ref'), input, actor)
    deps.bus.publish({ type: 'task.updated', task })
    return ok(c, task)
  })

  app.post('/api/tasks/:ref/move', async (c) => {
    const input = await readJson(c, taskMoveSchema)
    // Moving a card to `doing` dispatches it. Check the hard cap before the
    // card moves: a refused dispatch must not leave a card in `doing` that has
    // no run behind it.
    if (input.status === 'doing') {
      const current = deps.store.requireTask(c.req.param('ref'))
      assertTaskTransition(current.status, input.status)
      const project = deps.store.requireProject(current.projectId)
      if (project.autoDispatch && !deps.store.getActiveRun(current.id)) {
        deps.store.assertDispatchAllowed(project)
      }
    }
    const { task, from } = deps.store.moveTask(
      c.req.param('ref'),
      input.status,
      input.position,
      input.afterId,
      input.beforeId,
      input.actor
    )
    deps.bus.publish({
      type: 'task.moved',
      taskId: task.id,
      from,
      to: task.status,
      position: task.position
    })
    if (task.status === 'review' || task.status === 'done') {
      const completed = deps.store.completeActiveRunForTask(task.id, 'agent')
      if (completed) {
        deps.bus.publish({ type: 'run.updated', run: completed })
        deps.store.recordActivity({
          kind: 'run.completed',
          actor: 'agent',
          projectId: task.projectId,
          taskId: task.id,
          payload: { runId: completed.id, source: 'agent', to: task.status }
        })
        const project = deps.store.requireProject(task.projectId)
        voidSafe(
          linkPullRequest(deps.store, completed, project).then((url) => {
            if (url)
              deps.bus.publish({ type: 'task.updated', task: deps.store.requireTask(task.id) })
          }),
          (error) => reportAsyncFailure(deps, 'pull request backlink', task, error)
        )
      }
    }
    deps.bus.publish({ type: 'task.updated', task })
    if (from !== task.status) {
      voidSafe(
        syncIssueState(deps.store, task, from, task.status).then((changed) => {
          if (changed)
            deps.bus.publish({ type: 'task.updated', task: deps.store.requireTask(task.id) })
        }),
        (error) => reportAsyncFailure(deps, 'github issue sync', task, error)
      )
    }
    if (task.status === 'doing') {
      const project = deps.store.requireProject(task.projectId)
      if (project.autoDispatch) await ensureDispatch(deps, task, project, undefined)
    }
    return ok(c, task)
  })

  app.post('/api/tasks/:ref/claim', async (c) => {
    const input = await readJson(c, claimSchema)
    let task = deps.store.requireTask(c.req.param('ref'))
    task = deps.store.updateTask(task.id, {
      assigneeKind: 'agent',
      assigneeRef: input.agent ?? 'agent'
    })
    deps.bus.publish({ type: 'task.updated', task })
    return ok(c, task)
  })

  app.post('/api/tasks/:ref/comments', async (c) => {
    const input = await readJson(c, commentSchema)
    const comment = deps.store.addComment(c.req.param('ref'), {
      body: input.body,
      authorKind: input.authorKind,
      authorRef: input.authorRef ?? null
    })
    deps.bus.publish({ type: 'comment.created', taskId: comment.taskId, comment })
    return ok(c, comment, 201)
  })

  app.post('/api/tasks/:ref/dispatch', async (c) => {
    const input = await readJson(c, dispatchSchema)
    const task = deps.store.requireTask(c.req.param('ref'))
    if (task.status === 'done') {
      throw new AppError('invalid_transition', 'cannot dispatch a completed task')
    }
    const project = deps.store.requireProject(task.projectId)
    if (project.state !== 'active') {
      throw new AppError(
        'project_unmapped',
        `project ${project.key} is not mapped to an Orca repo`,
        {
          projectId: project.id,
          state: project.state
        }
      )
    }
    const run = await ensureDispatch(deps, task, project, input.agent)
    return ok(c, run, 201)
  })

  app.post('/api/tasks/:ref/cancel', async (c) => {
    const task = deps.store.requireTask(c.req.param('ref'))
    const run = deps.store.getActiveRun(task.id)
    if (!run) throw new AppError('conflict', 'task has no active run')
    const updated = deps.store.updateRun(run.id, {
      state: 'failed',
      finishedAt: Date.now(),
      nextPollAt: null,
      pollLeaseUntil: null,
      resultSource: 'human',
      lastPollError: 'cancelled by human'
    })
    deps.store.updateTask(task.id, { attention: false })
    deps.bus.publish({ type: 'run.updated', run: updated })
    deps.bus.publish({ type: 'task.updated', task: deps.store.requireTask(task.id) })
    return ok(c, updated)
  })
}

/**
 * Fire-and-forget helper for background work started by a request. The promise
 * is deliberately not awaited, but a rejection must never escape: Node aborts
 * the whole process on unhandled rejections, so a failed PR backlink or issue
 * sync would take the board down.
 */
function voidSafe(promise: Promise<unknown>, onError: (error: unknown) => void): void {
  void promise.catch((error: unknown) => {
    try {
      onError(error)
    } catch {
      // the reporter itself must never throw
    }
  })
}

/**
 * Reports a failed background job on the board: a structured notification for
 * the UI plus an activity entry, so the failure is never swallowed silently.
 */
function reportAsyncFailure(deps: AppDeps, scope: string, task: Task, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const label = task.key ?? task.id
  deps.bus.publish({
    type: 'notification',
    level: 'error',
    title: `Background ${scope} failed`,
    body: `${label}: ${message}`
  })
  try {
    deps.store.recordActivity({
      kind: 'task.sync.failed',
      actor: 'system',
      projectId: task.projectId,
      taskId: deps.store.resolveTask(task.id) ? task.id : null,
      payload: { scope, message }
    })
  } catch {
    // The card may be gone: the notification above is the remaining trace.
  }
}

function resolveProject(
  deps: AppDeps,
  input: { project?: string; projectId?: string; cwd?: string }
): Project {
  if (input.projectId) return deps.store.requireProject(input.projectId)
  if (input.project) return deps.store.requireProject(input.project)
  if (input.cwd) {
    const byPath = deps.store.findProjectForPath(input.cwd)
    if (byPath) return byPath
    throw new AppError('invalid_params', `no project matches cwd: ${input.cwd}`, {
      hint: 'Register the project first with `orca-board project add`'
    })
  }
  if (deps.store.listProjects().length === 1) {
    const only = deps.store.listProjects()[0]
    if (only) return only
  }
  throw new AppError('invalid_params', 'project is required')
}

async function ensureDispatch(
  deps: AppDeps,
  task: Task,
  project: Project,
  agent: string | undefined
): Promise<NonNullable<Task['run']>> {
  const existing = deps.store.getActiveRun(task.id)
  if (existing) return existing
  // Refuse before the card changes: the hard cap is checked while the project
  // is still untouched.
  deps.store.assertDispatchAllowed(project)
  if (task.status === 'backlog' || task.status === 'todo') {
    deps.store.setTaskStatusForSystem(task.id, 'doing', 'system', 'dispatch requested')
  }
  const run = deps.store.createRun(task.id, agent ?? project.defaultAgent)
  deps.bus.publish({ type: 'run.updated', run })
  deps.bus.publish({ type: 'task.updated', task: deps.store.requireTask(task.id) })
  void deps.jobs.dispatcher.kick()
  return run
}
