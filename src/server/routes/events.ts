import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { AppDeps } from '../app.ts'

export function registerEventRoutes(app: Hono, deps: AppDeps): void {
  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      let closed = false
      const write = (event: string, data: unknown): void => {
        if (closed) return
        void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {
          closed = true
        })
      }
      write('ready', { now: Date.now(), clients: deps.bus.size })
      const unsubscribe = deps.bus.subscribe((event) => write('board', event))
      const heartbeat = setInterval(() => write('ping', { now: Date.now() }), 20_000)
      heartbeat.unref()
      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          resolve()
        })
      })
    })
  })
}
