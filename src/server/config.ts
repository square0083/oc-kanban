import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export interface BoardConfig {
  host: string
  port: number
  token: string
  dbPath: string
  webDist: string
  orcaCli: string
  webhookSecret: string | null
  /**
   * Refuse every GitHub webhook delivery while no secret is configured. The
   * webhook endpoint is the only route without a bearer token, so without a
   * secret any local process could post issues into the board.
   */
  requireWebhookSecret: boolean
  pollRunningMs: number
  pollBlockedMs: number
  pollErrorMs: number
  maxRunMinutes: number
  /**
   * Board-wide hard cap on the active runs of a project. `null` leaves every
   * project without a limit unless it sets one of its own.
   */
  maxActiveRuns: number | null
}

export function boardHome(): string {
  return process.env.ORCA_BOARD_HOME?.trim() || path.join(homedir(), '.orca-board')
}

export function configPath(): string {
  return path.join(boardHome(), 'config.json')
}

export function defaultDbPath(): string {
  return path.join(boardHome(), 'board.db')
}

export function portFilePath(): string {
  return path.join(boardHome(), 'port')
}

function resolveOrcaCli(): string {
  return process.env.ORCA_CLI?.trim() || process.env.ORCA_CLI_COMMAND?.trim() || 'orca'
}

/** Reads the board-wide active run cap; anything invalid means "no cap". */
function resolveMaxActiveRuns(): number | null {
  const raw = process.env.ORCA_BOARD_MAX_ACTIVE_RUNS?.trim()
  if (!raw) return null
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null
}

/** Reads the "webhook secret is mandatory" switch from the environment. */
function resolveRequireWebhookSecret(): boolean {
  const raw = process.env.ORCA_BOARD_REQUIRE_WEBHOOK_SECRET?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export function defaultConfig(): BoardConfig {
  return {
    host: process.env.ORCA_BOARD_HOST?.trim() || '127.0.0.1',
    port: Number(process.env.ORCA_BOARD_PORT || 4317),
    token: process.env.ORCA_BOARD_TOKEN?.trim() || randomBytes(32).toString('hex'),
    dbPath: process.env.ORCA_BOARD_DB?.trim() || defaultDbPath(),
    webDist: process.env.ORCA_BOARD_WEB?.trim() || '',
    orcaCli: resolveOrcaCli(),
    webhookSecret: process.env.ORCA_BOARD_WEBHOOK_SECRET?.trim() || null,
    requireWebhookSecret: resolveRequireWebhookSecret(),
    pollRunningMs: Number(process.env.ORCA_BOARD_POLL_RUNNING_MS || 10_000),
    pollBlockedMs: Number(process.env.ORCA_BOARD_POLL_BLOCKED_MS || 30_000),
    pollErrorMs: Number(process.env.ORCA_BOARD_POLL_ERROR_MS || 60_000),
    maxRunMinutes: Number(process.env.ORCA_BOARD_MAX_RUN_MINUTES || 60),
    maxActiveRuns: resolveMaxActiveRuns()
  }
}

export function ensureConfig(): BoardConfig {
  const home = boardHome()
  mkdirSync(home, { recursive: true })
  const file = configPath()
  let stored: Partial<BoardConfig> = {}
  if (existsSync(file)) {
    try {
      stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<BoardConfig>
    } catch {
      stored = {}
    }
  }
  const config: BoardConfig = { ...defaultConfig(), ...stored }
  // Environment always wins for connection-critical settings.
  config.host = process.env.ORCA_BOARD_HOST?.trim() || config.host
  config.port = Number(process.env.ORCA_BOARD_PORT || config.port)
  config.token = process.env.ORCA_BOARD_TOKEN?.trim() || stored.token || config.token
  config.dbPath = process.env.ORCA_BOARD_DB?.trim() || config.dbPath
  config.orcaCli =
    process.env.ORCA_CLI?.trim() || process.env.ORCA_CLI_COMMAND?.trim() || config.orcaCli
  if (process.env.ORCA_BOARD_REQUIRE_WEBHOOK_SECRET !== undefined) {
    config.requireWebhookSecret = resolveRequireWebhookSecret()
  }
  if (!stored.token) {
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  } else {
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  }
  try {
    chmodSync(file, 0o600)
  } catch {
    // best effort on platforms without POSIX permissions
  }
  return config
}

export function saveConfig(config: BoardConfig): void {
  mkdirSync(boardHome(), { recursive: true })
  writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`)
  try {
    chmodSync(configPath(), 0o600)
  } catch {
    // ignore
  }
}

export function loadConfigIfPresent(): BoardConfig | null {
  const file = configPath()
  if (!existsSync(file)) return null
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<BoardConfig>
    return { ...defaultConfig(), ...stored }
  } catch {
    return null
  }
}

export function localBaseUrl(config: Pick<BoardConfig, 'host' | 'port'>): string {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host
  return `http://${host}:${config.port}`
}
