import type { Comment, Project, Run } from '../core/types.ts'

export interface ApiEnvelope<T> {
  ok: boolean
  data: T
  error?: { code: string; message: string; data?: unknown }
}

export class BoardApiError extends Error {
  readonly code: string
  readonly status: number
  readonly data: unknown

  constructor(code: string, message: string, status: number, data?: unknown) {
    super(message)
    this.name = 'BoardApiError'
    this.code = code
    this.status = status
    this.data = data
  }
}

export class BoardClient {
  readonly baseUrl: string
  readonly token: string

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.token = token
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    let payload: ApiEnvelope<T>
    try {
      payload = (await response.json()) as ApiEnvelope<T>
    } catch {
      throw new BoardApiError('invalid_response', `HTTP ${response.status}`, response.status)
    }
    if (!response.ok || payload.ok === false) {
      throw new BoardApiError(
        payload.error?.code ?? 'http_error',
        payload.error?.message ?? `HTTP ${response.status}`,
        response.status,
        payload.error?.data
      )
    }
    return payload.data
  }

  listProjects(): Promise<Project[]> {
    return this.request('GET', '/api/projects')
  }

  createProject(input: Record<string, unknown>): Promise<Project> {
    return this.request('POST', '/api/projects', input)
  }

  syncProject(ref: string): Promise<unknown> {
    return this.request('POST', `/api/projects/${encodeURIComponent(ref)}/sync`)
  }

  syncAll(): Promise<unknown[]> {
    return this.request('POST', '/api/projects/sync')
  }

  listTasks(query: Record<string, string | number | undefined> = {}): Promise<unknown[]> {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, String(value))
    }
    return this.request('GET', `/api/tasks${search.size ? `?${search}` : ''}`)
  }

  createTask(input: Record<string, unknown>): Promise<unknown> {
    return this.request('POST', '/api/tasks', input)
  }

  getTask(ref: string): Promise<unknown> {
    return this.request('GET', `/api/tasks/${encodeURIComponent(ref)}`)
  }

  updateTask(ref: string, input: Record<string, unknown>): Promise<unknown> {
    return this.request('PATCH', `/api/tasks/${encodeURIComponent(ref)}`, input)
  }

  moveTask(ref: string, input: Record<string, unknown>): Promise<unknown> {
    return this.request('POST', `/api/tasks/${encodeURIComponent(ref)}/move`, input)
  }

  comment(ref: string, input: Record<string, unknown>): Promise<Comment> {
    return this.request('POST', `/api/tasks/${encodeURIComponent(ref)}/comments`, input)
  }

  claim(ref: string, input: Record<string, unknown>): Promise<unknown> {
    return this.request('POST', `/api/tasks/${encodeURIComponent(ref)}/claim`, input)
  }

  dispatch(ref: string, input: Record<string, unknown> = {}): Promise<Run> {
    return this.request('POST', `/api/tasks/${encodeURIComponent(ref)}/dispatch`, input)
  }

  cancel(ref: string): Promise<Run> {
    return this.request('POST', `/api/tasks/${encodeURIComponent(ref)}/cancel`)
  }

  listRuns(query: Record<string, string | number | undefined> = {}): Promise<Run[]> {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, String(value))
    }
    return this.request('GET', `/api/runs${search.size ? `?${search}` : ''}`)
  }

  doctor(): Promise<unknown> {
    return this.request('GET', '/api/doctor')
  }
}
