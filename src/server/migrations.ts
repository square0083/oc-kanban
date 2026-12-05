import type { DatabaseSync } from 'node:sqlite'
import { BASELINE_SCHEMA_SQL, DROP_ALL_SQL } from './schema.ts'

export interface Migration {
  /** Stable identifier, also used as the ordering key. */
  id: string
  up: (db: DatabaseSync) => void
  down: (db: DatabaseSync) => void
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some((row) => row.name === column)
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table)
  return row !== undefined
}

/**
 * Ordered migration list. Never edit a released migration: add a new one so
 * existing databases can be upgraded in place and rolled back one step at a
 * time.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: '0001_baseline',
    up: (db) => {
      db.exec(BASELINE_SCHEMA_SQL)
    },
    down: (db) => {
      db.exec(DROP_ALL_SQL)
    }
  },
  {
    id: '0002_task_pr_url',
    up: (db) => {
      if (!tableExists(db, 'tasks')) return
      if (columnExists(db, 'tasks', 'pr_url')) return
      db.exec('ALTER TABLE tasks ADD COLUMN pr_url TEXT')
    },
    down: (db) => {
      if (!tableExists(db, 'tasks')) return
      if (!columnExists(db, 'tasks', 'pr_url')) return
      db.exec('ALTER TABLE tasks DROP COLUMN pr_url')
    }
  },
  {
    id: '0003_project_max_active_runs',
    up: (db) => {
      if (!tableExists(db, 'projects')) return
      if (columnExists(db, 'projects', 'max_active_runs')) return
      db.exec('ALTER TABLE projects ADD COLUMN max_active_runs INTEGER')
    },
    down: (db) => {
      if (!tableExists(db, 'projects')) return
      if (!columnExists(db, 'projects', 'max_active_runs')) return
      db.exec('ALTER TABLE projects DROP COLUMN max_active_runs')
    }
  }
]

export const SCHEMA_VERSION = MIGRATIONS.length

function readVersion(db: DatabaseSync): number {
  if (!tableExists(db, 'meta')) return 0
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as
    { value: string } | undefined
  if (!row) return 0
  const parsed = Number(row.value)
  return Number.isFinite(parsed) ? parsed : 0
}

function writeVersion(db: DatabaseSync, version: number): void {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare(
    'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('schema_version', String(version))
}

/** Current schema version of a database (0 = empty/unmigrated). */
export function currentVersion(db: DatabaseSync): number {
  return readVersion(db)
}

/**
 * Applies every pending migration. Safe to call on every start: already
 * applied migrations are skipped, so an existing board keeps working.
 */
export function migrateUp(db: DatabaseSync, target = SCHEMA_VERSION): number {
  const from = readVersion(db)
  const limit = Math.min(target, MIGRATIONS.length)
  for (let index = from; index < limit; index += 1) {
    const migration = MIGRATIONS[index]!
    db.exec('BEGIN')
    try {
      migration.up(db)
      writeVersion(db, index + 1)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return readVersion(db)
}

/**
 * Rolls back migrations down to (and excluding) `target`. `target = 0` removes
 * every board table.
 */
export function migrateDown(db: DatabaseSync, target = 0): number {
  const from = readVersion(db)
  const limit = Math.max(0, Math.min(target, MIGRATIONS.length))
  for (let index = from - 1; index >= limit; index -= 1) {
    const migration = MIGRATIONS[index]!
    db.exec('BEGIN')
    try {
      migration.down(db)
      writeVersion(db, index)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return readVersion(db)
}
