import type { Hono } from 'hono'
import { existsSync } from 'node:fs'
import type { AppDeps } from '../app.ts'
import { ok } from '../http.ts'
import { localBaseUrl } from '../config.ts'
import { currentVersion, SCHEMA_VERSION } from '../migrations.ts'

interface Check {
  name: string
  ok: boolean
  detail: string
  required: boolean
}

/** Human readable schema state: current, pending migration or too old. */
export function describeSchemaVersion(version: number): string {
  if (version === SCHEMA_VERSION) return `v${version} (latest)`
  if (version < SCHEMA_VERSION) {
    return `v${version} (latest v${SCHEMA_VERSION}, migrated automatically on the next start)`
  }
  return `v${version} is newer than this build (latest v${SCHEMA_VERSION})`
}

export function registerDoctorRoutes(app: Hono, deps: AppDeps): void {
  app.get('/healthz', (c) => {
    return ok(c, { name: 'orca-board', version: '0.1.0', now: Date.now() })
  })

  app.get('/api/doctor', async (c) => {
    const checks: Check[] = []
    try {
      deps.store.db.prepare('SELECT 1 AS x').get()
      checks.push({ name: 'database', ok: true, detail: deps.config.dbPath, required: true })
    } catch (error) {
      checks.push({
        name: 'database',
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        required: true
      })
    }
    const schemaVersion = currentVersion(deps.store.db)
    checks.push({
      name: 'schema',
      ok: schemaVersion === SCHEMA_VERSION,
      detail: describeSchemaVersion(schemaVersion),
      // An older database is migrated automatically the next time the server
      // starts, so it is a warning. A newer one means this build is too old.
      required: schemaVersion > SCHEMA_VERSION
    })
    checks.push({
      name: 'token',
      ok: deps.config.token.length >= 16,
      detail: `${deps.config.token.length} chars`,
      required: true
    })
    checks.push({
      name: 'web',
      ok: Boolean(deps.webDist) && existsSync(`${deps.webDist}/index.html`),
      detail: deps.webDist || 'web/dist not built',
      required: false
    })
    try {
      const repos = await deps.adapter.listRepos()
      checks.push({
        name: 'orca-cli',
        ok: true,
        detail: `${deps.adapter.name}: ${repos.length} repositories`,
        required: false
      })
    } catch (error) {
      checks.push({
        name: 'orca-cli',
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        required: false
      })
    }
    const projects = deps.store.listProjects()
    const unmapped = projects.filter((project) => project.state !== 'active')
    checks.push({
      name: 'projects',
      ok: unmapped.length === 0,
      detail:
        projects.length === 0
          ? 'no projects registered'
          : `${projects.length} projects, ${unmapped.length} unmapped`,
      required: false
    })
    const webhookSecretRequired = deps.config.requireWebhookSecret
    checks.push({
      name: 'webhook-secret',
      ok: Boolean(deps.config.webhookSecret) || !webhookSecretRequired,
      detail: deps.config.webhookSecret
        ? 'HMAC secret configured'
        : webhookSecretRequired
          ? 'required but not configured: GitHub webhooks are refused'
          : 'not configured: GitHub webhooks are accepted unsigned',
      // A missing secret only matters when the operator asked for it.
      required: webhookSecretRequired
    })
    const allRequiredOk = checks.every((check) => !check.required || check.ok)
    return ok(c, {
      ok: allRequiredOk,
      url: localBaseUrl(deps.config),
      checks
    })
  })
}
