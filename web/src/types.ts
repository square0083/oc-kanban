export type TaskStatus = 'backlog' | 'todo' | 'doing' | 'review' | 'done'
export type TaskSourceKind = 'ui' | 'agent' | 'github' | 'api'
export type RunState =
  'queued' | 'dispatching' | 'running' | 'blocked' | 'completed' | 'failed' | 'lost'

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
  concurrency: number
  autoDispatch: boolean
  state: 'active' | 'unmapped' | 'archived'
  health?: {
    mapped: boolean
    reason: string | null
    activeRuns: number
    openTasks: number
  }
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
  resultSource: 'agent' | 'poll' | 'human' | null
  startedAt: number | null
  finishedAt: number | null
  lastSignalAt: number | null
  lastPollError: string | null
}

export interface Task {
  id: string
  projectId: string
  projectKey?: string
  key?: string
  seq: number
  title: string
  description: string
  status: TaskStatus
  priority: number
  position: number
  attention: boolean
  unverified: boolean
  assignee: { kind: 'human' | 'agent'; ref: string } | null
  labels?: string[]
  sourceKind: TaskSourceKind
  sourceUrl: string | null
  prUrl?: string | null
  createdAt: number
  updatedAt: number
  run?: Run | null
}

/**
 * Where a card should land inside a column. The server resolves `afterId` /
 * `beforeId` against the neighbouring cards of the target column and derives a
 * fractional position from them, so the frontend never has to compute an
 * absolute index.
 */
export interface TaskMoveTarget {
  afterId?: string
  beforeId?: string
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

export interface TaskDetail extends Task {
  comments: Comment[]
  activities: Activity[]
  runs: Run[]
}

export type BoardEvent =
  | { type: 'task.created'; task: Task }
  | { type: 'task.updated'; task: Task }
  | { type: 'task.moved'; taskId: string; from: TaskStatus; to: TaskStatus; position: number }
  | { type: 'task.deleted'; taskId: string }
  | { type: 'comment.created'; taskId: string; comment: Comment }
  | { type: 'run.updated'; run: Run }
  | { type: 'notification'; level: 'info' | 'warning' | 'error'; title: string; body: string }

export const STATUSES: Array<{ id: TaskStatus; label: string; accent: string }> = [
  { id: 'backlog', label: 'Backlog', accent: '#8b95a5' },
  { id: 'todo', label: 'Todo', accent: '#6ea8fe' },
  { id: 'doing', label: 'Doing', accent: '#f0b429' },
  { id: 'review', label: 'Review', accent: '#b07cff' },
  { id: 'done', label: 'Done', accent: '#4ade80' }
]

export const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  backlog: ['todo', 'doing', 'done'],
  todo: ['backlog', 'doing', 'done'],
  doing: ['todo', 'review', 'done'],
  review: ['doing', 'done'],
  done: ['review', 'todo']
}
