import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { OrcaAdapter, OrcaAgent, Project, Run, Task } from '../../core/types.ts'
import type { BoardStore } from '../db.ts'
import type { EventBus } from '../events.ts'

const execFileAsync = promisify(execFile)

/** How many PR backlinks may be in flight at the same time. */
const MAX_PARALLEL_LINKS = 2
/** Minimum gap between two backlink attempts so a burst of finished runs cannot hammer `gh`. */
const LINK_MIN_INTERVAL_MS = 500
/** Hard ceiling for one backlink attempt. `gh` itself gives up after 15s. */
const DEFAULT_LINK_TIMEOUT_MS = 20_000

export type ChangeChecker = (run: Run, project: Project) => Promise<boolean>

export interface PollerDeps {
  store: BoardStore
  adapter: OrcaAdapter
  bus: EventBus
  pollRunningMs: number
  pollBlockedMs: number
  pollErrorMs: number
  maxRunMinutes: number
  checkChanges?: ChangeChecker
  linkPr?: (run: Run, project: Project) => Promise<void>
  /** Hard ceiling for a single background backlink attempt. */
  linkTimeoutMs?: number
  /** How many backlinks may run at the same time. */
  maxParallelLinks?: number
  /** Minimum delay between two backlink attempts. */
  linkMinIntervalMs?: number
}

export interface PollObservation {
  runId: string
  state: string
  action: string
}

interface LinkRequest {
  run: Run
  project: Project
}

type LinkOutcome = { ok: true } | { ok: false; reason: 'failed' | 'timeout'; error: Error }

export class Poller {
  private readonly deps: PollerDeps
  private running = false
  private readonly linkQueue: LinkRequest[] = []
  private readonly linkTasks = new Set<Promise<void>>()
  private readonly linkingRuns = new Set<string>()
  private activeLinks = 0
  private nextLinkAt = 0

  constructor(deps: PollerDeps) {
    this.deps = deps
  }

  async tick(nowMs = Date.now()): Promise<PollObservation[]> {
    if (this.running) return []
    this.running = true
    const observations: PollObservation[] = []
    try {
      const due = this.deps.store.listRunsDue(nowMs)
      if (due.length === 0) return observations
      const leases = due.filter((run) =>
        this.deps.store.acquirePollLease(run.id, nowMs, nowMs + 30_000)
      )
      if (leases.length === 0) return observations
      const projects = new Map(
        this.deps.store.listProjects().map((project) => [project.id, project])
      )
      const groups = new Map<string, Run[]>()
      for (const run of leases) {
        const project = projects.get(run.projectId)
        if (!project) continue
        const env = project.orcaEnvironment ?? ''
        const list = groups.get(env) ?? []
        list.push(run)
        groups.set(env, list)
      }
      for (const [env, runs] of groups) {
        let agents: OrcaAgent[]
        try {
          agents = await this.deps.adapter.listAgents(env || null)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          for (const run of runs) {
            this.deps.store.updateRun(run.id, {
              lastPollError: message,
              nextPollAt: nowMs + this.deps.pollErrorMs,
              pollLeaseUntil: null
            })
            observations.push({ runId: run.id, state: run.state, action: `poll_error: ${message}` })
          }
          continue
        }
        for (const run of runs) {
          try {
            observations.push(await this.observe(run, runs, projects, agents, nowMs))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.deps.store.updateRun(run.id, {
              lastPollError: message,
              nextPollAt: nowMs + this.deps.pollErrorMs,
              pollLeaseUntil: null
            })
            observations.push({
              runId: run.id,
              state: run.state,
              action: `observe_error: ${message}`
            })
          }
        }
      }
      return observations
    } finally {
      this.running = false
    }
  }

