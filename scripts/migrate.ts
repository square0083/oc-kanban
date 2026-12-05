import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { currentVersion, migrateDown, migrateUp, SCHEMA_VERSION } from '../src/server/migrations.ts'

/**
 * Migration CLI used to verify the `up`/`down` path of the board schema.
 *
 *   node scripts/migrate.ts status [--db path]
 *   node scripts/migrate.ts up     [--db path]
 *   node scripts/migrate.ts down   [--db path]   # rolls back one version
 *   node scripts/migrate.ts reset  [--db path]   # rolls back everything
 *
 * With `--db` omitted the board database from `ORCA_BOARD_HOME` is used.
 *
 * `status` is read-only: it never creates the database file, it only reports
 * the schema version of an existing database (or version 0 when the file does
 * not exist yet). `up`, `down` and `reset` create the database when it is
 * missing.
 */

const args = process.argv.slice(2)
const command = args[0] ?? 'status'
const dbIndex = args.indexOf('--db')
const dbPath =
  dbIndex !== -1 && args[dbIndex + 1]
    ? path.resolve(args[dbIndex + 1]!)
    : path.join(
        process.env.ORCA_BOARD_HOME ?? path.join(process.env.HOME ?? '.', '.orca-board'),
        'board.db'
      )

if (!['status', 'up', 'down', 'reset'].includes(command)) {
  console.error(`unknown command: ${command}`)
  process.exit(2)
}

/** Only the mutating commands are allowed to create the database file. */
const createsDatabase = command !== 'status'
const existed = existsSync(dbPath)

interface MigrationReport {
  command: string
  dbPath: string
  versionBefore: number
  versionAfter: number
  latestVersion: number
  tables: string[]
  /** True when this run created the database file. */
  created: boolean
}

function report(result: MigrationReport): void {
  console.log(JSON.stringify(result, null, 2))
}

if (!existed && !createsDatabase) {
  // Nothing to inspect: report an empty schema without touching the file.
  report({
    command,
    dbPath,
    versionBefore: 0,
    versionAfter: 0,
    latestVersion: SCHEMA_VERSION,
    tables: [],
    created: false
  })
  process.exit(0)
}

if (createsDatabase) {
  mkdirSync(path.dirname(dbPath), { recursive: true })
}

// `status` opens the database read-only so it can never modify it.
let db: DatabaseSync
try {
  db = new DatabaseSync(dbPath, { readOnly: !createsDatabase })
} catch (error) {
  console.error(`error: cannot open ${dbPath}: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
db.exec('PRAGMA foreign_keys = ON')

try {
  const before = currentVersion(db)
  let after = before
  if (command === 'up') after = migrateUp(db)
  else if (command === 'down') after = migrateDown(db, Math.max(0, before - 1))
  else if (command === 'reset') {
    after = migrateDown(db, 0)
    if (existsSync(dbPath)) rmSync(`${dbPath}-wal`, { force: true })
  }
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string
    }>
  ).map((row) => row.name)
  report({
    command,
    dbPath,
    versionBefore: before,
    versionAfter: after,
    latestVersion: SCHEMA_VERSION,
    tables,
    created: !existed
  })
  if (!existed) console.error(`created database ${dbPath}`)
} finally {
  db.close()
}
