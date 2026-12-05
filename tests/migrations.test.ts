import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../src/server/db.ts'
import { currentVersion, migrateDown, migrateUp, SCHEMA_VERSION } from '../src/server/migrations.ts'

const execFileAsync = promisify(execFile)
const MIGRATE_SCRIPT = path.resolve(import.meta.dirname, '../scripts/migrate.ts')

interface MigrationReport {
  command: string
  dbPath: string
  versionBefore: number
  versionAfter: number
  latestVersion: number
  tables: string[]
  created: boolean
}

async function runMigrate(command: string, dbPath: string): Promise<MigrationReport> {
  const { stdout } = await execFileAsync(process.execPath, [
    MIGRATE_SCRIPT,
    command,
    '--db',
    dbPath
  ])
  return JSON.parse(stdout) as MigrationReport
}

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'orca-board-migrations-'))
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string
    }>
  ).map((row) => row.name)
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name
  )
}

test('a fresh database is migrated to the latest schema version', () => {
  const dir = tempDir()
  try {
    const store = openStore(path.join(dir, 'board.db'))
    assert.equal(currentVersion(store.db), SCHEMA_VERSION)
    assert.ok(columnNames(store.db, 'tasks').includes('pr_url'))
    assert.ok(columnNames(store.db, 'projects').includes('max_active_runs'))
    assert.ok(tableNames(store.db).includes('projects'))
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrations are idempotent', () => {
  const dir = tempDir()
  try {
    const store = openStore(path.join(dir, 'board.db'))
    assert.equal(migrateUp(store.db), SCHEMA_VERSION)
    assert.equal(migrateUp(store.db), SCHEMA_VERSION)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('down removes the schema and up recreates it', () => {
  const dir = tempDir()
  try {
    const dbPath = path.join(dir, 'board.db')
    const store = openStore(dbPath)
    const project = store.createProject({
      key: 'MIG',
      name: 'migrations',
      repoPath: path.join(dir, 'mig')
    })
    store.createTask({
      projectId: project.id,
      title: 'Survives a migration',
      description: '',
      status: 'todo',
      priority: 2,
      labels: [],
      sourceKind: 'ui'
    })
    store.close()

    const db = new DatabaseSync(dbPath)
    assert.equal(migrateDown(db, 0), 0)
    // Only the version-tracking table survives a full rollback.
    assert.deepEqual(tableNames(db), ['meta'])
    assert.equal(migrateUp(db), SCHEMA_VERSION)
    assert.ok(tableNames(db).includes('tasks'))
    db.close()

    const reopened = openStore(dbPath)
    // The rollback dropped the data, so the board starts empty but usable.
    assert.equal(reopened.listProjects().length, 0)
    assert.ok(columnNames(reopened.db, 'tasks').includes('pr_url'))
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a database created by an older version is upgraded in place', () => {
  const dir = tempDir()
  try {
    const dbPath = path.join(dir, 'board.db')
    const db = new DatabaseSync(dbPath)
    migrateUp(db, 1)
    assert.equal(currentVersion(db), 1)
    assert.equal(columnNames(db, 'tasks').includes('pr_url'), false)
    assert.equal(columnNames(db, 'projects').includes('max_active_runs'), false)
    assert.equal(migrateUp(db), SCHEMA_VERSION)
    assert.equal(columnNames(db, 'tasks').includes('pr_url'), true)
    assert.equal(columnNames(db, 'projects').includes('max_active_runs'), true)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate status does not create the database file', async () => {
  const dir = tempDir()
  try {
    const dbPath = path.join(dir, 'board.db')
    const report = await runMigrate('status', dbPath)
    assert.equal(report.command, 'status')
    assert.equal(report.dbPath, dbPath)
    assert.equal(report.versionBefore, 0)
    assert.equal(report.versionAfter, 0)
    assert.equal(report.latestVersion, SCHEMA_VERSION)
    assert.deepEqual(report.tables, [])
    assert.equal(report.created, false)
    // The whole point: asking for the status must not touch the file system.
    assert.equal(existsSync(dbPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate up creates the database and status reports the schema version', async () => {
  const dir = tempDir()
  try {
    const dbPath = path.join(dir, 'board.db')
    const up = await runMigrate('up', dbPath)
    assert.equal(up.versionBefore, 0)
    assert.equal(up.versionAfter, SCHEMA_VERSION)
    assert.equal(up.created, true)
    assert.ok(up.tables.includes('tasks'))
    assert.equal(existsSync(dbPath), true)

    const status = await runMigrate('status', dbPath)
    assert.equal(status.versionBefore, SCHEMA_VERSION)
    assert.equal(status.versionAfter, SCHEMA_VERSION)
    assert.equal(status.created, false)
    assert.ok(status.tables.includes('tasks'))
    // The schema version is currently 3 (baseline + task pr_url + project max_active_runs).
    assert.ok(SCHEMA_VERSION >= 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate down rolls back exactly one version', async () => {
  const dir = tempDir()
  try {
    const dbPath = path.join(dir, 'board.db')
    await runMigrate('up', dbPath)
    const down = await runMigrate('down', dbPath)
    assert.equal(down.versionBefore, SCHEMA_VERSION)
    assert.equal(down.versionAfter, SCHEMA_VERSION - 1)

    const status = await runMigrate('status', dbPath)
    assert.equal(status.versionBefore, SCHEMA_VERSION - 1)
    assert.equal(status.versionAfter, SCHEMA_VERSION - 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
