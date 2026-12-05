import { spawn } from 'node:child_process'
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  configPath,
  ensureConfig,
  loadConfigIfPresent,
  localBaseUrl,
  saveConfig,
  type BoardConfig
} from '../server/config.ts'
import { BoardClient, BoardApiError } from './client.ts'
import { localDoctorReport, type DoctorReport } from './doctor.ts'
import type { Project, Run, Task } from '../core/types.ts'
import { renderPrompt } from '../core/prompt.ts'

const PKG_VERSION = '0.1.0'

interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean>
}

/** Flags that never take a value, so they never swallow the next argument. */
const BOOLEAN_FLAGS = new Set(['version', 'v', 'help', 'h'])

/** Short flags that are aliases of a long flag. */
const FLAG_ALIASES: Record<string, string> = { v: 'version', h: 'help' }

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const [name, inline] = splitFlag(arg.slice(2))
      if (inline !== undefined) {
        flags[name] = inline
        continue
      }
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true
        continue
      }
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next
        i += 1
      } else {
        flags[name] = true
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const name = arg.slice(1)
      flags[name] = true
      const alias = FLAG_ALIASES[name]
      if (alias) flags[alias] = true
      continue
    }
    positionals.push(arg)
  }
  return { positionals, flags }
}

function splitFlag(raw: string): [string, string | undefined] {
  const eq = raw.indexOf('=')
  if (eq === -1) return [raw, undefined]
  return [raw.slice(0, eq), raw.slice(eq + 1)]
}

function flagString(flags: ParsedArgs['flags'], name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

function flagBool(flags: ParsedArgs['flags'], name: string): boolean {
  return flags[name] === true || flags[name] === 'true' || flags[name] === '1'
}

function requireFlag(flags: ParsedArgs['flags'], name: string): string {
  const value = flagString(flags, name)
  if (!value) fail(`missing required --${name}`)
  return value
}

/**
 * Reads an optional hard limit: a positive integer, or `null` when the flag is
 * absent. `none` clears a limit that was set before.
 */
function optionalLimit(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'none' || trimmed === 'off') return null
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 1) {
    fail(`--max-active-runs must be a positive integer or "none"`)
  }
  return parsed
}

