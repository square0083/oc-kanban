import { useCallback, useState } from 'react'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type DroppableContainer
} from '@dnd-kit/core'
import { STATUSES, type Task, type TaskMoveTarget, type TaskStatus } from '../types.ts'

interface BoardProps {
  tasks: Task[]
  showProject: boolean
  onOpen: (ref: string) => void
  onMove: (task: Task, status: TaskStatus, target?: TaskMoveTarget) => void
  onCreate: (status: TaskStatus) => void
}

/** Payload attached to every droppable so a drop can be resolved precisely. */
type DroppableData = { kind: 'card'; task: Task } | { kind: 'column'; status: TaskStatus }

interface DropResolution {
  status: TaskStatus
  target: TaskMoveTarget
}

export function Board({ tasks, showProject, onOpen, onMove, onCreate }: BoardProps) {
  const [active, setActive] = useState<Task | null>(null)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))

  const onDragStart = (event: DragStartEvent): void => {
    setActive(tasks.find((task) => task.id === String(event.active.id)) ?? null)
  }

  const onDragEnd = (event: DragEndEvent): void => {
    setActive(null)
    const task = tasks.find((item) => item.id === String(event.active.id))
    if (!task) return
    const drop = resolveDrop(event, task, tasks)
    if (!drop) return
    onMove(task, drop.status, drop.target)
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={cardFirstCollision}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setActive(null)}
    >
      <div className="board">
        {STATUSES.map((column) => (
          <Column
            key={column.id}
            status={column.id}
            label={column.label}
            accent={column.accent}
            tasks={tasks
              .filter((task) => task.status === column.id)
              .sort((a, b) => a.position - b.position)}
            showProject={showProject}
            onOpen={onOpen}
            onCreate={onCreate}
          />
        ))}
      </div>
      <DragOverlay dropAnimation={null}>
        {active ? <CardBody task={active} showProject={showProject} overlay /> : null}
      </DragOverlay>
    </DndContext>
  )
}

interface ColumnProps {
  status: TaskStatus
  label: string
  accent: string
  tasks: Task[]
  showProject: boolean
  onOpen: (ref: string) => void
  onCreate: (status: TaskStatus) => void
}

function Column({ status, label, accent, tasks, showProject, onOpen, onCreate }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: status, data: { kind: 'column', status } })
  return (
    <section
      className={`column${isOver ? ' column-over' : ''}`}
      data-testid={`column-${status}`}
      ref={setNodeRef}
    >
      <header className="column-header">
        <span className="column-dot" style={{ background: accent }} />
        <h2>{label}</h2>
        <span className="column-count">{tasks.length}</span>
        <button className="icon-button" title={`Add to ${label}`} onClick={() => onCreate(status)}>
          +
        </button>
      </header>
      <div className="column-body">
        {tasks.map((task) => (
          <DraggableCard key={task.id} task={task} showProject={showProject} onOpen={onOpen} />
        ))}
        {tasks.length === 0 ? <p className="column-empty">Drop cards here</p> : null}
      </div>
    </section>
  )
}

function DraggableCard({
  task,
  showProject,
  onOpen
}: {
  task: Task
  showProject: boolean
  onOpen: (ref: string) => void
}) {
  const {
    attributes,
    listeners,
    setNodeRef: setDraggableNodeRef,
    transform,
    isDragging
  } = useDraggable({
    id: task.id,
    data: { task }
  })
  // Cards are droppable too: dropping onto a card targets the spot right
  // before/after that card instead of the column as a whole.
  const { setNodeRef: setDroppableNodeRef } = useDroppable({
    id: task.id,
    data: { kind: 'card', task }
  })
  const setNodeRef = useCallback(
    (node: HTMLElement | null) => {
      setDraggableNodeRef(node)
      setDroppableNodeRef(node)
    },
    [setDraggableNodeRef, setDroppableNodeRef]
  )
  const style = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : undefined
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`card${isDragging ? ' card-dragging' : ''}`}
      data-testid={`task-card-${task.key ?? task.id}`}
      data-task-id={task.id}
      {...listeners}
      {...attributes}
      onClick={() => onOpen(task.key ?? task.id)}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onOpen(task.key ?? task.id)
      }}
    >
      <CardBody task={task} showProject={showProject} />
    </div>
  )
}