  private async observe(
    run: Run,
    group: Run[],
    projects: Map<string, Project>,
    agents: OrcaAgent[],
    nowMs: number
  ): Promise<PollObservation> {
    const { store, bus } = this.deps
    const project = projects.get(run.projectId)
    if (!project) {
      store.updateRun(run.id, { pollLeaseUntil: null, nextPollAt: null })
      return { runId: run.id, state: run.state, action: 'project_missing' }
    }
    const agent = this.findAgent(run, agents)
    if (!agent) {
      const startedAgo = run.startedAt ? nowMs - run.startedAt : 0
      if (startedAgo > 120_000) {
        const lost = store.updateRun(run.id, {
          state: 'lost',
          finishedAt: nowMs,
          nextPollAt: null,
          pollLeaseUntil: null,
          lastPollError: 'agent disappeared from Orca'
        })
        store.updateTask(run.taskId, { attention: true })
        bus.publish({ type: 'run.updated', run: lost })
        bus.publish({
          type: 'notification',
          level: 'warning',
          title: 'Run lost',
          body: `${project.key} run ${run.id.slice(0, 8)} disappeared from Orca`
        })
        return { runId: run.id, state: 'lost', action: 'agent_missing' }
      }
      store.updateRun(run.id, {
        pollLeaseUntil: null,
        nextPollAt: nowMs + this.deps.pollBlockedMs,
        lastPollError: 'agent not visible yet'
      })
      return { runId: run.id, state: run.state, action: 'agent_missing_wait' }
    }

    const state = agent.state.toLowerCase()
    if (state === 'working' || state === 'running' || state === 'idle') {
      store.updateRun(run.id, {
        state: 'running',
        lastSignalAt: nowMs,
        nextPollAt: nowMs + this.deps.pollRunningMs,
        pollLeaseUntil: null,
        lastPollError: null
      })
      this.checkMaxDuration(run, nowMs)
      return { runId: run.id, state: 'running', action: 'working' }
    }

    if (state === 'blocked' || state === 'waiting') {
      const wasBlocked = run.state === 'blocked'
      const blockedRun = store.updateRun(run.id, {
        state: 'blocked',
        lastSignalAt: nowMs,
        nextPollAt: nowMs + this.deps.pollBlockedMs,
        pollLeaseUntil: null,
        lastPollError: null
      })
      store.updateTask(run.taskId, { attention: true })
      // The attention flag is only useful if the board tells its clients about
      // it: without the event the card keeps the stale "no attention" badge.
      bus.publish({ type: 'run.updated', run: blockedRun })
      bus.publish({ type: 'task.updated', task: store.requireTask(run.taskId) })
      if (!wasBlocked) {
        bus.publish({
          type: 'notification',
          level: 'warning',
          title: `Agent needs attention: ${project.key}`,
          body: `${taskLabel(store, run.taskId)} is ${state}`
        })
      }
      return { runId: run.id, state: 'blocked', action: 'attention' }
    }

    if (state === 'done' || state === 'completed') {
      return await this.complete(run, project, nowMs)
    }

    store.updateRun(run.id, {
      lastSignalAt: nowMs,
      nextPollAt: nowMs + this.deps.pollRunningMs,
      pollLeaseUntil: null
    })
    return { runId: run.id, state: run.state, action: `unknown_agent_state:${state}` }
  }

  private findAgent(run: Run, agents: OrcaAgent[]): OrcaAgent | null {
    if (run.agentHandle) {
      const byHandle = agents.find((agent) => agent.orcaSessionId === run.agentHandle)
      if (byHandle) return byHandle
    }
    if (run.workspaceId) {
      const byWorkspace = agents.find((agent) => agent.worktreeId === run.workspaceId)
      if (byWorkspace) return byWorkspace
    }
    return null
  }

  private checkMaxDuration(run: Run, nowMs: number): void {
    if (!run.startedAt) return
    const limit = this.deps.maxRunMinutes * 60_000
    if (nowMs - run.startedAt <= limit) return
    const failed = this.deps.store.updateRun(run.id, {
      state: 'failed',
      finishedAt: nowMs,
      nextPollAt: null,
      lastPollError: `exceeded maxRunMinutes (${this.deps.maxRunMinutes})`
    })
    this.deps.store.updateTask(run.taskId, { attention: true })
    this.deps.bus.publish({ type: 'run.updated', run: failed })
    this.deps.bus.publish({
      type: 'notification',
      level: 'error',
      title: 'Run timed out',
      body: `run ${run.id.slice(0, 8)} exceeded ${this.deps.maxRunMinutes} minutes`
    })
  }

