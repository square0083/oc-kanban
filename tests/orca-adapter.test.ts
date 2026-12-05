import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { OrcaCliAdapter, type CommandRunner } from '../src/server/adapters/orca.ts'
import type { Project, Task } from '../src/core/types.ts'

/**
 * Snapshot tests against JSON captured from the real Orca CLI (see
 * `fixtures/orca-json/`). They fail when the CLI output shape changes, which
 * is the main risk of the integration (plan risk table: "Orca CLI JSON shape
 * changes").
 */

const FIXTURES = path.resolve('fixtures/orca-json')

function fixture(name: string): string {
  return readFileSync(path.join(FIXTURES, name), 'utf8')
}

function adapterFor(stdout: string): { adapter: OrcaCliAdapter; calls: string[][] } {
  const calls: string[][] = []
  const runner: CommandRunner = async (_command, args) => {
    calls.push(args)
    return { stdout, stderr: '' }
  }
  return { adapter: new OrcaCliAdapter({ cli: 'orca', runner }), calls }
}

const project: Project = {
  id: '01JPROJECT',
  key: 'SMK',
  name: 'sandbox',
  repoPath: '/tmp/orca-board-sandbox',
  orcaRepoId: '4641fb96-a9d4-4697-b494-ec4c09e1389c',
  orcaHostId: 'local',
  orcaEnvironment: null,
  defaultBaseBranch: 'main',
  defaultAgent: 'codex',
  promptTemplateId: null,
  concurrency: 2,
  maxActiveRuns: null,
  autoDispatch: true,
  state: 'active',
  createdAt: 0,
  updatedAt: 0
}

const task: Task = {
  id: '01JTASK',
  projectId: '01JPROJECT',
  seq: 1,
  title: 'Real dispatch smoke',
  description: '',
  status: 'doing',
  priority: 2,
  position: 1024,
  attention: false,
  unverified: false,
  assignee: null,
  sourceKind: 'ui',
  sourceExternalId: null,
  sourceUrl: null,
  createdAt: 0,
  updatedAt: 0
}

test('the real worktree create payload is parsed into a workspace', async () => {
  const { adapter, calls } = adapterFor(fixture('worktree-create.json'))
  const result = await adapter.createWorkspace({ project, task, prompt: 'go' })
  assert.equal(
    result.workspaceId,
    '4641fb96-a9d4-4697-b494-ec4c09e1389c::/home/square0083/orca/workspaces/orca-board-sandbox/smoke-capture'
  )
  assert.equal(
    result.worktreePath,
    '/home/square0083/orca/workspaces/orca-board-sandbox/smoke-capture'
  )
  // `refs/heads/` is stripped so the branch can be handed to `gh pr list`.
  assert.equal(result.branch, 'smoke-capture')
  const args = calls[0] ?? []
  assert.deepEqual(args.slice(0, 2), ['worktree', 'create'])
  assert.ok(args.includes('id:4641fb96-a9d4-4697-b494-ec4c09e1389c'))
  assert.ok(args.includes('--no-parent'))
  assert.ok(args.includes('--json'))
})

test('the real agent launch payload exposes the terminal handle and operation id', async () => {
  const { adapter } = adapterFor(fixture('worktree-create-agent.json'))
  const result = await adapter.createWorkspace({ project, task, prompt: 'go' })
  assert.ok(result.workspaceId.includes('smoke-agent'))
  assert.equal(
    result.worktreePath,
    '/home/square0083/orca/workspaces/orca-board-sandbox/smoke-agent'
  )
  assert.equal(result.branch, 'smoke-agent')
  assert.ok(result.agentHandle.startsWith('term_'))
  assert.ok(result.operationId)
})

test('the real agent list payload keeps session, state and worktree', async () => {
  const { adapter } = adapterFor(fixture('agent-list-smoke.json'))
  const agents = await adapter.listAgents()
  const smoke = agents.find((agent) => agent.workspace === 'smoke-agent')
  assert.ok(smoke, 'smoke agent not found')
  assert.equal(smoke.state, 'done')
  assert.equal(smoke.agent, 'codex')
  assert.equal(smoke.kind, 'terminal')
  assert.ok(smoke.orcaSessionId)
  assert.ok(smoke.worktreeId?.includes('smoke-agent'))
})

test('the real repo list payload maps to board projects', async () => {
  const { adapter } = adapterFor(fixture('repo-list.json'))
  const repos = await adapter.listRepos()
  assert.ok(repos.length > 0)
  const first = repos[0]!
  assert.ok(first.id)
  assert.ok(first.path.startsWith('/'))
  assert.equal(first.kind, 'git')
})

test('a non-JSON CLI response fails with a typed error', async () => {
  const { adapter } = adapterFor('not json at all')
  await assert.rejects(
    () => adapter.listRepos(),
    (error: unknown) => (error as { code?: string }).code === 'orca_cli_failed'
  )
})

test('an error envelope fails with the CLI message', async () => {
  const { adapter } = adapterFor(
    JSON.stringify({ ok: false, error: { code: 'not_found', message: 'no such repo' } })
  )
  await assert.rejects(
    () => adapter.listRepos(),
    (error: unknown) =>
      (error as { code?: string }).code === 'orca_cli_failed' &&
      /no such repo/.test((error as Error).message)
  )
})