export function CardBody({
  task,
  showProject,
  overlay = false
}: {
  task: Task
  showProject: boolean
  overlay?: boolean
}) {
  const run = task.run
  return (
    <>
      <div className="card-top">
        <span className="card-key">{task.key ?? task.id.slice(0, 8)}</span>
        {showProject && task.projectKey ? (
          <span className="badge project-badge">{task.projectKey}</span>
        ) : null}
        <span className="spacer" />
        {task.unverified ? (
          <span className="badge badge-warn" title="Detected by polling, not verified by the agent">
            unverified
          </span>
        ) : null}
        {task.attention ? (
          <span className="badge badge-danger" title="Needs human attention">
            attention
          </span>
        ) : null}
        {task.prUrl ? (
          <a
            className="badge pr-badge"
            href={task.prUrl}
            target="_blank"
            rel="noreferrer"
            title="Pull request"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            PR
          </a>
        ) : null}
      </div>
      <h3 className="card-title">{task.title}</h3>
      {task.labels && task.labels.length > 0 ? (
        <div className="labels">
          {task.labels.map((label) => (
            <span className="label" key={label}>
              {label}
            </span>
          ))}
        </div>
      ) : null}
      <div className="card-meta">
        <PriorityDot priority={task.priority} />
        <span className="source">{sourceIcon(task.sourceKind)}</span>
        {run ? (
          <span
            className={`run-pill run-${run.state}`}
            title={run.worktreePath ?? run.workspaceId ?? ''}
          >
            {run.state}
            {run.resultSource === 'poll' ? ' · poll' : ''}
          </span>
        ) : null}
        {task.assignee ? <span className="assignee">{task.assignee.ref}</span> : null}
        {!overlay ? <span className="spacer" /> : null}
        {!overlay ? <time className="muted">{timeAgo(task.updatedAt)}</time> : null}
      </div>
    </>
  )
}

function PriorityDot({ priority }: { priority: number }) {
  const colors = ['#ef4444', '#f59e0b', '#60a5fa', '#94a3b8']
  const names = ['urgent', 'high', 'normal', 'low']
  return (
    <span
      className="priority-dot"
      style={{ background: colors[priority] ?? colors[3] }}
      title={`priority: ${names[priority] ?? 'normal'}`}
    />
  )
}

function sourceIcon(source: Task['sourceKind']): string {
  switch (source) {
    case 'agent':
      return '🤖'
    case 'github':
      return '⌂'
    case 'ui':
      return '✋'
    default:
      return '↔'
  }
}

export function timeAgo(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (seconds < 45) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/**
 * Cards live inside their column, so both containers can contain the pointer.
 * `pointerWithin` sorts by the distance to the rectangle corners, which usually
 * favours the (smaller) card, but the winner depends on the order the
 * containers were registered in. Prefer cards explicitly so a drop always
 * resolves to the card under the pointer.
 */
const cardFirstCollision: CollisionDetection = (args) => {
  const collisions = pointerWithin(args)
  const cards = collisions.filter((collision) => {
    const container = (collision.data as { droppableContainer?: DroppableContainer } | undefined)
      ?.droppableContainer
    const data = container?.data.current as DroppableData | undefined
    return data?.kind === 'card'
  })
  return cards.length > 0 ? cards : collisions
}

/**
 * Resolves where a drag was released:
 * - dropped on a card → that card's column, before/after the card depending on
 *   which half of the card the pointer was on;
 * - dropped on the column background → that column, appended at the end.
 */
function isCardData(data: DroppableData | undefined): data is { kind: 'card'; task: Task } {
  return data?.kind === 'card'
}

function resolveDrop(event: DragEndEvent, task: Task, tasks: Task[]): DropResolution | null {
  const over = event.over
  const overData = over?.data.current as DroppableData | undefined
  const pointer = pointerPosition(event)

  if (over && isCardData(overData)) {
    return neighbourDrop(overData.task, over.rect.top + over.rect.height / 2, pointer, task)
  }

  // dnd-kit may report the column instead of the nested card. Hit test the DOM
  // so a drop on a card still resolves to that card.
  const hit = cardAtPoint(pointer.x, pointer.y, task.id)
  if (hit) {
    const neighbour = tasks.find((item) => item.id === hit.id)
    if (neighbour) {
      return neighbourDrop(neighbour, hit.rect.top + hit.rect.height / 2, pointer, task)
    }
  }

  if (overData?.kind === 'column') {
    const last = tasks
      .filter((item) => item.status === overData.status && item.id !== task.id)
      .sort((a, b) => a.position - b.position)
      .pop()
    return { status: overData.status, target: last ? { afterId: last.id } : {} }
  }

  return null
}

function neighbourDrop(
  neighbour: Task,
  middle: number,
  pointer: { x: number; y: number },
  task: Task
): DropResolution | null {
  if (neighbour.id === task.id) return null
  return {
    status: neighbour.status,
    target: pointer.y > middle ? { afterId: neighbour.id } : { beforeId: neighbour.id }
  }
}

/** Current pointer position in viewport coordinates. */
function pointerPosition(event: DragEndEvent): { x: number; y: number } {
  const activator = event.activatorEvent as Partial<MouseEvent> | undefined
  const delta = event.delta
  if (activator && typeof activator.clientX === 'number' && typeof activator.clientY === 'number') {
    return { x: activator.clientX + delta.x, y: activator.clientY + delta.y }
  }
  const translated = event.active.rect.current.translated
  if (translated) {
    return {
      x: translated.left + translated.width / 2,
      y: translated.top + translated.height / 2
    }
  }
  return { x: 0, y: 0 }
}

/** Finds the card rendered under the given viewport coordinates. */
function cardAtPoint(
  x: number,
  y: number,
  excludeId: string
): { id: string; rect: DOMRect } | null {
  if (typeof document === 'undefined') return null
  const cards = document.querySelectorAll<HTMLElement>('[data-task-id]')
  for (const card of Array.from(cards)) {
    const id = card.getAttribute('data-task-id')
    if (!id || id === excludeId) continue
    const rect = card.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return { id, rect }
    }
  }
  return null
}
