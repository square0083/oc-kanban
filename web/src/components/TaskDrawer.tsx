import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '../api.ts'
import { STATUSES, TRANSITIONS, type Project, type TaskDetail } from '../types.ts'
import { timeAgo } from './Board.tsx'

interface TaskDrawerProps {
  taskRef: string
  projects: Project[]
  onClose: () => void
  onToast: (level: 'info' | 'warning' | 'error', title: string, body: string) => void
}

export function TaskDrawer({ taskRef, projects, onClose, onToast }: TaskDrawerProps) {
  const queryClient = useQueryClient()
  const detail = useQuery({
    queryKey: ['task', taskRef],
    queryFn: () => api<TaskDetail>(`/api/tasks/${encodeURIComponent(taskRef)}`)
  })
  const [comment, setComment] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')

  useEffect(() => {
    if (detail.data) {
      setTitle(detail.data.title)
      setDescription(detail.data.description)
    }
  }, [detail.data?.id, detail.data?.updatedAt])

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['tasks'] })
    void queryClient.invalidateQueries({ queryKey: ['task', taskRef] })
  }

  const onError = (error: unknown): void => {
    if (error instanceof ApiError) onToast('error', `${error.code}`, error.message)
    else onToast('error', 'request failed', error instanceof Error ? error.message : String(error))
  }

  const move = useMutation({
    mutationFn: (status: string) =>
      api(`/api/tasks/${encodeURIComponent(taskRef)}/move`, {
        method: 'POST',
        body: JSON.stringify({ status })
      }),
    onSuccess: refresh,
    onError
  })

  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/tasks/${encodeURIComponent(taskRef)}`, {
        method: 'PATCH',
        body: JSON.stringify(body)
      }),
    onSuccess: () => {
      onToast('info', 'Task saved', taskRef)
      refresh()
    },
    onError
  })

  const addComment = useMutation({
    mutationFn: (body: string) =>
      api(`/api/tasks/${encodeURIComponent(taskRef)}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body, authorKind: 'human' })
      }),
    onSuccess: () => {
      setComment('')
      refresh()
    },
    onError
  })

  const dispatch = useMutation({
    mutationFn: () =>
      api(`/api/tasks/${encodeURIComponent(taskRef)}/dispatch`, {
        method: 'POST',
        body: JSON.stringify({})
      }),
    onSuccess: () => {
      onToast('info', 'Dispatch queued', taskRef)
      refresh()
    },
    onError
  })

  const cancel = useMutation({
    mutationFn: () => api(`/api/tasks/${encodeURIComponent(taskRef)}/cancel`, { method: 'POST' }),
    onSuccess: () => {
      onToast('warning', 'Run cancelled', taskRef)
      refresh()
    },
    onError
  })

  const task = detail.data
  const project = projects.find((item) => item.id === task?.projectId)
  const activeRun = task?.runs.find((run) =>
    ['queued', 'dispatching', 'running', 'blocked'].includes(run.state)
  )

  return (
    <div
      className="drawer-scrim"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <aside className="drawer" aria-label="Task details" data-testid="task-drawer">
        <header className="drawer-header">
          <div>
            <span className="card-key">{task?.key ?? taskRef}</span>{' '}
            {project ? <span className="badge project-badge">{project.key}</span> : null}{' '}
            {task ? (
              <span className={`status-pill status-${task.status}`}>{task.status}</span>
            ) : null}
          </div>
          <button className="icon-button" onClick={onClose} title="Close">
            ×
          </button>
        </header>

        {detail.isLoading ? <p className="muted">Loading…</p> : null}
        {detail.error ? <p className="error-text">{detail.error.message}</p> : null}

        {task ? (
          <div className="drawer-body">
            <input
              className="title-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onBlur={() => title !== task.title && patch.mutate({ title })}
            />
            <section className="drawer-section">
              <label className="field-label">Description</label>
              <textarea
                className="description-input"
                value={description}
                rows={5}
                onChange={(event) => setDescription(event.target.value)}
                onBlur={() => description !== task.description && patch.mutate({ description })}
              />
            </section>

            <div className="drawer-meta">
              {task.prUrl ? (
                <a className="pr-link" href={task.prUrl} target="_blank" rel="noreferrer">
                  pull request ↗
                </a>
              ) : null}
              <span>priority {task.priority}</span>
              <span>source {task.sourceKind}</span>
              <span>updated {timeAgo(task.updatedAt)}</span>
              {task.unverified ? <span className="badge badge-warn">unverified</span> : null}
              {task.attention ? <span className="badge badge-danger">attention</span> : null}
            </div>

            <section className="drawer-section">
              <label className="field-label">Move to</label>
              <div className="button-row">
                {TRANSITIONS[task.status].map((status) => (
                  <button
                    key={status}
                    className="ghost-button"
                    disabled={move.isPending}
                    onClick={() => move.mutate(status)}
                  >
                    {STATUSES.find((item) => item.id === status)?.label ?? status}
                  </button>
                ))}
              </div>
            </section>

            <section className="drawer-section">
              <label className="field-label">Run</label>
              {activeRun ? (
                <div className="run-box">
                  <div>
                    <strong>{activeRun.state}</strong> · {activeRun.agent}
                    {activeRun.resultSource ? ` · ${activeRun.resultSource}` : ''}
                  </div>
                  {activeRun.branch ? <div className="mono">{activeRun.branch}</div> : null}
                  {activeRun.worktreePath ? (
                    <div className="mono muted">{activeRun.worktreePath}</div>
                  ) : null}
                  {activeRun.lastPollError ? (
                    <div className="error-text">{activeRun.lastPollError}</div>
                  ) : null}
                  <div className="button-row">
                    <button
                      className="ghost-button"
                      onClick={() => cancel.mutate()}
                      disabled={cancel.isPending}
                    >
                      Cancel run
                    </button>
                  </div>
                </div>
              ) : (
                <div className="button-row">
                  <button
                    className="ghost-button"
                    disabled={dispatch.isPending || task.status === 'done'}
                    onClick={() => dispatch.mutate()}
                  >
                    Dispatch to Orca
                  </button>
                </div>
              )}
              {task.runs.filter((run) => run.state !== 'running' && run !== activeRun).length >
              0 ? (
                <ul className="run-history">
                  {task.runs
                    .filter((run) => run !== activeRun)
                    .slice(0, 5)
                    .map((run) => (
                      <li key={run.id}>
                        <span className={`run-pill run-${run.state}`}>{run.state}</span>{' '}
                        <span className="muted">
                          {run.resultSource ? `by ${run.resultSource} · ` : ''}
                          {run.finishedAt
                            ? timeAgo(run.finishedAt)
                            : timeAgo(run.startedAt ?? task.updatedAt)}
                        </span>
                      </li>
                    ))}
                </ul>
              ) : null}
            </section>

            <section className="drawer-section">
              <label className="field-label">Comments</label>
              {task.comments.length === 0 ? <p className="muted">No comments yet.</p> : null}
              <ul className="comment-list">
                {task.comments.map((item) => (
                  <li key={item.id} className={`comment comment-${item.authorKind}`}>
                    <div className="comment-head">
                      <strong>
                        {item.authorKind === 'agent'
                          ? (item.authorRef ?? 'agent')
                          : item.authorKind}
                      </strong>
                      <time className="muted">{timeAgo(item.createdAt)}</time>
                    </div>
                    <div className="comment-body">{item.body}</div>
                  </li>
                ))}
              </ul>
              <textarea
                className="comment-input"
                data-testid="comment-input"
                placeholder="Add a comment…"
                value={comment}
                rows={3}
                onChange={(event) => setComment(event.target.value)}
              />
              <div className="button-row">
                <button
                  className="primary-button"
                  data-testid="comment-submit"
                  disabled={!comment.trim() || addComment.isPending}
                  onClick={() => addComment.mutate(comment.trim())}
                >
                  Comment
                </button>
              </div>
            </section>

            <section className="drawer-section">
              <label className="field-label">Activity</label>
              <ul className="activity-list">
                {task.activities
                  .slice()
                  .reverse()
                  .slice(0, 30)
                  .map((item) => (
                    <li key={item.id}>
                      <span className="mono">{item.kind}</span>{' '}
                      <span className="muted">
                        {item.actor} · {timeAgo(item.createdAt)}
                      </span>
                    </li>
                  ))}
              </ul>
            </section>
          </div>
        ) : null}
      </aside>
    </div>
  )
}
