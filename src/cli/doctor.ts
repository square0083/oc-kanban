import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { BoardConfig } from '../server/config.ts'
import { localBaseUrl } from '../server/config.ts'
import { currentVersion, SCHEMA_VERSION } from '../server/migrations.ts'
import { describeSchemaVersion } from '../server/routes/doctor.ts'
import { resolveWebDist, webDistBuilt } from '../server/webdist.ts'

const execFileAsync = promisify(execFile)

export interface DoctorCheck {
  name: string
  ok: boolean
  detail: string
  required: boolean
}

export interface DoctorReport {
  ok: boolean
  url: string
  checks: DoctorCheck[]
}

/**
 * Environment checks that do not need a running server. `orca-board doctor`
 * uses this as a fallback when the board is unreachable, because "the server is
 * not running" is exactly the situation an operator needs diagnostics for.
 */
export async function localDoctorReport(config: BoardConfig): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []

  checks.push({
    name: 'token',
    ok: config.token.length >= 16,
    detail: `${config.token.length} chars`,
    required: true
  })

  const dbExists = config.dbPath === ':memory:' || existsSync(config.dbPath)
  checks.push({
    name: 'database',
    ok: dbExists,
    detail: config.dbPath,
    required: true
  })

  if (dbExists) {
    let version = 0
    let detail = config.dbPath
    try {
      const db = new DatabaseSync(config.dbPath, { readOnly: true })
      try {
        version = currentVersion(db)
        detail = `${config.dbPath} (schema v${version})`
      } finally {
        db.close()
      }
    } catch (error) {
      detail = `${config.dbPath} (${error instanceof Error ? error.message : String(error)})`
    }
    checks.push({
      name: 'schema',
      ok: version === SCHEMA_VERSION,
      detail: version === SCHEMA_VERSION ? detail + ' (latest)' : describeSchemaVersion(version),
      // An older database is migrated automatically on the next start, so it is
      // a warning; a newer one means this build is too old.
      required: version > SCHEMA_VERSION
    })
  }

  // The server resolves the web build with `resolveWebDist()`; the offline
  // report has to use the same lookup, otherwise a built UI is reported as
  // missing whenever `ORCA_BOARD_WEB` is not set.
  const webDist = resolveWebDist(config.webDist)
  const webBuilt = webDistBuilt(webDist)
  checks.push({
    name: 'web',
    ok: webBuilt,
    detail: webBuilt ? webDist : 'web/dist not built',
    required: false
  })

  try {
    const { stdout } = await execFileAsync(config.orcaCli, ['--version'], { timeout: 5_000 })
    checks.push({
      name: 'orca-cli',
      ok: true,
      detail: stdout.trim().split('\n')[0] ?? config.orcaCli,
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

  checks.push({
    name: 'server',
    ok: false,
    detail: `not running at ${localBaseUrl(config)}; start it with \`orca-board start\``,
    required: true
  })

  return {
    ok: checks.every((check) => !check.required || check.ok),
    url: localBaseUrl(config),
    checks
  }
}
