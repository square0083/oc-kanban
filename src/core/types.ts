export const TASK_STATUSES = ['backlog', 'todo', 'doing', 'review', 'done'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export const RUN_STATES = [
  'queued',
  'dispatching',
  'running',
  'blocked',
  'completed',
  'failed',
  'lost'
] as const
export type RunState = (typeof RUN_STATES)[number]

export const PROJECT_STATES = ['active', 'unmapped', 'archived'] as const
export type ProjectState = (typeof PROJECT_STATES)[number]

export const TASK_SOURCES = ['ui', 'agent', 'github', 'api'] as const
export type TaskSourceKind = (typeof TASK_SOURCES)[number]

export type Priority = 0 | 1 | 2 | 3

export interface Project {
  id: string
  key: string
  name: string
  repoPath: string
  orcaRepoId: string | null
  orcaHostId: string
  orcaEnvironment: string | null
  defaultBaseBranch: string
  defaultAgent: string
  promptTemplateId: string | null
  concurrency: number
  /**
   * Hard cap on the active runs of this project (queued, dispatching, running
   * or blocked). `null` means the project follows the board-wide default,
   * which is `null` as well unless one is configured.
   */
  maxActiveRuns: number | null
  autoDispatch: boolean
  state: ProjectState
  createdAt: number
  updatedAt: number
}

export interface Task {
  id: string
  projectId: string
  seq: number
  title: string
  description: string
  status: TaskStatus
  priority: number
  position: number
  attention: boolean
  unverified: boolean
  assignee: { kind: 'human' | 'agent'; ref: string } | null
  sourceKind: TaskSourceKind
  sourceExternalId: string | null
  sourceUrl: string | null
  prUrl?: string | null
  createdAt: number
  updatedAt: number
  labels?: string[]
  run?: Run | null
  projectKey?: string
  key?: string
}

export interface Run {
  id: string
  taskId: string
  projectId: string
  state: RunState
  agent: string
  workspaceId: string | null
  worktreePath: string | null
  branch: string | null
  agentHandle: string | null
  operationId: string | null
  resultSource: 'agent' | 'poll' | 'human' | null
  startedAt: number | null
  finishedAt: number | null
  lastSignalAt: number | null
  nextPollAt: number | null
  pollLeaseUntil: number | null
  lastPollError: string | null
  createdAt: number
  updatedAt: number
}

export interface Comment {
  id: string
  taskId: string
  authorKind: 'human' | 'agent' | 'system'
  authorRef: string | null
  body: string
  createdAt: number
}

export interface Activity {
  id: string
  taskId: string | null
  projectId: string | null
  kind: string
  actor: string
  payload: Record<string, unknown>
  createdAt: number
}

export interface PromptTemplate {
  id: string
  projectId: string | null
  name: string
  body: string
  createdAt: number
}

export interface ExternalLink {
  id: string
  taskId: string
  provider: string
  externalId: string
  url: string | null
  lastSyncedAt: number | null
}

export interface TaskWithDetail extends Task {
  comments: Comment[]
  activities: Activity[]
  runs: Run[]
}

export interface ProjectWithHealth extends Project {
  health: {
    mapped: boolean
    reason: string | null
    activeRuns: number
    openTasks: number
  }
}

export interface OrcaRepo {
  id: string
  path: string
  displayName: string
  kind: string
}

export interface OrcaAgent {
  orcaSessionId: string
  kind: string
  agent: string
  state: string
  worktreeId: string | null
  workspace: string | null
  hostId: string | null
  paneKey: string | null
  title: string | null
  updatedAt?: number
}

export interface OrcaWorkspace {
  id: string
  repoId: string
  path: string
  branch: string | null
  hostId: string | null
  displayName: string | null
}

export interface DispatchResult {
  workspaceId: string
  worktreePath: string
  branch: string
  agentHandle: string
  operationId?: string
}

export interface OrcaAdapter {
  readonly name: string
  listRepos(environment?: string | null): Promise<OrcaRepo[]>
  createWorkspace(input: { project: Project; task: Task; prompt: string }): Promise<DispatchResult>
  listAgents(environment?: string | null): Promise<OrcaAgent[]>
  listWorkspaces(environment?: string | null): Promise<OrcaWorkspace[]>
  showWorkspace(selector: string, environment?: string | null): Promise<OrcaWorkspace | null>
  removeWorkspace(selector: string, environment?: string | null): Promise<void>
  openTab(url: string, worktreeSelector?: string): Promise<void>
  /**
   * The deterministic worktree name used for a task. The board needs it to
   * find a worktree that Orca created before a crash.
   */
  taskName(project: Project, task: Task): string
}

export type BoardEvent =
  | { type: 'task.created'; task: Task }
  | { type: 'task.updated'; task: Task }
  | { type: 'task.moved'; taskId: string; from: TaskStatus; to: TaskStatus; position: number }
  | { type: 'task.deleted'; taskId: string }
  | { type: 'comment.created'; taskId: string; comment: Comment }
  | { type: 'run.updated'; run: Run }
  | { type: 'notification'; level: 'info' | 'warning' | 'error'; title: string; body: string }
