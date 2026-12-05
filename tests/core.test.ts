import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertRunTransition,
  assertTaskTransition,
  formatTaskKey,
  isRunActive,
  newId,
  normalizeProjectKey,
  parseTaskRef,
  positionBetween,
  slugify
} from '../src/core/ids.ts'
import { AppError } from '../src/core/errors.ts'
import { assertDispatchLimit, effectiveMaxActiveRuns } from '../src/core/limits.ts'
import { renderPrompt, DEFAULT_PROMPT_TEMPLATE } from '../src/core/prompt.ts'
import { taskCreateSchema } from '../src/core/schema.ts'
import type { Project, Task } from '../src/core/types.ts'

test('normalizeProjectKey accepts 2-6 alphanumeric keys starting with a letter', () => {
  assert.equal(normalizeProjectKey('pay'), 'PAY')
  assert.equal(normalizeProjectKey('  api2 '), 'API2')
  assert.equal(normalizeProjectKey('a1'), 'A1')
  assert.equal(normalizeProjectKey('ABCDEF'), 'ABCDEF')
})

test('normalizeProjectKey rejects malformed keys with invalid_params', () => {
  for (const bad of ['', 'A', '1PAY', 'PA-Y', 'ABCDEFG', 'p a y']) {
    assert.throws(
      () => normalizeProjectKey(bad),
      (error: unknown) => error instanceof AppError && error.code === 'invalid_params',
      `expected ${JSON.stringify(bad)} to be rejected`
    )
  }
})

test('newId returns a 26-character Crockford ULID', () => {
  const id = newId()
  assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/)
  assert.notEqual(newId(), id)
})

test('formatTaskKey and parseTaskRef round-trip KEY-42 and raw ids', () => {
  assert.equal(formatTaskKey('PAY', 42), 'PAY-42')
  assert.deepEqual(parseTaskRef('PAY-42'), { key: { projectKey: 'PAY', seq: 42 } })
  assert.deepEqual(parseTaskRef(' pay-7 '), { key: { projectKey: 'PAY', seq: 7 } })
  const id = newId()
  assert.deepEqual(parseTaskRef(id), { id })
  assert.deepEqual(parseTaskRef('not-a-ref'), { id: 'not-a-ref' })
})

test('slugify normalises text, truncates and always returns a value', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world')
  assert.equal(slugify('  Multiple   spaces  '), 'multiple-spaces')
  // NFKD plus the non-letter/space collapse turns each accent into a separator.
  assert.equal(slugify('Café déjà vu'), 'cafe-de-ja-vu')
  assert.equal(slugify('***'), 'task')
  assert.equal(slugify(''), 'task')
  const long = slugify('a'.repeat(80), 10)
  assert.equal(long.length, 10)
  assert.equal(slugify('abc-', 4), 'abc')
})

test('task state machine allows the documented moves and rejects the rest', () => {
  assert.doesNotThrow(() => assertTaskTransition('backlog', 'todo'))
  assert.doesNotThrow(() => assertTaskTransition('backlog', 'doing'))
  assert.doesNotThrow(() => assertTaskTransition('doing', 'review'))
  assert.doesNotThrow(() => assertTaskTransition('review', 'done'))
  assert.doesNotThrow(() => assertTaskTransition('done', 'todo'))
  assert.doesNotThrow(() => assertTaskTransition('todo', 'todo'))
  assert.throws(
    () => assertTaskTransition('backlog', 'review'),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'invalid_transition' &&
      (error.data as { from?: string; to?: string }).from === 'backlog' &&
      (error.data as { from?: string; to?: string }).to === 'review'
  )
  assert.throws(
    () => assertTaskTransition('review', 'backlog'),
    /cannot move task from review to backlog/
  )
})

test('run state machine is one-way from terminal states', () => {
  assert.doesNotThrow(() => assertRunTransition('queued', 'dispatching'))
  assert.doesNotThrow(() => assertRunTransition('dispatching', 'running'))
  assert.doesNotThrow(() => assertRunTransition('running', 'blocked'))
  assert.doesNotThrow(() => assertRunTransition('blocked', 'completed'))
  assert.doesNotThrow(() => assertRunTransition('running', 'lost'))
  assert.throws(
    () => assertRunTransition('completed', 'running'),
    (error: unknown) => error instanceof AppError && error.code === 'invalid_transition'
  )
  assert.throws(
    () => assertRunTransition('failed', 'queued'),
    /cannot move run from failed to queued/
  )
})

test('isRunActive treats queued/dispatching/running/blocked as active', () => {
  assert.equal(isRunActive('queued'), true)
  assert.equal(isRunActive('dispatching'), true)
  assert.equal(isRunActive('running'), true)
  assert.equal(isRunActive('blocked'), true)
  assert.equal(isRunActive('completed'), false)
  assert.equal(isRunActive('failed'), false)
  assert.equal(isRunActive('lost'), false)
})

