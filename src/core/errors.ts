export type ErrorCode =
  | 'invalid_params'
  | 'invalid_transition'
  | 'not_found'
  | 'conflict'
  | 'unauthorized'
  | 'project_unmapped'
  | 'concurrency_limited'
  | 'orca_cli_failed'
  | 'orca_cli_missing'
  | 'dispatch_in_progress'
  | 'forbidden'
  | 'internal'

const STATUS: Record<ErrorCode, number> = {
  invalid_params: 400,
  invalid_transition: 409,
  not_found: 404,
  conflict: 409,
  unauthorized: 401,
  project_unmapped: 409,
  concurrency_limited: 429,
  orca_cli_failed: 502,
  orca_cli_missing: 503,
  dispatch_in_progress: 409,
  forbidden: 403,
  internal: 500
}

export class AppError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly data: unknown

  constructor(code: ErrorCode, message: string, data?: unknown) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.status = STATUS[code]
    this.data = data
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError
}

export function toErrorPayload(error: unknown): {
  code: ErrorCode
  message: string
  data?: unknown
} {
  if (isAppError(error)) {
    return { code: error.code, message: error.message, data: error.data }
  }
  if (error instanceof Error) {
    return { code: 'internal', message: error.message }
  }
  return { code: 'internal', message: String(error) }
}
