import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError, connectEvents, setToken, token } from './api.ts'
import { Board } from './components/Board.tsx'
import { NewTaskDialog } from './components/NewTaskDialog.tsx'
import { TaskDrawer } from './components/TaskDrawer.tsx'
import {
  STATUSES,
  type BoardEvent,
  type Project,
  type Task,
  type TaskMoveTarget,
  type TaskStatus
} from './types.ts'

interface Toast {
  id: number
  level: 'info' | 'warning' | 'error'
  title: string
  body: string
}

type Connection = 'connecting' | 'connected' | 'disconnected'

const initialParams = new URLSearchParams(window.location.search)

export function App() {
  const [hasToken, setHasToken] = useState(Boolean(token()))
  const queryClient = useQueryClient()
  const [project, setProject] = useState<string>(initialParams.get('project') ?? 'all')
  const [selected, setSelected] = useState<string | null>(initialParams.get('task'))
  const [search, setSearch] = useState('')
  const [label, setLabel] = useState('')
  const [statusFilter, setStatusFilter] = useState<TaskStatus | ''>('')
  const [connection, setConnection] = useState<Connection>('connecting')
  const [toasts, setToasts] = useState<Toast[]>([])
  const [newTask, setNewTask] = useState<{ status: TaskStatus } | null>(null)

  const pushToast = useCallback((level: Toast['level'], title: string, body: string) => {
    const id = Date.now() + Math.random()
    setToasts((current) => [...current.slice(-4), { id, level, title, body }])
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id))
    }, 6000)
  }, [])

  const projects = useQuery({
    queryKey: ['projects'],
    queryFn: () => api<Project[]>('/api/projects'),
    enabled: hasToken,
    refetchInterval: 30_000
  })

  const tasks = useQuery({
    queryKey: ['tasks', project, search, label, statusFilter],
    queryFn: () => {
      const params = new URLSearchParams()
      if (project !== 'all') params.set('project', project)
      if (search.trim()) params.set('q', search.trim())
      if (label.trim()) params.set('label', label.trim())
      if (statusFilter) params.set('status', statusFilter)
      return api<Task[]>(`/api/tasks${params.size ? `?${params}` : ''}`)
    },
    enabled: hasToken,
    placeholderData: (previous) => previous
  })

  useEffect(() => {
    if (!hasToken) return
    const disconnect = connectEvents({
      onStatus: setConnection,
      onEvent: (event: BoardEvent) => {
        if (event.type === 'notification') {
          pushToast(event.level, event.title, event.body)
          if (/project/i.test(event.title)) {
            void queryClient.invalidateQueries({ queryKey: ['projects'] })
          }
          return
        }
        void queryClient.invalidateQueries({ queryKey: ['tasks'] })
        if (
          event.type === 'task.created' ||
          event.type === 'task.updated' ||
          event.type === 'task.deleted'
        ) {
          void queryClient.invalidateQueries({ queryKey: ['task'] })
        }
        if (event.type === 'comment.created' || event.type === 'run.updated') {
          void queryClient.invalidateQueries({ queryKey: ['task'] })
        }
      }
    })
    return disconnect
  }, [hasToken, pushToast, queryClient])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (project === 'all') params.delete('project')
    else params.set('project', project)
    if (selected) params.set('task', selected)
    else params.delete('task')
    const next = `${window.location.pathname}${params.size ? `?${params}` : ''}`
    window.history.replaceState({}, '', next)
  }, [project, selected])

  const moveTask = useCallback(
    async (task: Task, status: TaskStatus, target?: TaskMoveTarget) => {
      await queryClient.cancelQueries({ queryKey: ['tasks'] })
      const snapshots = queryClient.getQueriesData<Task[]>({ queryKey: ['tasks'] })
      queryClient.setQueriesData<Task[]>({ queryKey: ['tasks'] }, (current) => {
        if (!current) return current
        return current.map((item) =>
          item.id === task.id
            ? {
                ...item,
                status,
                position: nextPosition(current, item, status, target),
                updatedAt: Date.now()
              }
            : item
        )
      })
      try {
        await api(`/api/tasks/${encodeURIComponent(task.key ?? task.id)}/move`, {
          method: 'POST',
          body: JSON.stringify({
            status,
            ...(target?.afterId ? { afterId: target.afterId } : {}),
            ...(target?.beforeId ? { beforeId: target.beforeId } : {})
          })
        })
      } catch (error) {
        for (const [key, value] of snapshots) queryClient.setQueryData(key, value)
        if (error instanceof ApiError) {
          pushToast('error', `Cannot move ${task.key ?? ''}`, error.message)
        } else {
          pushToast('error', 'Move failed', error instanceof Error ? error.message : String(error))
        }
      } finally {
        void queryClient.invalidateQueries({ queryKey: ['tasks'] })
        void queryClient.invalidateQueries({ queryKey: ['task'] })
      }
    },
    [pushToast, queryClient]
  )

  const syncAll = async (): Promise<void> => {
    try {
      const results = (await api<Array<{ synced?: boolean; reason?: string | null }>>(
        '/api/projects/sync',
        {
          method: 'POST'
        }
      )) as Array<{ synced?: boolean; reason?: string | null }>
      const failed = results.filter((result) => !result.synced)
      if (failed.length)
        pushToast(
          'warning',
          'Some projects are unmapped',
          failed.map((item) => item.reason).join('; ')
        )
      else pushToast('info', 'Projects synced', `${results.length} projects mapped`)
      void queryClient.invalidateQueries({ queryKey: ['projects'] })
    } catch (error) {
      pushToast('error', 'Sync failed', error instanceof Error ? error.message : String(error))
    }
  }

  const allTasks = tasks.data ?? []
  const attention = allTasks.filter((task) => task.attention).length
  const projectList = useMemo(
    () => (projects.data ?? []).filter((item) => item.state !== 'archived'),
    [projects.data]
  )
  const selectedProject = projectList.find((item) => item.key === project || item.id === project)

  if (!hasToken) {
    return (
      <TokenGate
        onSubmit={(value) => {
          setToken(value)
          setHasToken(true)
        }}
      />
    )
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <span className="logo">▣</span>
          <h1>Orca Board</h1>
          <span className={`connection connection-${connection}`} title={`SSE ${connection}`} />
        </div>
        <nav className="project-tabs" aria-label="Projects" data-testid="project-tabs">
          <button
            className={`project-tab${project === 'all' ? ' active' : ''}`}
            data-testid="project-tab-all"
            onClick={() => setProject('all')}
          >
            All
            <span className="tab-count">{projectList.length}</span>
          </button>
          {projectList.map((item) => (
            <button
              key={item.id}
              className={`project-tab${project === item.key ? ' active' : ''}${
                item.state === 'unmapped' ? ' unmapped' : ''
              }`}
              data-testid={`project-tab-${item.key}`}
              onClick={() => setProject(item.key)}
              title={`${item.repoPath}${item.health?.reason ? ` — ${item.health.reason}` : ''}`}
            >
              {item.key}
              <span className="tab-name">{item.name}</span>
              {item.health?.activeRuns ? (
                <span className="tab-runs">{item.health.activeRuns}</span>
              ) : null}
            </button>
          ))}
        </nav>
        <div className="header-actions">
          <input
            className="search-input"
            placeholder="Search tasks…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button
            className="ghost-button"
            onClick={() => void syncAll()}
            title="Re-sync Orca repo mappings"
          >
            Sync
          </button>
          <button
            className="primary-button"
            data-testid="new-task-button"
            onClick={() => setNewTask({ status: 'backlog' })}
          >
            New task
          </button>
        </div>
      </header>

      <div className="filter-bar">
        <div className="filter-group">
          <label>
            Status
            <select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as TaskStatus | '')}
            >
              <option value="">All</option>
              {STATUSES.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Label
            <input
              value={label}
              placeholder="any"
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
        </div>
        <div className="summary">
          <span>{allTasks.length} cards</span>
          {attention > 0 ? (
            <span className="badge badge-danger">{attention} need attention</span>
          ) : null}
          {selectedProject && selectedProject.state === 'unmapped' ? (
            <span className="badge badge-warn" title={selectedProject.health?.reason ?? ''}>
              project unmapped
            </span>
          ) : null}
          <button className="icon-button" title="Refresh" onClick={() => void tasks.refetch()}>
            ⟳
          </button>
        </div>
      </div>

      {tasks.error ? (
        <div className="error-banner">
          <strong>
            {tasks.error instanceof ApiError ? tasks.error.code : 'failed to load tasks'}
          </strong>{' '}
          {tasks.error.message}
          <button className="ghost-button" onClick={() => void tasks.refetch()}>
            Retry
          </button>
        </div>
      ) : null}

      {tasks.isLoading ? (
        <div className="board-loading">Loading board…</div>
      ) : (
        <Board
          tasks={allTasks}
          showProject={project === 'all'}
          onOpen={setSelected}
          onMove={(task, status, target) => void moveTask(task, status, target)}
          onCreate={(status) => setNewTask({ status })}
        />
      )}

      {selected ? (
        <TaskDrawer
          key={selected}
          taskRef={selected}
          projects={projectList}
          onClose={() => setSelected(null)}
          onToast={pushToast}
        />
      ) : null}

      {newTask ? (
        <NewTaskDialog
          projects={projectList}
          defaultProject={project}
          defaultStatus={newTask.status}
          onClose={() => setNewTask(null)}
          onCreated={(task) => {
            pushToast('info', 'Task created', `${task.key ?? task.id} — ${task.title}`)
            void queryClient.invalidateQueries({ queryKey: ['tasks'] })
            setSelected(task.key ?? task.id)
          }}
          onToast={pushToast}
        />
      ) : null}

      <div className="toasts">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.level}`} data-testid="toast">
            <strong>{toast.title}</strong>
            <span>{toast.body}</span>
            <button
              className="icon-button"
              onClick={() => setToasts((current) => current.filter((item) => item.id !== toast.id))}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * Estimates the position a moved card gets inside its new column. It mirrors
 * the server side `moveTask` logic (fractional index between the neighbouring
 * cards) so the optimistic update does not jump once the server answers.
 */
function nextPosition(
  tasks: Task[],
  task: Task,
  status: TaskStatus,
  target?: TaskMoveTarget
): number {
  const afterId = target?.afterId
  const beforeId = target?.beforeId
  const columns = tasks
    .filter(
      (item) => item.projectId === task.projectId && item.status === status && item.id !== task.id
    )
    .sort((a, b) => a.position - b.position)

  if (afterId && beforeId) {
    const after = tasks.find((item) => item.id === afterId)
    const before = tasks.find((item) => item.id === beforeId)
    if (!after || !before) return Number.MAX_SAFE_INTEGER
    return positionBetween(
      Math.min(after.position, before.position),
      Math.max(after.position, before.position)
    )
  }

  if (afterId) {
    const after = tasks.find((item) => item.id === afterId)
    if (!after) return Number.MAX_SAFE_INTEGER
    const index = columns.findIndex((item) => item.id === afterId)
    if (index === -1) return positionBetween(after.position, null)
    return positionBetween(columns[index]?.position ?? null, columns[index + 1]?.position ?? null)
  }

  if (beforeId) {
    const before = tasks.find((item) => item.id === beforeId)
    if (!before) return Number.MAX_SAFE_INTEGER
    const index = columns.findIndex((item) => item.id === beforeId)
    if (index === -1) return positionBetween(null, before.position)
    return positionBetween(columns[index - 1]?.position ?? null, columns[index]?.position ?? null)
  }

  // No anchor: the card goes to the end of the target column.
  if (task.status === status) return task.position
  const end = columns.reduce((max, item) => Math.max(max, item.position), 0)
  return end + 1024
}

/** Fractional index helper, mirrors `positionBetween` on the server. */
function positionBetween(prev: number | null | undefined, next: number | null | undefined): number {
  if (prev == null && next == null) return 1024
  if (prev == null) return (next as number) - 1024
  if (next == null) return prev + 1024
  if (next > prev) {
    const gap = next - prev
    if (gap > 1e-6) return prev + gap / 2
    return prev + 1e-6
  }
  return prev + 1024
}

function TokenGate({ onSubmit }: { onSubmit: (token: string) => void }) {
  const [value, setValue] = useState('')
  useEffect(() => {
    document.title = 'Orca Board — token required'
  }, [])
  return (
    <div className="token-gate">
      <form
        className="token-card"
        onSubmit={(event) => {
          event.preventDefault()
          if (value.trim()) onSubmit(value.trim())
        }}
      >
        <h1>Orca Board</h1>
        <p className="muted">
          Paste the board token. It is stored in this browser only. Run{' '}
          <code>orca-board config</code> to see it.
        </p>
        <input
          autoFocus
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="token"
        />
        <button className="primary-button" type="submit">
          Connect
        </button>
      </form>
    </div>
  )
}
