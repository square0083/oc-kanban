import { serve } from '@hono/node-server'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { ensureConfig, localBaseUrl, portFilePath, type BoardConfig } from './config.ts'
import { openStore, type BoardStore } from './db.ts'
import { EventBus } from './events.ts'
import { createOrcaAdapter } from './adapters/index.ts'
import { Dispatcher } from './jobs/dispatcher.ts'
import { Poller } from './jobs/poller.ts'
import { Jobs } from './jobs/index.ts'
import { linkPullRequest } from './jobs/pr.ts'
import { createApp } from './app.ts'
import type { OrcaAdapter } from '../core/types.ts'

export interface RunningServer {
  config: BoardConfig
  store: BoardStore
  bus: EventBus
  adapter: OrcaAdapter
  jobs: Jobs
  url: string
  token: string
  close: () => Promise<void>
}

export interface StartOptions {
  port?: number
  host?: string
  dbPath?: string
  fake?: boolean
  full?: boolean
  webDist?: string
}

export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
  const config = ensureConfig()
  if (options.port !== undefined) config.port = options.port
  if (options.host) config.host = options.host
  if (options.dbPath) config.dbPath = options.dbPath
  const loopback = new Set(['127.0.0.1', 'localhost', '::1'])
  if (!loopback.has(config.host) && process.env.ORCA_BOARD_ALLOW_NON_LOOPBACK !== '1') {
    throw new Error(
      `refusing to listen on ${config.host}: the board exposes a bearer token and must stay loopback-only. ` +
        'Set ORCA_BOARD_ALLOW_NON_LOOPBACK=1 to override at your own risk.'
    )
  }
  const store = openStore(config.dbPath)
  const bus = new EventBus()
  const recovered = store.recoverInterruptedRuns()
  for (const run of recovered) {
    bus.publish({ type: 'run.updated', run })
    bus.publish({
      type: 'notification',
      level: 'warning',
      title: 'Recovered an interrupted run',
      body: `run ${run.id.slice(0, 8)} is now ${run.state} after restart`
    })
  }
  const adapter = createOrcaAdapter({ cli: config.orcaCli, fake: options.fake })
  const dispatcher = new Dispatcher({
    store,
    adapter,
    bus,
    pollRunningMs: config.pollRunningMs
  })
  const poller = new Poller({
    store,
    adapter,
    bus,
    pollRunningMs: config.pollRunningMs,
    pollBlockedMs: config.pollBlockedMs,
    pollErrorMs: config.pollErrorMs,
    maxRunMinutes: config.maxRunMinutes,
    linkPr: async (run, project) => {
      await linkPullRequest(store, run, project)
    }
  })
  const jobs = new Jobs(dispatcher, poller)
  const app = createApp({
    config,
    store,
    bus,
    adapter,
    jobs,
    webDist: options.webDist ?? config.webDist
  })

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const instance = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
      resolve(instance)
    })
    instance.on('error', reject)
  })

  const address = server.address()
  if (address && typeof address === 'object' && address.port && config.port === 0) {
    config.port = address.port
  }

  if (config.host === '127.0.0.1' || config.host === 'localhost') {
    try {
      writeFileSync(portFilePath(), String(config.port))
    } catch {
      // ignore
    }
  }
  if (options.full !== false) jobs.start()

  const url = localBaseUrl(config)
  return {
    config,
    store,
    bus,
    adapter,
    jobs,
    url,
    token: config.token,
    close: async () => {
      jobs.stop()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
      store.close()
      const file = portFilePath()
      if (existsSync(file)) rmSync(file, { force: true })
    }
  }
}
