import { timingSafeEqual } from 'node:crypto'
import type { Context, Next } from 'hono'
import { AppError } from '../core/errors.ts'

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

export function extractToken(c: Context): string | null {
  const header = c.req.header('authorization')
  if (header?.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim()
  }
  const query = c.req.query('token')
  return query?.trim() || null
}

export function requireToken(expected: string) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const token = extractToken(c)
    if (!token || !safeEqual(token, expected)) {
      throw new AppError('unauthorized', 'missing or invalid board token')
    }
    await next()
  }
}