function fail(message: string, code = 1): never {
  process.stderr.write(`error: ${message}\n`)
  process.exit(code)
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function clientFromConfig(config: BoardConfig): BoardClient {
  return new BoardClient(localBaseUrl(config), config.token)
}

async function withClient(fn: (client: BoardClient) => Promise<void>): Promise<void> {
  const config = loadConfigIfPresent()
  if (!config) fail('board is not initialized; run `orca-board init` first')
  const client = clientFromConfig(config)
  try {
    await fn(client)
  } catch (error) {
    if (error instanceof BoardApiError) {
      fail(
        `${error.code}: ${error.message}${error.data ? `\n${JSON.stringify(error.data, null, 2)}` : ''}`
      )
    }
    if (error instanceof TypeError && /fetch failed/i.test(error.message)) {
      fail(`cannot reach board at ${localBaseUrl(config)}; start it with \`orca-board start\``)
    }
    fail(error instanceof Error ? error.message : String(error))
  }
}

// ---------------------------------------------------------------- commands

async function cmdInit(flags: ParsedArgs['flags']): Promise<void> {
  const config = ensureConfig()
  if (flagBool(flags, 'json')) {
    print({
      config: configPath(),
      dbPath: config.dbPath,
      url: localBaseUrl(config),
      token: config.token
    })
  } else {
    process.stdout.write(`initialized ${configPath()}\n`)
    process.stdout.write(`  url:   ${localBaseUrl(config)}\n`)
    process.stdout.write(`  db:    ${config.dbPath}\n`)
    process.stdout.write(`  token: ${config.token}\n`)
    process.stdout.write('\nNext: orca-board start\n')
  }
}

async function startServerForeground(config: BoardConfig): Promise<void> {
  const { startServer } = await import('../server/main.ts')
  const running = await startServer({ port: config.port, host: config.host, dbPath: config.dbPath })
  process.stdout.write(`orca-board listening on ${running.url}\n`)
  process.stdout.write(`token: ${running.token}\n`)
  const shutdown = async (): Promise<void> => {
    await running.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

async function cmdStart(flags: ParsedArgs['flags']): Promise<void> {
  const config = ensureConfig()
  if (flagBool(flags, 'foreground') || flagBool(flags, 'f')) {
    await startServerForeground(config)
    return
  }
  const pidFile = path.join(path.dirname(configPath()), 'pid')
  const existing = readPid(pidFile)
  if (existing && isAlive(existing)) {
    process.stdout.write(
      `orca-board already running (pid ${existing}) at ${localBaseUrl(config)}\n`
    )
    return
  }
  const entry = process.argv[1]!
  const logPath = path.join(path.dirname(configPath()), 'server.log')
  const fd = openSync(logPath, 'a')
  const child = spawn(process.execPath, [entry, 'serve', '--foreground'], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ORCA_BOARD_SERVER: '1' }
  })
  child.unref()
  writeFileSync(pidFile, String(child.pid))
  const base = localBaseUrl(config)
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/healthz`)
      if (response.ok) {
        process.stdout.write(`orca-board started (pid ${child.pid}) at ${base}\n`)
        if (flagBool(flags, 'open')) await openBoard(config, {})
        return
      }
    } catch {
      // not up yet
    }
    await sleep(250)
  }
  fail(`server did not become healthy; see ${logPath}`)
}

async function cmdStop(): Promise<void> {
  ensureConfig()
  const pidFile = path.join(path.dirname(configPath()), 'pid')
  const pid = readPid(pidFile)
  if (!pid || !isAlive(pid)) {
    rmSync(pidFile, { force: true })
    process.stdout.write('orca-board is not running\n')
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // already gone
  }
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && isAlive(pid)) await sleep(100)
  rmSync(pidFile, { force: true })
  process.stdout.write(`orca-board stopped (pid ${pid})\n`)
}

async function cmdStatus(): Promise<void> {
  const config = ensureConfig()
  const base = localBaseUrl(config)
  try {
    const response = await fetch(`${base}/healthz`)
    const body = (await response.json()) as { data?: { version?: string } }
    print({
      running: response.ok,
      url: base,
      version: body.data?.version,
      pid: readPid(path.join(path.dirname(configPath()), 'pid'))
    })
  } catch {
    print({ running: false, url: base })
  }
}

async function cmdServe(flags: ParsedArgs['flags']): Promise<void> {
  if (flagString(flags, 'port')) process.env.ORCA_BOARD_PORT = flagString(flags, 'port')
  if (flagString(flags, 'host')) process.env.ORCA_BOARD_HOST = flagString(flags, 'host')
  if (flagString(flags, 'db')) process.env.ORCA_BOARD_DB = flagString(flags, 'db')
  if (flagBool(flags, 'fake')) process.env.ORCA_BOARD_FAKE = '1'
  const config = ensureConfig()
  await startServerForeground(config)
}

interface OpenOptions {
  task?: string
  project?: string
  token?: string
}

async function cmdOpen(flags: ParsedArgs['flags']): Promise<void> {
  const config = ensureConfig()
  const base = localBaseUrl(config)
  let reachable = false
  try {
    const response = await fetch(`${base}/healthz`)
    reachable = response.ok
  } catch {
    reachable = false
  }
  if (!reachable) {
    await cmdStart({})
  }
  await openBoard(config, {
    task: flagString(flags, 'task') ?? flagString(flags, 'id'),
    project: flagString(flags, 'project'),
    token: flagString(flags, 'token')
  })
}

async function openBoard(config: BoardConfig, options: OpenOptions): Promise<void> {
  const base = localBaseUrl(config)
  const params = new URLSearchParams()
  params.set('token', options.token ?? config.token)
  if (options.project) params.set('project', options.project)
  if (options.task) params.set('task', options.task)
  const url = `${base}/?${params.toString()}`
  const opened = await tryOrcaTab(url)
  if (opened) {
    process.stdout.write(`opened ${url} in Orca\n`)
    return
  }
  const system = await trySystemOpen(url)
  if (system) {
    process.stdout.write(`opened ${url} in the system browser\n`)
    return
  }
  process.stdout.write(`open this URL in a browser:\n${url}\n`)
}

async function tryOrcaTab(url: string): Promise<boolean> {
  const cli = process.env.ORCA_CLI || process.env.ORCA_CLI_COMMAND || 'orca'
  return new Promise((resolve) => {
    const child = spawn(cli, ['tab', 'create', '--url', url, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.on('error', () => resolve(false))
    child.on('exit', (code) => {
      if (code !== 0) return resolve(false)
      try {
        const parsed = JSON.parse(stdout) as { ok?: boolean }
        resolve(parsed.ok !== false)
      } catch {
        resolve(false)
      }
    })
    setTimeout(() => {
      child.kill()
      resolve(false)
    }, 8000).unref()
  })
}

async function trySystemOpen(url: string): Promise<boolean> {
  const platform = process.platform
  const candidates =
    platform === 'darwin'
      ? [['open', [url]]]
      : platform === 'win32'
        ? [['cmd', ['/c', 'start', '', url]]]
        : [
            ['xdg-open', [url]],
            ['gio', ['open', url]]
          ]
  for (const [command, args] of candidates as Array<[string, string[]]>) {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(command, args, { stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
    })
    if (ok) return true
  }
  return false
}

async function cmdProject(argv: ParsedArgs): Promise<void> {
  const sub = argv.positionals[0]
  const rest = argv.positionals.slice(1)
  switch (sub) {
    case 'add': {
      const key = rest[0] ?? requireFlag(argv.flags, 'key')
      const repoPath = rest[1] ?? flagString(argv.flags, 'path') ?? process.cwd()
      const name = flagString(argv.flags, 'name') ?? path.basename(repoPath)
      await withClient(async (client) => {
        const project = await client.createProject({
          key,
          name,
          repoPath,
          orcaRepoId: flagString(argv.flags, 'orca-repo-id') ?? null,
          orcaHostId: flagString(argv.flags, 'host-id') ?? 'local',
          orcaEnvironment: flagString(argv.flags, 'environment') ?? null,
          defaultBaseBranch: flagString(argv.flags, 'base-branch') ?? 'main',
          defaultAgent: flagString(argv.flags, 'agent') ?? 'codex',
          concurrency: Number(flagString(argv.flags, 'concurrency') ?? 2),
          maxActiveRuns: optionalLimit(flagString(argv.flags, 'max-active-runs')),
          autoDispatch: !flagBool(argv.flags, 'no-dispatch')
        })
        if (flagBool(argv.flags, 'sync') || !project.orcaRepoId) {
          const sync = (await client.syncProject(project.id)) as {
            synced?: boolean
            repoId?: string | null
            reason?: string | null
          }
          if (flagBool(argv.flags, 'json')) {
            print({ project, sync })
          } else {
            process.stdout.write(`added ${project.key} (${project.name}) at ${project.repoPath}\n`)
            process.stdout.write(
              sync.synced
                ? `mapped to Orca repo ${sync.repoId ?? ''}\n`
                : `warning: ${sync.reason ?? 'not mapped'}\n`
            )
          }
          return
        }
        if (flagBool(argv.flags, 'json')) print(project)
        else process.stdout.write(`added ${project.key} (${project.name}) at ${project.repoPath}\n`)
      })
      return
    }
    case 'list': {
      await withClient(async (client) => {
        const projects = await client.listProjects()
        if (flagBool(argv.flags, 'json')) return print(projects)
        if (projects.length === 0) {
          process.stdout.write('no projects; add one with `orca-board project add`\n')
          return
        }
        for (const project of projects) {
          const health = (
            project as Project & {
              health?: { mapped?: boolean; activeRuns?: number; openTasks?: number }
            }
          ).health
          const limit = project.maxActiveRuns
          process.stdout.write(
            `${project.key.padEnd(6)} ${project.name.padEnd(24)} ${project.state.padEnd(9)} ` +
              `runs=${health?.activeRuns ?? 0} open=${health?.openTasks ?? 0} ` +
              `limit=${limit ?? '-'}  ${project.repoPath}\n`
          )
        }
      })
      return
    }
    case 'sync': {
      await withClient(async (client) => {
        const target = rest[0] ?? flagString(argv.flags, 'project')
        const result = target ? [await client.syncProject(target)] : await client.syncAll()
        if (flagBool(argv.flags, 'json')) return print(result)
        for (const item of result as Array<Record<string, unknown>>) {
          process.stdout.write(
            `${String(item.projectId).slice(0, 8)}  ${item.synced ? 'mapped ' + String(item.repoId) : 'unmapped: ' + String(item.reason)}\n`
          )
        }
      })
      return
    }
    case 'show': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'project')
      await withClient(async (client) => print(await client.request('GET', `/api/projects/${ref}`)))
      return
    }
    case 'limit': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'project')
      const raw = rest[1] ?? flagString(argv.flags, 'max-active-runs')
      if (raw === undefined) fail('usage: orca-board project limit <ref> <n|none>')
      const maxActiveRuns = optionalLimit(raw)
      await withClient(async (client) => {
        const project = await client.request('PATCH', `/api/projects/${encodeURIComponent(ref)}`, {
          maxActiveRuns
        })
        print(project)
      })
      return
    }
    case 'rm':
    case 'remove': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'project')
      await withClient(async (client) => {
        await client.request('PATCH', `/api/projects/${ref}`, { state: 'archived' })
        process.stdout.write(`archived ${ref}\n`)
      })
      return
    }
    default:
      fail('usage: orca-board project <add|list|sync|show|limit|rm>')
  }
}

async function cmdTask(argv: ParsedArgs): Promise<void> {
  const sub = argv.positionals[0]
  const rest = argv.positionals.slice(1)
  switch (sub) {
    case 'create': {
      const title = flagString(argv.flags, 'title') ?? rest.join(' ')
      if (!title) fail('usage: orca-board task create --title "..." [--project KEY]')
      await withClient(async (client) => {
        const task = (await client.createTask({
          project: flagString(argv.flags, 'project'),
          projectId: flagString(argv.flags, 'project-id'),
          cwd: flagString(argv.flags, 'cwd') ?? process.cwd(),
          title,
          description: flagString(argv.flags, 'description') ?? '',
          status: flagString(argv.flags, 'status') ?? 'backlog',
          priority: Number(flagString(argv.flags, 'priority') ?? 2),
          labels: collectLabels(argv.flags),
          sourceKind: 'ui'
        })) as Task
        if (flagBool(argv.flags, 'json')) return print(task)
        process.stdout.write(`${task.key ?? task.id}  ${task.title}\n`)
      })
      return
    }
    case 'list': {
      await withClient(async (client) => {
        const tasks = (await client.listTasks({
          project: flagString(argv.flags, 'project'),
          status: flagString(argv.flags, 'status'),
          q: flagString(argv.flags, 'q'),
          label: flagString(argv.flags, 'label'),
          limit: flagString(argv.flags, 'limit')
        })) as Task[]
        if (flagBool(argv.flags, 'json')) return print(tasks)
        if (tasks.length === 0) {
          process.stdout.write('no tasks\n')
          return
        }
        for (const task of tasks) {
          const run = task.run ? ` run=${task.run.state}` : ''
          process.stdout.write(
            `${(task.key ?? task.id).padEnd(10)} ${task.status.padEnd(8)} ${task.title}${run}\n`
          )
        }
      })
      return
    }
    case 'show': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'task')
      await withClient(async (client) => {
        const detail = await client.getTask(ref)
        if (flagBool(argv.flags, 'json')) return print(detail)
        const task = detail as Task & {
          comments?: Array<{ body: string; authorKind: string }>
          runs?: Run[]
        }
        process.stdout.write(`${task.key ?? task.id}  [${task.status}]  ${task.title}\n`)
        if (task.description) process.stdout.write(`\n${task.description}\n`)
        if (task.runs?.length) {
          process.stdout.write('\nruns:\n')
          for (const run of task.runs) {
            process.stdout.write(
              `  ${run.state.padEnd(11)} ${run.agent} ${run.worktreePath ?? ''}\n`
            )
          }
        }
        if (task.comments?.length) {
          process.stdout.write('\ncomments:\n')
          for (const comment of task.comments) {
            process.stdout.write(`  [${comment.authorKind}] ${comment.body}\n`)
          }
        }
      })
      return
    }
    case 'move': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'task')
      const status = rest[1] ?? requireFlag(argv.flags, 'status')
      await withClient(async (client) => {
        const task = (await client.moveTask(ref, {
          status,
          position: flagString(argv.flags, 'position')
            ? Number(flagString(argv.flags, 'position'))
            : undefined
        })) as Task
        if (flagBool(argv.flags, 'json')) return print(task)
        process.stdout.write(`${task.key ?? task.id} -> ${task.status}\n`)
      })
      return
    }
    case 'comment': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'task')
      const body = flagString(argv.flags, 'body') ?? rest.slice(1).join(' ')
      if (!body) fail('usage: orca-board task comment <KEY-42> --body "..."')
      await withClient(async (client) => {
        const comment = await client.comment(ref, {
          body,
          authorKind: flagString(argv.flags, 'author') ?? 'human'
        })
        if (flagBool(argv.flags, 'json')) return print(comment)
        process.stdout.write(`comment added to ${ref}\n`)
      })
      return
    }
    case 'dispatch': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'task')
      await withClient(async (client) => {
        const run = await client.dispatch(ref, { agent: flagString(argv.flags, 'agent') })
        if (flagBool(argv.flags, 'json')) return print(run)
        process.stdout.write(`dispatched ${ref}: run ${run.id} (${run.state})\n`)
      })
      return
    }
    case 'cancel': {
      const ref = rest[0] ?? requireFlag(argv.flags, 'task')
      await withClient(async (client) => {
        const run = await client.cancel(ref)
        if (flagBool(argv.flags, 'json')) return print(run)
        process.stdout.write(`cancelled run ${run.id}\n`)
      })
      return
    }
    default:
      fail('usage: orca-board task <create|list|show|move|comment|dispatch|cancel>')
  }
}

function collectLabels(flags: ParsedArgs['flags']): string[] {
  const raw = flagString(flags, 'labels') ?? flagString(flags, 'label') ?? ''
  return raw
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean)
}

/**
 * Print a doctor report. The server report and the offline fallback report
 * share the same shape, so both go through this helper.
 */
function printDoctorReport(report: DoctorReport, flags: ParsedArgs['flags']): void {
  if (flagBool(flags, 'json')) {
    print(report)
    return
  }
  process.stdout.write(`orca-board doctor  ${report.ok ? 'OK' : 'FAILED'}\n`)
  for (const check of report.checks) {
    const mark = check.ok ? 'ok  ' : check.required ? 'FAIL' : 'warn'
    process.stdout.write(`  ${mark} ${check.name.padEnd(12)} ${check.detail}\n`)
  }
}

async function cmdDoctor(flags: ParsedArgs['flags']): Promise<void> {
  const config = ensureConfig()
  const client = clientFromConfig(config)
  try {
    const report = (await client.doctor()) as DoctorReport
    printDoctorReport(report, flags)
    if (!report.ok) process.exit(2)
  } catch (error) {
    if (error instanceof TypeError) {
      // The board is not reachable: fall back to local checks so the operator
      // still gets a usable report (config, database, schema, web assets, CLI).
      const report = await localDoctorReport(config)
      printDoctorReport(report, flags)
      if (!report.ok) process.exit(2)
      return
    }
    fail(error instanceof Error ? error.message : String(error))
  }
}

async function cmdConfig(flags: ParsedArgs['flags']): Promise<void> {
  const config = ensureConfig()
  if (flagString(flags, 'token')) {
    config.token = flagString(flags, 'token')!
    saveConfig(config)
    process.stdout.write('token updated\n')
  }
  if (flagString(flags, 'port')) {
    config.port = Number(flagString(flags, 'port'))
    saveConfig(config)
  }
  if (flagString(flags, 'max-active-runs') !== undefined) {
    config.maxActiveRuns = optionalLimit(flagString(flags, 'max-active-runs'))
    saveConfig(config)
    process.stdout.write(
      config.maxActiveRuns === null
        ? 'active run limit cleared\n'
        : `active run limit set to ${config.maxActiveRuns}\n`
    )
  }
  if (flags['require-webhook-secret'] !== undefined) {
    config.requireWebhookSecret = flagBool(flags, 'require-webhook-secret')
    saveConfig(config)
    process.stdout.write(
      config.requireWebhookSecret
        ? 'webhook secret is now required\n'
        : 'webhook secret is optional again\n'
    )
  }
  if (flags['webhook-secret'] !== undefined) {
    const raw = flagString(flags, 'webhook-secret')?.trim()
    config.webhookSecret = !raw || raw === 'none' ? null : raw
    saveConfig(config)
    process.stdout.write(
      config.webhookSecret ? 'webhook secret updated\n' : 'webhook secret cleared\n'
    )
  }
  print(config)
}

async function cmdPrompt(flags: ParsedArgs['flags']): Promise<void> {
  const ref = requireFlag(flags, 'task')
  await withClient(async (client) => {
    const detail = (await client.getTask(ref)) as Task
    const projects = await client.listProjects()
    const project = projects.find((item) => item.id === detail.projectId)
    if (!project) fail(`project not found for task ${ref}`)
    process.stdout.write(renderPrompt({ project, task: detail }) + '\n')
  })
}

async function cmdVerify(argv: ParsedArgs): Promise<void> {
  const scenario =
    flagString(argv.flags, 'scenario') ?? flagString(argv.flags, 's') ?? argv.positionals[0]
  const { runVerification } = await import('../../scripts/verify-lib.ts')
  const code = await runVerification({
    scenario,
    milestone: flagString(argv.flags, 'milestone') ?? argv.positionals[1],
    fake: !flagBool(argv.flags, 'real')
  })
  process.exit(code)
}

// ---------------------------------------------------------------- main

const HELP = `orca-board ${PKG_VERSION} — multi-project task board for Orca ADE

Usage: orca-board <command> [options]

Options:
  --help, -h                   Show this help
  --version, -v                Print the version

Commands:
  init                          Create config and database defaults
  start [--open]                Start the server in the background
  serve [--port N] [--fake]     Run the server in the foreground
  stop | status                 Manage the background server
  open [--task KEY-1] [--project PAY]   Open the board in Orca or a browser
  project add|list|sync|show|limit|rm
  task create|list|show|move|comment|dispatch|cancel
  prompt --task KEY-1           Render the dispatch prompt
  doctor [--json]               Environment self-check
  config [--token T] [--port N] [--max-active-runs N] [--require-webhook-secret]
         [--webhook-secret S]
  verify [--scenario S3]        Run acceptance checks

Project options:
  --concurrency N               How many agents may run at the same time
  --max-active-runs N           Hard cap on active runs (queued/running/blocked);
                                "none" removes the cap

Board options:
  --require-webhook-secret      Refuse GitHub webhooks while no HMAC secret is
                                configured (pass "false" to switch it off again)
  --webhook-secret S            Shared secret for the GitHub HMAC signature
                                ("none" clears it)
`

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseArgs(argv)
  const command = parsed.positionals[0]
  const commandArgs: ParsedArgs = {
    positionals: parsed.positionals.slice(1),
    flags: parsed.flags
  }
  if (flagBool(parsed.flags, 'version') || command === 'version') {
    process.stdout.write(`${PKG_VERSION}\n`)
    return
  }
  if (flagBool(parsed.flags, 'help') || flagBool(parsed.flags, 'h')) {
    process.stdout.write(HELP)
    return
  }
  switch (command) {
    case undefined:
    case 'help':
      process.stdout.write(HELP)
      return
    case 'init':
      return cmdInit(parsed.flags)
    case 'start':
      return cmdStart(parsed.flags)
    case 'serve':
      return cmdServe(parsed.flags)
    case 'stop':
      return cmdStop()
    case 'status':
      return cmdStatus()
    case 'open':
      return cmdOpen(parsed.flags)
    case 'project':
      return cmdProject(commandArgs)
    case 'task':
      return cmdTask(commandArgs)
    case 'doctor':
      return cmdDoctor(parsed.flags)
    case 'config':
      return cmdConfig(parsed.flags)
    case 'prompt':
      return cmdPrompt(parsed.flags)
    case 'verify':
      return cmdVerify(commandArgs)
    default:
      fail(`unknown command: ${command}\n\n${HELP}`)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readPid(file: string): number | null {
  if (!existsSync(file)) return null
  const value = Number(readFileSync(file, 'utf8').trim())
  return Number.isFinite(value) && value > 0 ? value : null
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('cli/index.ts') ||
    process.argv[1].endsWith('orca-board') ||
    process.argv[1].endsWith('dist/cli.js') ||
    process.argv[1].endsWith('index.js') ||
    process.argv[1].endsWith('index.mjs'))

if (isEntrypoint) {
  void main().catch((error) => {
    fail(error instanceof Error ? (error.stack ?? error.message) : String(error))
  })
}

export { tryOrcaTab, trySystemOpen, parseArgs }