  private async complete(run: Run, project: Project, nowMs: number): Promise<PollObservation> {
    const { store, bus } = this.deps
    const task = store.requireTask(run.taskId)
    if (task.status === 'review' || task.status === 'done') {
      const completed = store.updateRun(run.id, {
        state: 'completed',
        finishedAt: nowMs,
        nextPollAt: null,
        pollLeaseUntil: null,
        resultSource: 'agent'
      })
      bus.publish({ type: 'run.updated', run: completed })
      if (!task.prUrl) {
        this.queuePrLink(run, project)
        bus.publish({ type: 'task.updated', task: store.requireTask(task.id) })
      }
      return { runId: run.id, state: 'completed', action: 'agent_already_reported' }
    }
    const changed = await this.hasChanges(run, project)
    if (changed) {
      const completed = store.updateRun(run.id, {
        state: 'completed',
        finishedAt: nowMs,
        nextPollAt: null,
        pollLeaseUntil: null,
        resultSource: 'poll',
        lastPollError: null
      })
      let updatedTask = task
      try {
        updatedTask = store.setTaskStatusForSystem(
          task.id,
          'review',
          'poll',
          'agent finished with changes'
        )
      } catch {
        updatedTask = store.requireTask(task.id)
      }
      updatedTask = store.updateTask(updatedTask.id, { unverified: true })
      if (!updatedTask.prUrl) this.queuePrLink(run, project)
      updatedTask = store.requireTask(updatedTask.id)
      bus.publish({ type: 'run.updated', run: completed })
      bus.publish({ type: 'task.updated', task: updatedTask })
      bus.publish({
        type: 'notification',
        level: 'info',
        title: `Ready for review: ${project.key}`,
        body: `${taskLabel(store, task.id)} completed (detected by polling)`
      })
      return { runId: run.id, state: 'completed', action: 'completed_by_poll' }
    }

    const completed = store.updateRun(run.id, {
      state: 'completed',
      finishedAt: nowMs,
      nextPollAt: null,
      pollLeaseUntil: null,
      resultSource: 'poll',
      lastPollError: 'agent finished without changes'
    })
    store.updateTask(task.id, { attention: true })
    store.addComment(task.id, {
      body: 'agent 报告完成，但没有检测到代码改动，请人工确认。',
      authorKind: 'system',
      authorRef: 'poller'
    })
    bus.publish({ type: 'run.updated', run: completed })
    bus.publish({ type: 'task.updated', task: store.requireTask(task.id) })
    bus.publish({
      type: 'notification',
      level: 'warning',
      title: `No changes: ${project.key}`,
      body: `${taskLabel(store, task.id)} finished without commits`
    })
    return { runId: run.id, state: 'completed', action: 'completed_without_changes' }
  }

  /**
   * Queue a PR backlink. The `gh pr list` call runs in the background, so a
   * slow, hanging or missing GitHub CLI can never delay the reconciliation of
   * the other runs that are due in the same tick.
   */
  private queuePrLink(run: Run, project: Project): void {
    if (!this.deps.linkPr) return
    if (this.linkingRuns.has(run.id)) return
    this.linkingRuns.add(run.id)
    this.linkQueue.push({ run, project })
    this.pumpLinks()
  }

  private pumpLinks(): void {
    const limit = Math.max(1, this.deps.maxParallelLinks ?? MAX_PARALLEL_LINKS)
    while (this.activeLinks < limit && this.linkQueue.length > 0) {
      const request = this.linkQueue.shift()
      if (!request) break
      this.activeLinks += 1
      const task = defer(() => this.runPrLink(request))
      this.linkTasks.add(task)
      const finish = (): void => {
        this.activeLinks -= 1
        this.linkingRuns.delete(request.run.id)
        this.linkTasks.delete(task)
        this.pumpLinks()
      }
      void task.then(finish, finish)
    }
  }

