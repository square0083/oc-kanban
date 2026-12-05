import type { BoardEvent, OrcaAdapter, Project, Run, Task } from '../../core/types.ts'
import type { BoardStore } from '../db.ts'
import type { EventBus } from '../events.ts'
import { renderPrompt } from '../../core/prompt.ts'

export interface DispatcherDeps {
  store: BoardStore
  adapter: OrcaAdapter
  bus: EventBus
  pollRunningMs: number
}

export class Dispatcher {
  private readonly deps: DispatcherDeps
  private running = false
  private pendingKick = false
  private current: Promise<void> | null = null

  constructor(deps: DispatcherDeps) {
    this.deps = deps
  }

  kick(): Promise<void> {
    if (this.running) {
      this.pendingKick = true
      return this.current ?? Promise.resolve()
    }
    this.running = true
    this.current = this.runLoop().finally(() => {
      this.running = false
      this.current = null
      if (this.pendingKick) {
        this.pendingKick = false
        void this.kick()
      }
    })
    return this.current
  }

  private async runLoop(): Promise<void> {
    try {
      const runs = this.deps.store.takeQueuedRuns(20)
      for (const run of runs) {
        await this.dispatchRun(run)
      }
    } catch (error) {
      this.deps.bus.publish({
        type: 'notification',
        level: 'error',
        title: 'Dispatch loop failed',
        body: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private templateFor(project: Project): string | null {
    if (!project.promptTemplateId) return null
    return this.deps.store.getPromptTemplate(project.promptTemplateId)?.body ?? null
  }

  private async dispatchRun(run: Run): Promise<void> {
    const { store, adapter, bus } = this.deps
    let task: Task
    let project: Project
    try {
      task = store.requireTask(run.taskId)
      project = store.requireProject(run.projectId)
    } catch (error) {
      store.updateRun(run.id, {
        state: 'failed',
        finishedAt: Date.now(),
        lastPollError: error instanceof Error ? error.message : String(error)
      })
      return
    }

    if (project.state !== 'active') {
      const message =
        project.state === 'unmapped'
          ? `project ${project.key} is not mapped to an Orca repo`
          : `project ${project.key} is ${project.state}`
      store.updateRun(run.id, { state: 'failed', finishedAt: Date.now(), lastPollError: message })
      store.updateTask(task.id, { attention: true })
      this.emitRun(run.id)
      bus.publish({
        type: 'notification',
        level: 'error',
        title: `Dispatch failed: ${project.key}`,
        body: message
      })
      return
    }

    const prompt = renderPrompt({ project, task, template: this.templateFor(project) })
    try {
      const result = await adapter.createWorkspace({ project, task, prompt })
      const startedAt = Date.now()
      const updated = store.updateRun(run.id, {
        state: 'running',
        workspaceId: result.workspaceId,
        worktreePath: result.worktreePath || null,
        branch: result.branch || null,
        agentHandle: result.agentHandle || null,
        operationId: result.operationId ?? null,
        startedAt,
        lastSignalAt: startedAt,
        nextPollAt: startedAt + this.deps.pollRunningMs,
        lastPollError: null
      })
      if (task.status !== 'doing') {
        try {
          store.setTaskStatusForSystem(task.id, 'doing', 'system', 'dispatched')
        } catch {
          // the task may have moved on while dispatching; keep the run record
        }
      }
      store.recordActivity({
        kind: 'run.started',
        actor: 'system',
        projectId: project.id,
        taskId: task.id,
        payload: { runId: run.id, workspaceId: result.workspaceId, branch: result.branch }
      })
      bus.publish({ type: 'run.updated', run: updated })
      bus.publish({ type: 'task.updated', task: store.requireTask(task.id) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failed = store.updateRun(run.id, {
        state: 'failed',
        finishedAt: Date.now(),
        lastPollError: message,
        nextPollAt: null
      })
      store.updateTask(task.id, { attention: true })
      store.recordActivity({
        kind: 'run.failed',
        actor: 'system',
        projectId: project.id,
        taskId: task.id,
        payload: { runId: run.id, message }
      })
      bus.publish({ type: 'run.updated', run: failed })
      bus.publish({ type: 'task.updated', task: store.requireTask(task.id) })
      bus.publish({
        type: 'notification',
        level: 'error',
        title: `Dispatch failed: ${task.key ?? task.title}`,
        body: message
      })
    }
  }

  private emitRun(runId: string): void {
    const run = this.deps.store.getRun(runId)
    if (run) this.deps.bus.publish({ type: 'run.updated', run })
  }

  notify(event: BoardEvent): void {
    this.deps.bus.publish(event)
  }
}
