import type { Context } from 'hono'
import type { ZodTypeAny, z } from 'zod'
import { AppError } from '../core/errors.ts'

export async function readJson<T extends ZodTypeAny>(c: Context, schema: T): Promise<z.output<T>> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new AppError('invalid_params', 'request body must be valid JSON')
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError('invalid_params', 'request validation failed', parsed.error.flatten())
  }
  return parsed.data as z.output<T>
}

export function readQuery<T extends ZodTypeAny>(c: Context, schema: T): z.output<T> {
  const parsed = schema.safeParse(c.req.query())
  if (!parsed.success) {
    throw new AppError('invalid_params', 'query validation failed', parsed.error.flatten())
  }
  return parsed.data as z.output<T>
}

export function ok<T>(c: Context, data: T, status: 200 | 201 | 202 = 200): Response {
  return c.json({ ok: true, data }, status)
}

export function page<T>(c: Context, items: T[], extra: Record<string, unknown> = {}): Response {
  return c.json({ ok: true, data: items, ...extra })
}
