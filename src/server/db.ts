import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type {
  Activity,
  Comment,
  ExternalLink,
  Project,
  PromptTemplate,
  Run,
  RunState,
  Task,
  TaskStatus,
  TaskWithDetail
} from '../core/types.ts'
import { AppError } from '../core/errors.ts'
import { assertDispatchLimit } from '../core/limits.ts'
import { migrateUp } from './migrations.ts'
import {
  assertTaskTransition,
  formatTaskKey,
  newId,
  normalizeProjectKey,
  parseTaskRef,
  positionBetween
} from '../core/ids.ts'

type Row = Record<string, unknown>

/** A run that a restart reconciled, with the action that was taken. */
export interface RecoveredRun {
  run: Run
  action: 'resumed' | 'requeued'
}

function now(): number {
  return Date.now()
}

function bool(value: unknown): boolean {
  return Number(value ?? 0) !== 0
}

function mapProject(row: Row): Project {
  return {
    id: String(row.id),
    key: String(row.key),
    name: String(row.name),
    repoPath: String(row.repo_path),
    orcaRepoId: row.orca_repo_id == null ? null : String(row.orca_repo_id),
    orcaHostId: String(row.orca_host_id ?? 'local'),
    orcaEnvironment: row.orca_environment == null ? null : String(row.orca_environment),
    defaultBaseBranch: String(row.default_base_branch ?? 'main'),
    defaultAgent: String(row.default_agent ?? 'codex'),
    promptTemplateId: row.prompt_template_id == null ? null : String(row.prompt_template_id),
    concurrency: Number(row.concurrency ?? 2),
    maxActiveRuns: row.max_active_runs == null ? null : Number(row.max_active_runs),
    autoDispatch: bool(row.auto_dispatch),
    state: String(row.state ?? 'active') as Project['state'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

function mapTask(row: Row): Task {
  const projectKey = row.project_key == null ? undefined : String(row.project_key)
  const seq = Number(row.seq)
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    seq,
    title: String(row.title),
    description: String(row.description ?? ''),
    status: String(row.status) as TaskStatus,
    priority: Number(row.priority ?? 2),
    position: Number(row.position),
    attention: bool(row.attention),
    unverified: bool(row.unverified),
    assignee:
      row.assignee_kind == null
        ? null
        : {
            kind: String(row.assignee_kind) as 'human' | 'agent',
            ref: String(row.assignee_ref ?? '')
          },
    sourceKind: String(row.source_kind ?? 'ui') as Task['sourceKind'],
    sourceExternalId: row.source_external_id == null ? null : String(row.source_external_id),
    sourceUrl: row.source_url == null ? null : String(row.source_url),
    prUrl: row.pr_url == null ? null : String(row.pr_url),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    projectKey,
    key: projectKey ? formatTaskKey(projectKey, seq) : undefined
  }
}

function mapRun(row: Row): Run {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    state: String(row.state) as RunState,
    agent: String(row.agent),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    worktreePath: row.worktree_path == null ? null : String(row.worktree_path),
    branch: row.branch == null ? null : String(row.branch),
    agentHandle: row.agent_handle == null ? null : String(row.agent_handle),
    operationId: row.operation_id == null ? null : String(row.operation_id),
    resultSource:
      row.result_source == null ? null : (String(row.result_source) as Run['resultSource']),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    lastSignalAt: row.last_signal_at == null ? null : Number(row.last_signal_at),
    nextPollAt: row.next_poll_at == null ? null : Number(row.next_poll_at),
    pollLeaseUntil: row.poll_lease_until == null ? null : Number(row.poll_lease_until),
    lastPollError: row.last_poll_error == null ? null : String(row.last_poll_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

function mapComment(row: Row): Comment {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    authorKind: String(row.author_kind) as Comment['authorKind'],
    authorRef: row.author_ref == null ? null : String(row.author_ref),
    body: String(row.body),
    createdAt: Number(row.created_at)
  }
}

function mapActivity(row: Row): Activity {
  let payload: Record<string, unknown> = {}
  try {
    payload = JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>
  } catch {
    payload = {}
  }
  return {
    id: String(row.id),
    taskId: row.task_id == null ? null : String(row.task_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    kind: String(row.kind),
    actor: String(row.actor),
    payload,
    createdAt: Number(row.created_at)
  }
}

export interface TaskFilter {
  project?: string
  status?: TaskStatus
  assignee?: string
  label?: string
  q?: string
  limit?: number
}

export interface CreateTaskRecord {
  projectId: string
  title: string
  description: string
  status: TaskStatus
  priority: number
  labels: string[]
  assigneeKind?: 'human' | 'agent' | null
  assigneeRef?: string | null
  sourceKind: Task['sourceKind']
  sourceExternalId?: string | null
  sourceUrl?: string | null
}

export class BoardStore {
  readonly db: DatabaseSync
  /**
   * Board-wide fallback for the hard cap on active runs. `null` means the
   * board does not limit projects that do not set a limit of their own.
   */
  private readonly boardMaxActiveRuns: number | null

  constructor(dbPath: string, options: { maxActiveRuns?: number | null } = {}) {
    if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    migrateUp(this.db)
    this.boardMaxActiveRuns = options.maxActiveRuns ?? null
  }

  close(): void {
    this.db.close()
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ---------- projects ----------

  listProjects(): Project[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as Row[]
    return rows.map(mapProject)
  }

  getProject(ref: string): Project | null {
    const byId = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(ref) as Row | undefined
    if (byId) return mapProject(byId)
    const byKey = this.db
      .prepare('SELECT * FROM projects WHERE key = ? COLLATE NOCASE')
      .get(ref) as Row | undefined
    if (byKey) return mapProject(byKey)
    const byName = this.db
      .prepare('SELECT * FROM projects WHERE name = ? COLLATE NOCASE')
      .get(ref) as Row | undefined
    return byName ? mapProject(byName) : null
  }

  requireProject(ref: string): Project {
    const project = this.getProject(ref)
    if (!project) throw new AppError('not_found', `project not found: ${ref}`)
    return project
  }

  findProjectForPath(cwd: string): Project | null {
    const normalized = path.resolve(cwd)
    const projects = this.listProjects()
    let best: Project | null = null
    for (const project of projects) {
      const root = path.resolve(project.repoPath)
      if (normalized === root || normalized.startsWith(`${root}${path.sep}`)) {
        if (!best || root.length > path.resolve(best.repoPath).length) best = project
      }
    }
    return best
  }

  createProject(input: {
    key: string
    name: string
    repoPath: string
    orcaRepoId?: string | null
    orcaHostId?: string
    orcaEnvironment?: string | null
    defaultBaseBranch?: string
    defaultAgent?: string
    promptTemplateId?: string | null
    concurrency?: number
    maxActiveRuns?: number | null
    autoDispatch?: boolean
  }): Project {
    const key = normalizeProjectKey(input.key)
    const existing = this.db
      .prepare('SELECT id FROM projects WHERE key = ? COLLATE NOCASE')
      .get(key)
    if (existing) throw new AppError('conflict', `project key already exists: ${key}`)
    const id = newId()
    const ts = now()
    this.db
      .prepare(
        `INSERT INTO projects
         (id,key,name,repo_path,orca_repo_id,orca_host_id,orca_environment,default_base_branch,
          default_agent,prompt_template_id,concurrency,max_active_runs,auto_dispatch,state,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        key,
        input.name,
        path.resolve(input.repoPath),
        input.orcaRepoId ?? null,
        input.orcaHostId ?? 'local',
        input.orcaEnvironment ?? null,
        input.defaultBaseBranch ?? 'main',
        input.defaultAgent ?? 'codex',
        input.promptTemplateId ?? null,
        input.concurrency ?? 2,
        input.maxActiveRuns ?? null,
        input.autoDispatch === false ? 0 : 1,
        input.orcaRepoId ? 'active' : 'unmapped',
        ts,
        ts
      )
    this.recordActivity({
      kind: 'project.created',
      actor: 'human',
      projectId: id,
      payload: { key, repoPath: input.repoPath }
    })
    return this.requireProject(id)
  }

  updateProject(
    ref: string,
    patch: {
      name?: string
      repoPath?: string
      orcaRepoId?: string | null
      orcaHostId?: string
      orcaEnvironment?: string | null
      defaultBaseBranch?: string
      defaultAgent?: string
      promptTemplateId?: string | null
      concurrency?: number
      maxActiveRuns?: number | null
      autoDispatch?: boolean
      state?: Project['state']
    }
  ): Project {
    const project = this.requireProject(ref)
    const fields: string[] = []
    const values: Array<string | number | null> = []
    const set = (column: string, value: string | number | null): void => {
      fields.push(`${column} = ?`)
      values.push(value)
    }
    if (patch.name !== undefined) set('name', patch.name)
    if (patch.repoPath !== undefined) set('repo_path', path.resolve(patch.repoPath))
    if (patch.orcaRepoId !== undefined) {
      set('orca_repo_id', patch.orcaRepoId)
      set('state', patch.orcaRepoId ? 'active' : 'unmapped')
    }
    if (patch.orcaHostId !== undefined) set('orca_host_id', patch.orcaHostId)
    if (patch.orcaEnvironment !== undefined) set('orca_environment', patch.orcaEnvironment)
    if (patch.defaultBaseBranch !== undefined) set('default_base_branch', patch.defaultBaseBranch)
    if (patch.defaultAgent !== undefined) set('default_agent', patch.defaultAgent)
    if (patch.promptTemplateId !== undefined) set('prompt_template_id', patch.promptTemplateId)
    if (patch.concurrency !== undefined) set('concurrency', patch.concurrency)
    if (patch.maxActiveRuns !== undefined) set('max_active_runs', patch.maxActiveRuns)
    if (patch.autoDispatch !== undefined) set('auto_dispatch', patch.autoDispatch ? 1 : 0)
    if (patch.state !== undefined) set('state', patch.state)
    if (fields.length === 0) return project
    set('updated_at', now())
    values.push(project.id)
    this.db.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).run(...values)
    return this.requireProject(project.id)
  }

  /** Active runs of a project: queued, dispatching, running or blocked. */
  countActiveRuns(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM runs
         WHERE project_id = ? AND state IN ('queued','dispatching','running','blocked')`
      )
      .get(projectId) as Row
    return Number(row.n)
  }

  /**
   * Throws `concurrency_limited` when one more run would push the project past
   * its hard cap. Callers use it before they touch any state, so a refused
   * dispatch leaves no half-finished card behind.
   */
  assertDispatchAllowed(project: Project): void {
    assertDispatchLimit(project.key, {
      projectLimit: project.maxActiveRuns,
      boardLimit: this.boardMaxActiveRuns,
      activeRuns: this.countActiveRuns(project.id)
    })
  }

  // ---------- tasks ----------

  private nextSeq(projectId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM tasks WHERE project_id = ?')
      .get(projectId) as Row
    return Number(row.seq)
  }

  private endPosition(projectId: string, status: TaskStatus): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(MAX(position), 0) + 1024 AS pos FROM tasks WHERE project_id = ? AND status = ?'
      )
      .get(projectId, status) as Row
    return Number(row.pos)
  }

  createTask(input: CreateTaskRecord): Task {
    const project = this.requireProject(input.projectId)
    const id = newId()
    const ts = now()
    const seq = this.nextSeq(project.id)
    const position = this.endPosition(project.id, input.status)
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO tasks
           (id,project_id,seq,title,description,status,priority,position,attention,unverified,
            assignee_kind,assignee_ref,source_kind,source_external_id,source_url,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          id,
          project.id,
          seq,
          input.title,
          input.description,
          input.status,
          input.priority,
          position,
          0,
          0,
          input.assigneeKind ?? null,
          input.assigneeRef ?? null,
          input.sourceKind,
          input.sourceExternalId ?? null,
          input.sourceUrl ?? null,
          ts,
          ts
        )
      for (const label of dedupe(input.labels)) {
        this.db
          .prepare('INSERT OR IGNORE INTO task_labels(task_id,label) VALUES (?,?)')
          .run(id, label)
      }
      this.recordActivity({
        kind: 'task.created',
        actor: input.sourceKind === 'agent' ? 'agent' : 'human',
        projectId: project.id,
        taskId: id,
        payload: { key: formatTaskKey(project.key, seq), title: input.title }
      })
    })
    return this.requireTask(id)
  }

  resolveTask(ref: string): Task | null {
    const parsed = parseTaskRef(ref)
    if (parsed.key) {
      const project = this.getProject(parsed.key.projectKey)
      if (!project) return null
      const row = this.db
        .prepare(
          `SELECT t.*, p.key AS project_key FROM tasks t
           JOIN projects p ON p.id = t.project_id
           WHERE t.project_id = ? AND t.seq = ?`
        )
        .get(project.id, parsed.key.seq) as Row | undefined
      return row ? this.attachTaskExtras(mapTask(row)) : null
    }
    const row = this.db
      .prepare(
        `SELECT t.*, p.key AS project_key FROM tasks t
         JOIN projects p ON p.id = t.project_id WHERE t.id = ?`
      )
      .get(ref) as Row | undefined
    return row ? this.attachTaskExtras(mapTask(row)) : null
  }

  requireTask(ref: string): Task {
    const task = this.resolveTask(ref)
    if (!task) throw new AppError('not_found', `task not found: ${ref}`)
    return task
  }

  private attachTaskExtras(task: Task): Task {
    const labels = this.db
      .prepare('SELECT label FROM task_labels WHERE task_id = ? ORDER BY label')
      .all(task.id) as Row[]
    task.labels = labels.map((row) => String(row.label))
    const runRow = this.db
      .prepare(
        `SELECT * FROM runs WHERE task_id = ? AND state IN ('queued','dispatching','running','blocked')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(task.id) as Row | undefined
    task.run = runRow ? mapRun(runRow) : null
    return task
  }

  listTasks(filter: TaskFilter = {}): Task[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (filter.project) {
      const project = this.requireProject(filter.project)
      where.push('t.project_id = ?')
      params.push(project.id)
    }
    if (filter.status) {
      where.push('t.status = ?')
      params.push(filter.status)
    }
    if (filter.assignee) {
      where.push('t.assignee_ref = ?')
      params.push(filter.assignee)
    }
    if (filter.label) {
      where.push('EXISTS (SELECT 1 FROM task_labels l WHERE l.task_id = t.id AND l.label = ?)')
      params.push(filter.label)
    }
    if (filter.q) {
      where.push('(t.title LIKE ? OR t.description LIKE ?)')
      const like = `%${filter.q}%`
      params.push(like, like)
    }
    const sql = `SELECT t.*, p.key AS project_key FROM tasks t
      JOIN projects p ON p.id = t.project_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY t.status, t.position ASC, t.created_at ASC
      LIMIT ?`
    params.push(filter.limit ?? 500)
    const rows = this.db.prepare(sql).all(...params) as Row[]
    const tasks = rows.map((row) => this.attachTaskExtras(mapTask(row)))
    const ids = tasks.map((task) => task.id)
    if (ids.length > 0) {
      const runRows = this.db
        .prepare(
          `SELECT * FROM runs WHERE task_id IN (${ids.map(() => '?').join(',')})
           AND state IN ('queued','dispatching','running','blocked')`
        )
        .all(...ids) as Row[]
      const byTask = new Map<string, Run>()
      for (const row of runRows) {
        const run = mapRun(row)
        byTask.set(run.taskId, run)
      }
      for (const task of tasks) {
        if (!task.run && byTask.has(task.id)) task.run = byTask.get(task.id)!
      }
    }
    return tasks
  }

  getTaskDetail(ref: string): TaskWithDetail {
    const task = this.requireTask(ref)
    const comments = this.listComments(task.id)
    const activities = this.db
      .prepare('SELECT * FROM activity WHERE task_id = ? ORDER BY created_at ASC LIMIT 200')
      .all(task.id) as Row[]
    const runs = this.db
      .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 50')
      .all(task.id) as Row[]
    return {
      ...task,
      comments,
      activities: activities.map(mapActivity),
      runs: runs.map(mapRun)
    }
  }

  updateTask(
    ref: string,
    patch: {
      title?: string
      description?: string
      priority?: number
      labels?: string[]
      attention?: boolean
      unverified?: boolean
      assigneeKind?: 'human' | 'agent' | null
      assigneeRef?: string | null
      prUrl?: string | null
    },
    actor = 'human'
  ): Task {
    const task = this.requireTask(ref)
    const fields: string[] = []
    const values: Array<string | number | null> = []
    const set = (column: string, value: string | number | null): void => {
      fields.push(`${column} = ?`)
      values.push(value)
    }
    if (patch.title !== undefined) set('title', patch.title)
    if (patch.description !== undefined) set('description', patch.description)
    if (patch.priority !== undefined) set('priority', patch.priority)
    if (patch.attention !== undefined) set('attention', patch.attention ? 1 : 0)
    if (patch.unverified !== undefined) set('unverified', patch.unverified ? 1 : 0)
    if (patch.assigneeKind !== undefined) set('assignee_kind', patch.assigneeKind)
    if (patch.assigneeRef !== undefined) set('assignee_ref', patch.assigneeRef)
    if (patch.prUrl !== undefined) set('pr_url', patch.prUrl)
    this.tx(() => {
      if (fields.length > 0) {
        set('updated_at', now())
        values.push(task.id)
        this.db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values)
      }
      if (patch.labels !== undefined) {
        this.db.prepare('DELETE FROM task_labels WHERE task_id = ?').run(task.id)
        for (const label of dedupe(patch.labels)) {
          this.db
            .prepare('INSERT OR IGNORE INTO task_labels(task_id,label) VALUES (?,?)')
            .run(task.id, label)
        }
      }
      this.recordActivity({
        kind: 'task.updated',
        actor,
        projectId: task.projectId,
        taskId: task.id,
        payload: { fields: Object.keys(patch) }
      })
    })
    return this.requireTask(task.id)
  }

  moveTask(
    ref: string,
    status: TaskStatus,
    position?: number,
    afterId?: string,
    beforeId?: string,
    actor = 'human'
  ): { task: Task; from: TaskStatus } {
    const task = this.requireTask(ref)
    const from = task.status
    assertTaskTransition(from, status)
    let nextPosition = position
    if (nextPosition == null && (afterId || beforeId)) {
      // Position relative to neighbours using the fractional index so cards keep
      // their intended order even after repeated drops.
      //
      // Positions are scoped to a column (project + status): a neighbour that
      // lives in another column cannot be used to place the card, because its
      // position belongs to a different sequence and would collide with the
      // target column. Such a neighbour is ignored and the card is appended to
      // the end of the target column instead.
      const columns: Array<{ id: string; position: number }> = (
        this.db
          .prepare(
            'SELECT id, position FROM tasks WHERE project_id = ? AND status = ? AND id != ? ORDER BY position ASC'
          )
          .all(task.projectId, status, task.id) as Row[]
      ).map((row) => ({ id: String(row.id), position: Number(row.position) }))
      // Resolve both references first: an unknown neighbour is a client error
      // and must keep failing with `not_found`.
      const after = afterId ? this.requireTask(afterId) : null
      const before = beforeId ? this.requireTask(beforeId) : null
      const afterIndex = after ? columns.findIndex((column) => column.id === after.id) : -1
      const beforeIndex = before ? columns.findIndex((column) => column.id === before.id) : -1
      if (after && before) {
        if (afterIndex !== -1 && beforeIndex !== -1) {
          const afterPosition = columns[afterIndex]!.position
          const beforePosition = columns[beforeIndex]!.position
          nextPosition = positionBetween(
            afterPosition < beforePosition ? afterPosition : beforePosition,
            afterPosition < beforePosition ? beforePosition : afterPosition
          )
        }
      } else if (after) {
        if (afterIndex !== -1) {
          const anchor = columns[afterIndex]!
          nextPosition = positionBetween(anchor.position, columns[afterIndex + 1]?.position ?? null)
        }
      } else if (before) {
        if (beforeIndex !== -1) {
          const anchor = columns[beforeIndex]!
          nextPosition = positionBetween(
            columns[beforeIndex - 1]?.position ?? null,
            anchor.position
          )
        }
      }
      if (nextPosition == null) {
        // No usable neighbour in the target column: append to the column end.
        nextPosition = this.endPosition(task.projectId, status)
      }
    }
    if (nextPosition == null) {
      nextPosition = from === status ? task.position : this.endPosition(task.projectId, status)
    }
    this.tx(() => {
      this.db
        .prepare('UPDATE tasks SET status = ?, position = ?, updated_at = ? WHERE id = ?')
        .run(status, nextPosition, now(), task.id)
      this.recordActivity({
        kind: 'task.moved',
        actor,
        projectId: task.projectId,
        taskId: task.id,
        payload: { from, to: status }
      })
    })
    return { task: this.requireTask(task.id), from }
  }

  setTaskStatusForSystem(ref: string, status: TaskStatus, actor: string, reason: string): Task {
    const task = this.requireTask(ref)
    if (task.status === status) return task
    assertTaskTransition(task.status, status)
    const position = this.endPosition(task.projectId, status)
    this.tx(() => {
      this.db
        .prepare('UPDATE tasks SET status = ?, position = ?, updated_at = ? WHERE id = ?')
        .run(status, position, now(), task.id)
      this.recordActivity({
        kind: 'task.moved',
        actor,
        projectId: task.projectId,
        taskId: task.id,
        payload: { from: task.status, to: status, reason }
      })
    })
    return this.requireTask(task.id)
  }

  addComment(
    ref: string,
    input: { body: string; authorKind: Comment['authorKind']; authorRef?: string | null }
  ): Comment {
    const task = this.requireTask(ref)
    const id = newId()
    const ts = now()
    this.db
      .prepare(
        'INSERT INTO comments(id,task_id,author_kind,author_ref,body,created_at) VALUES (?,?,?,?,?,?)'
      )
      .run(id, task.id, input.authorKind, input.authorRef ?? null, input.body, ts)
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, task.id)
    this.recordActivity({
      kind: 'comment.created',
      actor: input.authorKind,
      projectId: task.projectId,
      taskId: task.id,
      payload: { authorRef: input.authorRef ?? null }
    })
    return mapComment(this.db.prepare('SELECT * FROM comments WHERE id = ?').get(id) as Row)
  }

  listComments(taskId: string): Comment[] {
    const rows = this.db
      .prepare('SELECT * FROM comments WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Row[]
    return rows.map(mapComment)
  }

  recordActivity(input: {
    kind: string
    actor: string
    taskId?: string | null
    projectId?: string | null
    payload?: Record<string, unknown>
  }): void {
    this.db
      .prepare(
        'INSERT INTO activity(id,task_id,project_id,kind,actor,payload_json,created_at) VALUES (?,?,?,?,?,?,?)'
      )
      .run(
        newId(),
        input.taskId ?? null,
        input.projectId ?? null,
        input.kind,
        input.actor,
        JSON.stringify(input.payload ?? {}),
        now()
      )
  }

  // ---------- runs ----------

  createRun(taskRef: string, agent: string): Run {
    const task = this.requireTask(taskRef)
    const existing = this.db
      .prepare(
        `SELECT id FROM runs WHERE task_id = ? AND state IN ('queued','dispatching','running','blocked')`
      )
      .get(task.id)
    if (existing)
      throw new AppError('dispatch_in_progress', 'task already has an active run', {
        taskId: task.id
      })
    // The count and the insert are two synchronous statements, so no other
    // request can slip in between them: the hard cap cannot be overshot.
    this.assertDispatchAllowed(this.requireProject(task.projectId))
    const id = newId()
    const ts = now()
    this.db
      .prepare(
        `INSERT INTO runs(id,task_id,project_id,state,agent,created_at,updated_at,last_signal_at)
         VALUES (?,?,?,?,?,?,?,?)`
      )
      .run(id, task.id, task.projectId, 'queued', agent, ts, ts, ts)
    this.recordActivity({
      kind: 'run.queued',
      actor: 'human',
      projectId: task.projectId,
      taskId: task.id,
      payload: { runId: id, agent }
    })
    return this.requireRun(id)
  }

  requireRun(id: string): Run {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new AppError('not_found', `run not found: ${id}`)
    return mapRun(row)
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined
    return row ? mapRun(row) : null
  }

  getActiveRun(taskId: string): Run | null {
    const row = this.db
      .prepare(
        `SELECT * FROM runs WHERE task_id = ? AND state IN ('queued','dispatching','running','blocked')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(taskId) as Row | undefined
    return row ? mapRun(row) : null
  }

  listRuns(filter: { state?: RunState; project?: string; limit?: number } = {}): Run[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (filter.state) {
      where.push('state = ?')
      params.push(filter.state)
    }
    if (filter.project) {
      const project = this.requireProject(filter.project)
      where.push('project_id = ?')
      params.push(project.id)
    }
    params.push(filter.limit ?? 200)
    const rows = this.db
      .prepare(
        `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
      )
      .all(...params) as Row[]
    return rows.map(mapRun)
  }

  updateRun(
    id: string,
    patch: {
      state?: RunState
      workspaceId?: string | null
      worktreePath?: string | null
      branch?: string | null
      agentHandle?: string | null
      operationId?: string | null
      resultSource?: Run['resultSource']
      startedAt?: number | null
      finishedAt?: number | null
      lastSignalAt?: number | null
      nextPollAt?: number | null
      pollLeaseUntil?: number | null
      lastPollError?: string | null
    }
  ): Run {
    const fields: string[] = []
    const values: Array<string | number | null> = []
    const set = (column: string, value: string | number | null): void => {
      fields.push(`${column} = ?`)
      values.push(value)
    }
    if (patch.state !== undefined) set('state', patch.state)
    if (patch.workspaceId !== undefined) set('workspace_id', patch.workspaceId)
    if (patch.worktreePath !== undefined) set('worktree_path', patch.worktreePath)
    if (patch.branch !== undefined) set('branch', patch.branch)
    if (patch.agentHandle !== undefined) set('agent_handle', patch.agentHandle)
    if (patch.operationId !== undefined) set('operation_id', patch.operationId)
    if (patch.resultSource !== undefined) set('result_source', patch.resultSource)
    if (patch.startedAt !== undefined) set('started_at', patch.startedAt)
    if (patch.finishedAt !== undefined) set('finished_at', patch.finishedAt)
    if (patch.lastSignalAt !== undefined) set('last_signal_at', patch.lastSignalAt)
    if (patch.nextPollAt !== undefined) set('next_poll_at', patch.nextPollAt)
    if (patch.pollLeaseUntil !== undefined) set('poll_lease_until', patch.pollLeaseUntil)
    if (patch.lastPollError !== undefined) set('last_poll_error', patch.lastPollError)
    if (fields.length === 0) return this.requireRun(id)
    set('updated_at', now())
    values.push(id)
    this.db.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`).run(...values)
    return this.requireRun(id)
  }

  activeRunCountByProject(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT project_id, COUNT(*) AS n FROM runs
         WHERE state IN ('dispatching','running','blocked') GROUP BY project_id`
      )
      .all() as Row[]
    const map = new Map<string, number>()
    for (const row of rows) map.set(String(row.project_id), Number(row.n))
    return map
  }

  /**
   * Reconciles runs left mid-flight by a previous process. A crash while
   * `dispatching` has no owner anymore: if Orca already produced a workspace we
   * resume polling, otherwise the run goes back to the queue. This keeps the
   * single-server restart guarantee (S12) without losing work.
   *
   * The returned `action` tells the caller which runs were requeued, so it can
   * look for a worktree Orca created before the crash and adopt it.
   */
  recoverInterruptedRuns(nowMs = Date.now()): RecoveredRun[] {
    const rows = this.db.prepare(`SELECT * FROM runs WHERE state = 'dispatching'`).all() as Row[]
    const recovered: RecoveredRun[] = []
    for (const row of rows) {
      const run = mapRun(row)
      if (run.workspaceId) {
        recovered.push({
          action: 'resumed',
          run: this.updateRun(run.id, {
            state: 'running',
            startedAt: run.startedAt ?? nowMs,
            lastSignalAt: nowMs,
            nextPollAt: nowMs + 5_000,
            lastPollError: 'recovered after restart with a known workspace'
          })
        })
      } else {
        recovered.push({
          action: 'requeued',
          run: this.updateRun(run.id, {
            state: 'queued',
            nextPollAt: null,
            pollLeaseUntil: null,
            lastPollError: 'requeued after restart before dispatch completed'
          })
        })
      }
    }
    return recovered
  }

  takeQueuedRuns(limitPerTick = 20): Run[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, t.priority AS task_priority, t.position AS task_position
         FROM runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.state = 'queued'
         ORDER BY r.created_at ASC`
      )
      .all() as Row[]
    if (rows.length === 0) return []
    const active = this.activeRunCountByProject()
    const projects = new Map(this.listProjects().map((project) => [project.id, project]))
    const taken: Run[] = []
    const perProject = new Map<string, number>()
    for (const row of rows) {
      if (taken.length >= limitPerTick) break
      const projectId = String(row.project_id)
      const project = projects.get(projectId)
      if (!project) continue
      const running = active.get(projectId) ?? 0
      const already = perProject.get(projectId) ?? 0
      if (running + already >= project.concurrency) continue
      const changed = this.db
        .prepare(
          `UPDATE runs SET state = 'dispatching', updated_at = ?, last_signal_at = ?
           WHERE id = ? AND state = 'queued'`
        )
        .run(now(), now(), String(row.id))
      if (Number(changed.changes) > 0) {
        perProject.set(projectId, already + 1)
        taken.push(this.requireRun(String(row.id)))
      }
    }
    return taken
  }

  listRunsDue(nowMs: number): Run[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE state IN ('running','blocked')
           AND (next_poll_at IS NULL OR next_poll_at <= ?)
           AND (poll_lease_until IS NULL OR poll_lease_until < ?)
         ORDER BY next_poll_at ASC LIMIT 100`
      )
      .all(nowMs, nowMs) as Row[]
    return rows.map(mapRun)
  }

  /** Marks the active run for a task as completed by a given signal source. */
  completeActiveRunForTask(
    taskId: string,
    source: NonNullable<Run['resultSource']>,
    note?: string
  ): Run | null {
    const run = this.getActiveRun(taskId)
    if (!run) return null
    return this.updateRun(run.id, {
      state: 'completed',
      finishedAt: Date.now(),
      nextPollAt: null,
      pollLeaseUntil: null,
      resultSource: source,
      lastPollError: note ?? null
    })
  }

  acquirePollLease(runId: string, nowMs: number, untilMs: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE runs SET poll_lease_until = ?
         WHERE id = ? AND (poll_lease_until IS NULL OR poll_lease_until < ?)`
      )
      .run(untilMs, runId, nowMs)
    return Number(result.changes) > 0
  }

  // ---------- external links ----------

  upsertExternalLink(input: {
    taskId: string
    provider: string
    externalId: string
    url?: string | null
  }): ExternalLink {
    const existing = this.db
      .prepare('SELECT * FROM external_links WHERE provider = ? AND external_id = ?')
      .get(input.provider, input.externalId) as Row | undefined
    if (existing) {
      this.db
        .prepare('UPDATE external_links SET task_id = ?, url = ?, last_synced_at = ? WHERE id = ?')
        .run(input.taskId, input.url ?? null, now(), String(existing.id))
      return this.getExternalLink(String(existing.id))!
    }
    const id = newId()
    this.db
      .prepare(
        'INSERT INTO external_links(id,task_id,provider,external_id,url,last_synced_at) VALUES (?,?,?,?,?,?)'
      )
      .run(id, input.taskId, input.provider, input.externalId, input.url ?? null, now())
    return this.getExternalLink(id)!
  }

  getExternalLink(id: string): ExternalLink | null {
    const row = this.db.prepare('SELECT * FROM external_links WHERE id = ?').get(id) as
      Row | undefined
    if (!row) return null
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      provider: String(row.provider),
      externalId: String(row.external_id),
      url: row.url == null ? null : String(row.url),
      lastSyncedAt: row.last_synced_at == null ? null : Number(row.last_synced_at)
    }
  }

  findExternalLinkForTask(taskId: string, provider: string): ExternalLink | null {
    const row = this.db
      .prepare(
        'SELECT * FROM external_links WHERE task_id = ? AND provider = ? ORDER BY last_synced_at DESC LIMIT 1'
      )
      .get(taskId, provider) as Row | undefined
    if (!row) return null
    return this.getExternalLink(String(row.id))
  }

  findExternalLink(provider: string, externalId: string): ExternalLink | null {
    const row = this.db
      .prepare('SELECT * FROM external_links WHERE provider = ? AND external_id = ?')
      .get(provider, externalId) as Row | undefined
    if (!row) return null
    return this.getExternalLink(String(row.id))
  }

  // ---------- prompt templates ----------

  createPromptTemplate(input: {
    projectId?: string | null
    name: string
    body: string
  }): PromptTemplate {
    const id = newId()
    this.db
      .prepare(
        'INSERT INTO prompt_templates(id,project_id,name,body,created_at) VALUES (?,?,?,?,?)'
      )
      .run(id, input.projectId ?? null, input.name, input.body, now())
    return this.getPromptTemplate(id)!
  }

  getPromptTemplate(id: string): PromptTemplate | null {
    const row = this.db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(id) as
      Row | undefined
    if (!row) return null
    return {
      id: String(row.id),
      projectId: row.project_id == null ? null : String(row.project_id),
      name: String(row.name),
      body: String(row.body),
      createdAt: Number(row.created_at)
    }
  }

  listPromptTemplates(): PromptTemplate[] {
    const rows = this.db
      .prepare('SELECT * FROM prompt_templates ORDER BY created_at ASC')
      .all() as Row[]
    return rows.map((row) => this.getPromptTemplate(String(row.id))!)
  }

  // ---------- stats ----------

  projectStats(projectId: string): { activeRuns: number; openTasks: number } {
    const runs = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND state IN ('queued','dispatching','running','blocked')`
      )
      .get(projectId) as Row
    const tasks = this.db
      .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status != 'done'`)
      .get(projectId) as Row
    return { activeRuns: Number(runs.n), openTasks: Number(tasks.n) }
  }

  resetForTests(): void {
    for (const table of [
      'external_links',
      'activity',
      'comments',
      'task_labels',
      'runs',
      'tasks',
      'prompt_templates',
      'projects'
    ]) {
      this.db.exec(`DELETE FROM ${table}`)
    }
  }
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

export function openStore(
  dbPath: string,
  options: { maxActiveRuns?: number | null } = {}
): BoardStore {
  return new BoardStore(dbPath, options)
}
