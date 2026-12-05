import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { api, ApiError } from '../api.ts'
import { STATUSES, type Project, type Task } from '../types.ts'

interface NewTaskDialogProps {
  projects: Project[]
  defaultProject: string
  defaultStatus: Task['status']
  onClose: () => void
  onCreated: (task: Task) => void
  onToast: (level: 'info' | 'warning' | 'error', title: string, body: string) => void
}

export function NewTaskDialog({
  projects,
  defaultProject,
  defaultStatus,
  onClose,
  onCreated,
  onToast
}: NewTaskDialogProps) {
  const active = projects.filter((project) => project.state !== 'archived')
  const [project, setProject] = useState(
    defaultProject !== 'all' ? defaultProject : (active[0]?.key ?? '')
  )
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [status, setStatus] = useState<Task['status']>(defaultStatus)
  const [priority, setPriority] = useState(2)
  const [labels, setLabels] = useState('')

  const create = useMutation({
    mutationFn: () =>
      api<Task>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          project,
          title: title.trim(),
          description,
          status,
          priority,
          labels: labels
            .split(',')
            .map((label) => label.trim())
            .filter(Boolean),
          sourceKind: 'ui'
        })
      }),
    onSuccess: (task) => {
      onCreated(task)
      onClose()
    },
    onError: (error) => {
      if (error instanceof ApiError) onToast('error', error.code, error.message)
      else onToast('error', 'create failed', error instanceof Error ? error.message : String(error))
    }
  })

  return (
    <div
      className="modal-scrim"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <form
        className="modal"
        data-testid="new-task-dialog"
        onSubmit={(event) => {
          event.preventDefault()
          if (title.trim() && project) create.mutate()
        }}
      >
        <header className="modal-header">
          <h2>New task</h2>
          <button type="button" className="icon-button" onClick={onClose}>
            ×
          </button>
        </header>
        {active.length === 0 ? (
          <p className="error-text">Register a project first with `orca-board project add`.</p>
        ) : null}
        <label className="field-label" htmlFor="task-project">
          Project
        </label>
        <select
          id="task-project"
          value={project}
          onChange={(event) => setProject(event.target.value)}
        >
          {active.map((item) => (
            <option key={item.key} value={item.key}>
              {item.key} — {item.name}
              {item.state === 'unmapped' ? ' (unmapped)' : ''}
            </option>
          ))}
        </select>
        <label className="field-label" htmlFor="task-title">
          Title
        </label>
        <input
          id="task-title"
          autoFocus
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Ship the thing"
          required
        />
        <label className="field-label" htmlFor="task-description">
          Description
        </label>
        <textarea
          id="task-description"
          rows={5}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Context, acceptance criteria, links…"
        />
        <div className="form-row">
          <div>
            <label className="field-label" htmlFor="task-status">
              Status
            </label>
            <select
              id="task-status"
              value={status}
              onChange={(event) => setStatus(event.target.value as Task['status'])}
            >
              {STATUSES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="task-priority">
              Priority
            </label>
            <select
              id="task-priority"
              value={priority}
              onChange={(event) => setPriority(Number(event.target.value))}
            >
              <option value={0}>Urgent</option>
              <option value={1}>High</option>
              <option value={2}>Normal</option>
              <option value={3}>Low</option>
            </select>
          </div>
        </div>
        <label className="field-label" htmlFor="task-labels">
          Labels
        </label>
        <input
          id="task-labels"
          value={labels}
          onChange={(event) => setLabels(event.target.value)}
          placeholder="bug, frontend"
        />
        <footer className="modal-footer">
          <button type="button" className="ghost-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            data-testid="create-task-submit"
            disabled={!title.trim() || !project || create.isPending}
          >
            {create.isPending ? 'Creating…' : 'Create task'}
          </button>
        </footer>
      </form>
    </div>
  )
}