  private async runPrLink(request: LinkRequest): Promise<void> {
    const { run, project } = request
    const interval = Math.max(0, this.deps.linkMinIntervalMs ?? LINK_MIN_INTERVAL_MS)
    const waitMs = this.nextLinkAt - Date.now()
    if (waitMs > 0) await sleep(waitMs)
    this.nextLinkAt = Date.now() + interval
    const link = this.deps.linkPr
    if (!link) return
    let pending: Promise<void>
    try {
      pending = link(run, project)
    } catch (error) {
      this.reportPrLinkFailure(run, toError(error))
      return
    }
    const outcome = await settleLink(
      Promise.resolve(pending),
      this.deps.linkTimeoutMs ?? DEFAULT_LINK_TIMEOUT_MS
    )
    if (!outcome.ok) {
      this.reportPrLinkFailure(run, outcome.error)
      return
    }
    this.publishLinkedTask(run.taskId)
  }

  /** Tell the frontend that the card now carries a PR badge. */
  private publishLinkedTask(taskId: string): void {
    try {
      const task = this.deps.store.requireTask(taskId)
      if (!task.prUrl) return
      this.deps.bus.publish({ type: 'task.updated', task })
    } catch {
      // The board may be shutting down; a missing badge must never crash the poller.
    }
  }

  /**
   * A failed backlink is recorded as an activity only. The run and the task keep
   * the terminal state the poll cycle already gave them.
   */
  private reportPrLinkFailure(run: Run, error: Error): void {
    try {
      this.deps.store.recordActivity({
        kind: 'pr.link_failed',
        actor: 'system',
        projectId: run.projectId,
        taskId: run.taskId,
        payload: { runId: run.id, message: error.message }
      })
    } catch {
      // ignore: the board may be shutting down.
    }
  }

  /** Wait until every queued backlink has settled. */
  async awaitLinks(): Promise<void> {
    while (this.linkTasks.size > 0) {
      await Promise.allSettled([...this.linkTasks])
    }
  }

  private async hasChanges(run: Run, project: Project): Promise<boolean> {
    if (this.deps.checkChanges) return this.deps.checkChanges(run, project)
    if (!run.worktreePath) return true
    if (project.orcaHostId !== 'local') return true
    try {
      const dirty = await execFileAsync('git', ['-C', run.worktreePath, 'status', '--porcelain'], {
        timeout: 10_000
      })
      if (dirty.stdout.trim().length > 0) return true
      const log = await execFileAsync(
        'git',
        ['-C', run.worktreePath, 'log', '-1', '--format=%ct'],
        {
          timeout: 10_000
        }
      )
      const committedAt = Number(log.stdout.trim()) * 1000
      if (!Number.isFinite(committedAt)) return true
      const startedAt = run.startedAt ?? 0
      return committedAt >= startedAt - 2000
    } catch {
      // If we cannot verify, prefer human review over a false "no changes".
      return true
    }
  }
}

function taskLabel(store: BoardStore, taskId: string): string {
  const task: Task | null = store.resolveTask(taskId)
  return task?.key ?? taskId.slice(0, 8)
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Start a background job in a later macrotask. The poll tick therefore never
 * runs the link code path, not even synchronously.
 */
function defer<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    setTimeout(() => {
      fn().then(resolve, reject)
    }, 0)
  })
}

/**
 * Wait for a backlink, but never longer than `timeoutMs`. A rejected backlink is
 * reported as a failure instead of an unhandled rejection, and a backlink that
 * never settles cannot keep the process alive forever.
 */
async function settleLink(promise: Promise<void>, timeoutMs: number): Promise<LinkOutcome> {
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  const settled = promise.then(
    () => ({ ok: true }) as const,
    (error: unknown) => ({ ok: false, reason: 'failed', error: toError(error) }) as const
  )
  try {
    const result = await Promise.race([settled, timeout])
    if (result === 'timeout') {
      return { ok: false, reason: 'timeout', error: new Error('PR backlink timed out') }
    }
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}
