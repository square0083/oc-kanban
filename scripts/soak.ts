import { DatabaseSync } from 'node:sqlite'
import { startHarness } from './verify-lib.ts'

/**
 * Short soak run that exercises the board through the public HTTP API with the
 * fake Orca adapter. Intended for CI/acceptance (`pnpm soak`), and for the 24h
 * acceptance run use `SOAK_MINUTES=1440`.
 *
 * Checks: no failed requests, no duplicate active runs, no leftover poll
 * leases, and bounded heap growth. It is not a substitute for the real-Orca L3
 * smoke test.
 */

const minutes = Number(process.env.SOAK_MINUTES ?? process.argv[2] ?? '1')
const durationMs = Math.max(1_000, minutes * 60_000)
const h = await startHarness({ pollRunningMs: 25, pollBlockedMs: 25 })
const startedAt = Date.now()
const deadline = startedAt + durationMs
const warmupMs = Math.min(5_000, Math.floor(durationMs / 4))
const baselineAt = startedAt + warmupMs
let baselined = false
let heapStart = 0
let rssStart = 0
const baseline = (): void => {
  global.gc?.()
  heapStart = process.memoryUsage().heapUsed
  rssStart = process.memoryUsage().rss
  baselined = true
}
global.gc?.()
heapStart = process.memoryUsage().heapUsed
rssStart = process.memoryUsage().rss

let created = 0
let moves = 0
let comments = 0
let cancelled = 0
let errors = 0
const errorsSeen: string[] = []

const record = (error: unknown): void => {
  errors += 1
  const message = error instanceof Error ? error.message : String(error)
  if (errorsSeen.length < 20) errorsSeen.push(message)
}

const projectKeys = ['SOAK', 'LOAD']
for (const key of projectKeys) {
  const response = await h.api('POST', '/api/projects', {
    key,
    name: `soak-${key.toLowerCase()}`,
    repoPath: `${h.dir}/${key.toLowerCase()}`,
    // Map the project so the soak exercises the real dispatch path instead of
    // failing every run with `project_unmapped`.
    orcaRepoId: 'fake-repo'
  })
  if (response.status !== 201) {
    throw new Error(`project ${key} failed: ${response.status} ${JSON.stringify(response.body)}`)
  }
}

let round = 0
while (Date.now() < deadline) {
  round += 1
  const key = projectKeys[round % projectKeys.length]!
  try {
    const createdTask = await h.api('POST', '/api/tasks', {
      project: key,
      title: `soak round ${round}`,
      status: 'todo',
      sourceKind: round % 3 === 0 ? 'agent' : 'ui'
    })
    if (createdTask.status !== 201) throw new Error(`create status ${createdTask.status}`)
    created += 1
    const task = (createdTask.body as { data: { id: string; key: string } }).data

    const doing = await h.api('POST', `/api/tasks/${task.key}/move`, { status: 'doing' })
    if (doing.status !== 200) throw new Error(`move doing status ${doing.status}`)
    moves += 1

    if (round % 4 === 0) {
      const comment = await h.api('POST', `/api/tasks/${task.key}/comments`, {
        body: `soak comment ${round}`
      })
      if (comment.status !== 201) throw new Error(`comment status ${comment.status}`)
      comments += 1
    }

    if (round % 5 === 0) {
      // Every few rounds the run is cancelled instead of completed, so the
      // soak also covers the cancel path.
      const run = h.store
        .listRuns({ project: key })
        .find(
          (item) =>
            item.taskId === task.id &&
            ['queued', 'dispatching', 'running', 'blocked'].includes(item.state)
        )
      if (run) {
        const response = await h.api('POST', `/api/runs/${run.id}/cancel`)
        if (response.status !== 200) throw new Error(`cancel status ${response.status}`)
        cancelled += 1
      }
    } else {
      const review = await h.api('POST', `/api/tasks/${task.key}/move`, { status: 'review' })
      if (review.status !== 200) throw new Error(`move review status ${review.status}`)
      moves += 1
    }
  } catch (error) {
    record(error)
  }

  if (!baselined && Date.now() >= baselineAt) baseline()
  // Keep the loop cheap enough to be a load test rather than a DOS.
  await new Promise((resolve) => setTimeout(resolve, 10))
}
if (!baselined) baseline()

await new Promise((resolve) => setTimeout(resolve, 500))

const runs = h.store.listRuns()
const active = runs.filter((run) =>
  ['queued', 'dispatching', 'running', 'blocked'].includes(run.state)
)
const perTask = new Map<string, number>()
for (const run of active) perTask.set(run.taskId, (perTask.get(run.taskId) ?? 0) + 1)
const duplicateActiveRuns = [...perTask.values()].filter((count) => count > 1).length
const now = Date.now()
const activeLeases = active.filter((run) => (run.pollLeaseUntil ?? 0) > now).length

type LeaseRow = { leases: number }
const db = new DatabaseSync(h.config.dbPath, { readOnly: true })
let futureLeases = 0
try {
  const rows = db
    .prepare(
      'SELECT COUNT(*) AS leases FROM runs WHERE poll_lease_until IS NOT NULL AND poll_lease_until > ?'
    )
    .all(now) as LeaseRow[]
  futureLeases = Number(rows[0]?.leases ?? 0)
} finally {
  db.close()
}

global.gc?.()
const heapEnd = process.memoryUsage().heapUsed
const rssEnd = process.memoryUsage().rss
const heapGrowth = heapStart === 0 ? 0 : ((heapEnd - heapStart) / heapStart) * 100
const rssGrowth = rssStart === 0 ? 0 : ((rssEnd - rssStart) / rssStart) * 100
const elapsedSec = (Date.now() - startedAt) / 1000

const summary = {
  minutesRequested: minutes,
  elapsedSec,
  rounds: round,
  created,
  moves,
  comments,
  cancelled,
  errors,
  errorsSeen,
  runs: runs.length,
  activeRuns: active.length,
  duplicateActiveRuns,
  futureLeases,
  activeLeases,
  warmupMs,
  heapStart,
  heapEnd,
  heapGrowthPct: Number(heapGrowth.toFixed(2)),
  rssStart,
  rssEnd,
  rssGrowthPct: Number(rssGrowth.toFixed(2))
}
console.log(JSON.stringify(summary, null, 2))

await h.close()

const failed = errors > 0 || duplicateActiveRuns > 0 || futureLeases > 0 || heapGrowth > 10
if (failed) {
  console.error('soak FAILED')
  process.exitCode = 1
} else {
  console.log(
    `soak PASS: ${elapsedSec}s, ${created} tasks, ${cancelled} cancelled runs, no duplicate runs or stuck leases`
  )
}
