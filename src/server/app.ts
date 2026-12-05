import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { Hono } from 'hono'
import type { BoardConfig } from './config.ts'
import type { BoardStore } from './db.ts'
import type { EventBus } from './events.ts'
import type { OrcaAdapter } from '../core/types.ts'
import type { Jobs } from './jobs/index.ts'
import { requireToken } from './auth.ts'
import { toErrorPayload } from '../core/errors.ts'
import { registerProjectRoutes } from './routes/projects.ts'
import { registerTaskRoutes } from './routes/tasks.ts'
import { registerRunRoutes } from './routes/runs.ts'
import { registerEventRoutes } from './routes/events.ts'
import { registerWebhookRoutes } from './routes/webhooks.ts'
import { registerDoctorRoutes } from './routes/doctor.ts'
import { resolveWebDist as resolveWebDistPath } from './webdist.ts'

export interface AppDeps {
  config: BoardConfig
  store: BoardStore
  bus: EventBus
  adapter: OrcaAdapter
  jobs: Jobs
  webDist: string
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
}

/**
 * The web build next to the running code: `<repo>/web/dist` in a source
 * checkout. `scripts/bundle.mjs` rewrites this expression to `dist/web` so the
 * packaged CLI looks next to itself instead of outside the package.
 *
 * Keep the expression on a single line: the bundler matches it literally.
 */
const moduleWebDistCandidates = [
  path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../web/dist')
]

/**
 * Resolve the directory that holds the built web UI.
 *
 * The lookup itself lives in `./webdist.ts` so the CLI and the server always
 * agree on where the UI is; the module-relative fallback is passed as an extra
 * candidate because it differs between the source tree and the bundle.
 */
export function resolveWebDist(preferred?: string): string {
  return resolveWebDistPath(preferred, { extra: moduleWebDistCandidates })
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono()
  const webDist = resolveWebDist(deps.webDist)
  deps.webDist = webDist

  app.use('/api/*', async (c, next) => {
    if (c.req.path.startsWith('/api/webhooks/')) return next()
    return requireToken(deps.config.token)(c, next)
  })

  registerDoctorRoutes(app, deps)
  registerProjectRoutes(app, deps)
  registerTaskRoutes(app, deps)
  registerRunRoutes(app, deps)
  registerEventRoutes(app, deps)
  registerWebhookRoutes(app, deps)

  app.onError((error, c) => {
    const payload = toErrorPayload(error)
    const status = 'status' in error ? Number((error as { status?: number }).status) : 500
    return c.json(
      { ok: false, error: payload },
      (status >= 400 && status < 600 ? status : 500) as 400
    )
  })

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json({ ok: false, error: { code: 'not_found', message: 'route not found' } }, 404)
    }
    return serveIndex(c, webDist)
  })

  app.get('*', (c) => {
    const pathname = decodeURIComponent(new URL(c.req.url).pathname)
    if (pathname.startsWith('/api/')) {
      return c.json({ ok: false, error: { code: 'not_found', message: 'route not found' } }, 404)
    }
    if (pathname !== '/' && pathname !== '/index.html') {
      const root = path.resolve(webDist)
      const candidate = path.resolve(path.join(root, pathname))
      // Static assets are served without a token, so the resolved path has to
      // stay inside the web root. A plain string prefix check would also
      // accept sibling directories such as `web/dist-secret`, so compare
      // against `root + path.sep` instead.
      const insideRoot = candidate === root || candidate.startsWith(root + path.sep)
      if (insideRoot && existsSync(candidate) && statSync(candidate).isFile()) {
        const body = readFileSync(candidate)
        return new Response(body, {
          headers: {
            'content-type':
              MIME[path.extname(candidate).toLowerCase()] ?? 'application/octet-stream'
          }
        })
      }
    }
    return serveIndex(c, webDist)
  })

  return app
}

function serveIndex(
  c: { html: (html: string, status?: 200 | 500) => Response | Promise<Response> },
  webDist: string
): Response | Promise<Response> {
  const index = path.join(webDist, 'index.html')
  if (existsSync(index)) return c.html(readFileSync(index, 'utf8'))
  return c.html(
    `<!doctype html><html><body style="font-family:system-ui;padding:40px">
      <h1>Orca Board</h1>
      <p>The web UI is not built yet.</p>
      <p>Run <code>pnpm build</code>, or use <code>pnpm dev:web</code> with the Vite dev server.</p>
      <p>API is available at <code>/api</code>. Health: <code>/healthz</code>.</p>
    </body></html>`,
    500
  )
}