test('positionBetween produces stable fractional positions', () => {
  assert.equal(positionBetween(null, null), 1024)
  assert.equal(positionBetween(undefined, 2000), 976)
  assert.equal(positionBetween(2000, undefined), 3024)
  assert.equal(positionBetween(1000, 2000), 1500)
  assert.equal(positionBetween(1000, 1000.0000001), 1000.000001)
  assert.equal(positionBetween(1000, 1000), 2024)
  assert.equal(positionBetween(2000, 1000), 3024)
})

test('the effective active run limit prefers the project over the board default', () => {
  assert.equal(effectiveMaxActiveRuns({ projectLimit: 2, boardLimit: 5, activeRuns: 0 }), 2)
  assert.equal(effectiveMaxActiveRuns({ projectLimit: null, boardLimit: 5, activeRuns: 0 }), 5)
  assert.equal(
    effectiveMaxActiveRuns({ projectLimit: null, boardLimit: null, activeRuns: 0 }),
    null
  )
})

test('assertDispatchLimit refuses only a project that is at its cap', () => {
  assert.doesNotThrow(() =>
    assertDispatchLimit('PAY', { projectLimit: 2, boardLimit: null, activeRuns: 1 })
  )
  assert.doesNotThrow(() =>
    assertDispatchLimit('PAY', { projectLimit: null, boardLimit: null, activeRuns: 99 })
  )
  assert.throws(
    () => assertDispatchLimit('PAY', { projectLimit: 2, boardLimit: null, activeRuns: 2 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'concurrency_limited')
      assert.equal(error.status, 429)
      assert.deepEqual(error.data, { project: 'PAY', limit: 2, activeRuns: 2 })
      return true
    }
  )
})

function makeProject(): Project {
  return {
    id: 'proj_1',
    key: 'PAY',
    name: 'payments',
    repoPath: '/repo/payments',
    orcaRepoId: 'repo-1',
    orcaHostId: 'local',
    orcaEnvironment: null,
    defaultBaseBranch: 'main',
    defaultAgent: 'codex',
    promptTemplateId: null,
    concurrency: 2,
    maxActiveRuns: null,
    autoDispatch: true,
    state: 'active',
    createdAt: 1,
    updatedAt: 1
  }
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task_1',
    projectId: 'proj_1',
    seq: 42,
    title: 'Fix checkout',
    description: '',
    status: 'todo',
    priority: 2,
    position: 1024,
    attention: false,
    unverified: false,
    assignee: null,
    sourceKind: 'agent',
    sourceExternalId: null,
    sourceUrl: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

test('renderPrompt fills every documented placeholder', () => {
  const prompt = renderPrompt({ project: makeProject(), task: makeTask() })
  assert.match(prompt, /payments/)
  assert.match(prompt, /\/repo\/payments/)
  assert.match(prompt, /PAY-42/)
  assert.match(prompt, /Fix checkout/)
  assert.match(prompt, /（无描述）/)
  assert.doesNotMatch(prompt, /\{\{/)
})

test('renderPrompt supports custom templates and preserves unknown placeholders', () => {
  const prompt = renderPrompt({
    project: makeProject(),
    task: makeTask({ description: 'Checkout is broken' }),
    template: '{{ project.key }}|{{task.key}}|{{ title }}|{{missing.value}}|{{ description }}'
  })
  assert.equal(prompt, 'PAY|PAY-42|Fix checkout|{{missing.value}}|Checkout is broken')
})

test('renderPrompt falls back to the default template for blank overrides', () => {
  const prompt = renderPrompt({ project: makeProject(), task: makeTask(), template: '   ' })
  assert.equal(prompt, renderPrompt({ project: makeProject(), task: makeTask() }))
  assert.notEqual(prompt, DEFAULT_PROMPT_TEMPLATE)
  assert.doesNotMatch(prompt, /\{\{/)
})

test('taskCreateSchema applies defaults and validates enums/limits', () => {
  const parsed = taskCreateSchema.parse({ title: 'Ship it' })
  assert.equal(parsed.description, '')
  assert.equal(parsed.status, 'backlog')
  assert.equal(parsed.priority, 2)
  assert.deepEqual(parsed.labels, [])
  assert.equal(parsed.sourceKind, 'api')
  assert.equal(taskCreateSchema.safeParse({ title: '' }).success, false)
  assert.equal(taskCreateSchema.safeParse({ title: 'x', status: 'nope' }).success, false)
  assert.equal(taskCreateSchema.safeParse({ title: 'x', priority: 9 }).success, false)
})
