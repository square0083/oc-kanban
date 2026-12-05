import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { startHarness, type Harness } from '../scripts/verify-lib.ts'
import type { Project } from '../src/core/types.ts'

interface Envelope<T> {
  ok: boolean
  data: T
  error?: { code: string; message: string }
}

interface DoctorReport {
  ok: boolean
  checks: Array<{ name: string; ok: boolean; detail: string; required: boolean }>
}

const PAYLOAD = JSON.stringify({
  action: 'opened',
  issue: {
    number: 11,
    title: 'Strict issue',
    body: 'from github',
    state: 'open',
    html_url: 'https://example.test/issues/11',
    labels: []
  },
  repository: { name: 'strict-repo', full_name: 'acme/strict-repo' }
})

async function createProject(h: Harness): Promise<Project> {
  const response = await h.api<Envelope<Project>>('POST', '/api/projects', {
    key: 'STR',
    name: 'strict-repo',
    repoPath: `${h.dir}/strict-repo`,
    orcaRepoId: null
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body.data
}

async function post(
  h: Harness,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Envelope<unknown> }> {
  const response = await fetch(`${h.url}/api/webhooks/github`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'issues', ...headers },
    body: PAYLOAD
  })
  const body = (await response.json()) as Envelope<unknown>
  return { status: response.status, body }
}

async function doctor(h: Harness): Promise<DoctorReport> {
  const response = await h.api<Envelope<DoctorReport>>('GET', '/api/doctor')
  assert.equal(response.status, 200)
  return response.body.data
}

function sign(secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(PAYLOAD).digest('hex')}`
}

test('a required webhook secret refuses every delivery while none is configured', async () => {
  const h = await startHarness({ requireWebhookSecret: true })
  try {
    await createProject(h)
    const refused = await post(h)
    assert.equal(refused.status, 403, JSON.stringify(refused.body))
    assert.equal(refused.body.error?.code, 'forbidden')
    assert.match(refused.body.error?.message ?? '', /no webhook secret/i)
    // Nothing was written into the board.
    assert.equal(h.store.listTasks({ project: 'STR' }).length, 0)
  } finally {
    await h.close()
  }
})

test('a required webhook secret with a configured secret still checks the signature', async () => {
  const h = await startHarness({ requireWebhookSecret: true, webhookSecret: 'top-secret' })
  try {
    await createProject(h)
    const unsigned = await post(h)
    assert.equal(unsigned.status, 403, JSON.stringify(unsigned.body))
    assert.equal(unsigned.body.error?.code, 'forbidden')

    const signed = await post(h, { 'x-hub-signature-256': sign('top-secret') })
    assert.equal(signed.status, 202, JSON.stringify(signed.body))
    assert.equal(h.store.listTasks({ project: 'STR' }).length, 1)
  } finally {
    await h.close()
  }
})

test('without the switch an unsigned webhook is still accepted', async () => {
  const h = await startHarness({})
  try {
    await createProject(h)
    const accepted = await post(h)
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body))
    assert.equal(h.store.listTasks({ project: 'STR' }).length, 1)
  } finally {
    await h.close()
  }
})

test('the doctor fails when a required webhook secret is missing', async () => {
  const h = await startHarness({ requireWebhookSecret: true })
  try {
    const report = await doctor(h)
    assert.equal(report.ok, false)
    const check = report.checks.find((item) => item.name === 'webhook-secret')
    assert.ok(check, 'the webhook-secret check is missing')
    assert.equal(check.ok, false)
    assert.equal(check.required, true)
  } finally {
    await h.close()
  }
})

test('the doctor passes when the secret is configured or not required', async () => {
  const relaxed = await startHarness({})
  try {
    const report = await doctor(relaxed)
    const check = report.checks.find((item) => item.name === 'webhook-secret')
    assert.ok(check)
    assert.equal(check.ok, true)
    assert.equal(check.required, false)
  } finally {
    await relaxed.close()
  }

  const secured = await startHarness({ requireWebhookSecret: true, webhookSecret: 'top-secret' })
  try {
    const report = await doctor(secured)
    const check = report.checks.find((item) => item.name === 'webhook-secret')
    assert.ok(check)
    assert.equal(check.ok, true)
    assert.equal(report.ok, true)
  } finally {
    await secured.close()
  }
})
