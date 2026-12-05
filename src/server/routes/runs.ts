import type { Hono } from 'hono'
import type { AppDeps } from '../app.ts'
import { ok, readQuery } from '../http.ts'
import { runQuerySchema } from '../../core/schema.ts'
import { AppError } from '../../core/errors.ts'

export function registerRunRoutes(app: Hono, deps: AppDeps): void {
  app.get('/api/runs', (c) => {
    return ok(c, deps.store.listRuns(readQuery(c, runQuerySchema)))
  })

  app.get('/api/runs/:id', (c) => {
    const run = deps.store.getRun(c.req.param('id'))
    if (!run) throw new AppError('not_found', `run not found: ${c.req.param('id')}`)
    return ok(c, run)
  })

  app.post('/api/runs/:id/cancel', (c) => {
    const run = deps.store.getRun(c.req.param('id'))
    if (!run) throw new AppError('not_found', `run not found: ${c.req.param('id')}`)
    if (!['queued', 'dispatching', 'running', 'blocked'].includes(run.state)) {
      throw new AppError('invalid_transition', `run is already ${run.state}`)
    }
    const updated = deps.store.updateRun(run.id, {
      state: 'failed',
      finishedAt: Date.now(),
      nextPollAt: null,
      pollLeaseUntil: null,
      resultSource: 'human',
      lastPollError: 'cancelled by human'
    })
    deps.store.updateTask(run.taskId, { attention: false })
    deps.bus.publish({ type: 'run.updated', run: updated })
    deps.bus.publish({ type: 'task.updated', task: deps.store.requireTask(run.taskId) })
    return ok(c, updated)
  })
}
