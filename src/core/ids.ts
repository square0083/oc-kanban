import { randomBytes } from 'node:crypto'
import type { RunState, TaskStatus } from './types.ts'
import { AppError } from './errors.ts'

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_LEN = 10
const RANDOM_LEN = 16

function encodeTime(time: number): string {
  let value = time
  let out = ''
  for (let i = 0; i < TIME_LEN; i += 1) {
    out = CROCKFORD[value % 32]! + out
    value = Math.floor(value / 32)
  }
  return out
}

function encodeRandom(): string {
  const bytes = randomBytes(RANDOM_LEN)
  let out = ''
  for (const byte of bytes) {
    out += CROCKFORD[byte % 32]!
  }
  return out
}

/** Monotonic-ish ULID based on millisecond time plus random suffix. */
export function newId(): string {
  return encodeTime(Date.now()) + encodeRandom()
}

export function slugify(input: string, maxLength = 48): string {
  const slug = input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '')
  return slug || 'task'
}

export function normalizeProjectKey(input: string): string {
  const key = input.trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]{1,5}$/.test(key)) {
    throw new AppError(
      'invalid_params',
      'project key must be 2-6 uppercase letters or digits, starting with a letter'
    )
  }
  return key
}

export function formatTaskKey(projectKey: string, seq: number): string {
  return `${projectKey}-${seq}`
}

/** Splits `PAY-42` or a raw ULID into a lookup reference. */
export function parseTaskRef(ref: string): {
  id?: string
  key?: { projectKey: string; seq: number }
} {
  const trimmed = ref.trim()
  const match = /^([A-Za-z][A-Za-z0-9]{1,5})-(\d+)$/.exec(trimmed)
  if (match) {
    return { key: { projectKey: match[1]!.toUpperCase(), seq: Number(match[2]) } }
  }
  return { id: trimmed }
}

export const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  backlog: ['todo', 'doing', 'done'],
  todo: ['backlog', 'doing', 'done'],
  doing: ['todo', 'review', 'done'],
  review: ['doing', 'done'],
  done: ['review', 'todo']
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (from === to) return
  if (!TASK_TRANSITIONS[from]?.includes(to)) {
    throw new AppError('invalid_transition', `cannot move task from ${from} to ${to}`, {
      from,
      to,
      allowed: TASK_TRANSITIONS[from]
    })
  }
}

export const RUN_TRANSITIONS: Record<RunState, RunState[]> = {
  queued: ['dispatching', 'failed', 'lost'],
  dispatching: ['running', 'failed', 'lost'],
  running: ['blocked', 'completed', 'failed', 'lost'],
  blocked: ['running', 'completed', 'failed', 'lost'],
  completed: [],
  failed: [],
  lost: []
}

export function assertRunTransition(from: RunState, to: RunState): void {
  if (from === to) return
  if (!RUN_TRANSITIONS[from]?.includes(to)) {
    throw new AppError('invalid_transition', `cannot move run from ${from} to ${to}`, {
      from,
      to,
      allowed: RUN_TRANSITIONS[from]
    })
  }
}

export function isRunActive(state: RunState): boolean {
  return state === 'queued' || state === 'dispatching' || state === 'running' || state === 'blocked'
}

/** Fractional index between two neighbours. */
export function positionBetween(
  prev: number | null | undefined,
  next: number | null | undefined
): number {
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
