import type { BoardEvent } from './types.ts'

const TOKEN_KEY = 'orca-board.token'

export function resolveToken(): string {
  const url = new URL(window.location.href)
  const fromUrl = url.searchParams.get('token')
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl)
    url.searchParams.delete('token')
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
    return fromUrl
  }
  return localStorage.getItem(TOKEN_KEY) ?? ''
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token)
}

let cachedToken: string | null = null

export function token(): string {
  if (cachedToken == null) cachedToken = resolveToken()
  return cachedToken
}

export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly data: unknown

  constructor(code: string, message: string, status: number, data?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.data = data
  }
}

interface Envelope<T> {
  ok: boolean
  data: T
  error?: { code: string; message: string; data?: unknown }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      authorization: `Bearer ${token()}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(init.headers ?? {})
    }
  })
  let payload: Envelope<T> | null = null
  try {
    payload = (await response.json()) as Envelope<T>
  } catch {
    payload = null
  }
  if (!response.ok || payload?.ok === false) {
    throw new ApiError(
      payload?.error?.code ?? 'http_error',
      payload?.error?.message ?? `HTTP ${response.status}`,
      response.status,
      payload?.error?.data
    )
  }
  return payload!.data
}

export function eventsUrl(): string {
  const url = new URL('/api/events', window.location.href)
  url.searchParams.set('token', token())
  return url.toString()
}

export interface EventHandlers {
  onEvent: (event: BoardEvent) => void
  onStatus: (status: 'connecting' | 'connected' | 'disconnected') => void
}

/** EventSource wrapper with exponential backoff and a manual close. */
export function connectEvents(handlers: EventHandlers): () => void {
  let source: EventSource | null = null
  let closed = false
  let attempt = 0
  let timer: number | undefined

  const connect = (): void => {
    if (closed) return
    handlers.onStatus('connecting')
    source = new EventSource(eventsUrl())
    source.addEventListener('ready', () => {
      attempt = 0
      handlers.onStatus('connected')
    })
    source.addEventListener('board', (event) => {
      try {
        handlers.onEvent(JSON.parse((event as MessageEvent).data) as BoardEvent)
      } catch {
        // ignore malformed events
      }
    })
    source.onerror = () => {
      if (closed) return
      handlers.onStatus('disconnected')
      source?.close()
      source = null
      attempt += 1
      const delay = Math.min(15_000, 500 * 2 ** attempt)
      timer = window.setTimeout(connect, delay)
    }
  }

  connect()
  return () => {
    closed = true
    if (timer !== undefined) window.clearTimeout(timer)
    source?.close()
    handlers.onStatus('disconnected')
  }
}
