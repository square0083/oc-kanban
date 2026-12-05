import type { Hono } from 'hono'
import { createHmac, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import type { AppDeps } from '../app.ts'
import { AppError } from '../../core/errors.ts'
import { ok } from '../http.ts'
import type { Project, TaskStatus } from '../../core/types.ts'

interface GitHubIssuePayload {
  action?: string
  issue?: {
    number: number
    title: string
    body?: string | null
    state?: string
    html_url?: string
    labels?: Array<string | { name?: string }>
  }
  repository?: {
    name?: string
    full_name?: string
  }
}

export function registerWebhookRoutes(app: Hono, deps: AppDeps): void {
  app.post('/api/webhooks/github', async (c) => {
    const secret = deps.config.webhookSecret
    // The webhook route is the only one without a bearer token. When the
    // operator asked for a mandatory secret and none is configured, every
    // delivery is refused instead of being trusted.
    if (!secret && deps.config.requireWebhookSecret) {
      throw new AppError(
        'forbidden',
        'GitHub webhooks are disabled: no webhook secret is configured'
      )
    }
    const raw = await c.req.text()
    if (secret) {
      const signature = c.req.header('x-hub-signature-256') ?? ''
      if (!verifySignature(secret, raw, signature)) {
        throw new AppError('forbidden', 'invalid GitHub webhook signature')
      }
    }
    let payload: GitHubIssuePayload
    try {
      payload = JSON.parse(raw) as GitHubIssuePayload
    } catch {
      throw new AppError('invalid_params', 'webhook body must be JSON')
    }
    const event = c.req.header('x-github-event') ?? ''
    if (event !== 'issues' || !payload.issue || !payload.repository) {
      return ok(c, { ignored: true, reason: 'not an issues event' }, 202)
    }
    const project = findProject(deps, payload.repository)
    if (!project) {
      return ok(c, { ignored: true, reason: 'no matching project' }, 202)
    }
    const issue = payload.issue
    const externalId = `${payload.repository.full_name ?? payload.repository.name}#${issue.number}`
    const labels = (issue.labels ?? [])
      .map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
      .filter(Boolean)
    const existing = deps.store.findExternalLink('github', externalId)
    const desiredStatus: TaskStatus =
      issue.state === 'closed' ? 'done' : payload.action === 'opened' ? 'todo' : 'todo'

    if (existing) {
      const task = deps.store.updateTask(existing.taskId, {
        title: issue.title,
        description: issue.body ?? '',
        labels
      })
      deps.store.upsertExternalLink({
        taskId: task.id,
        provider: 'github',
        externalId,
        url: issue.html_url ?? null
      })
      if (issue.state === 'closed' && task.status !== 'done') {
        try {
          deps.store.setTaskStatusForSystem(task.id, 'done', 'github', 'issue closed')
        } catch {
          // ignore illegal transitions from a stale webhook
        }
      } else if (
        issue.state === 'open' &&
        (task.status === 'done' || payload.action === 'reopened')
      ) {
        try {
          deps.store.setTaskStatusForSystem(task.id, 'todo', 'github', 'issue reopened')
        } catch {
          // ignore
        }
      }
      const updated = deps.store.requireTask(task.id)
      deps.bus.publish({ type: 'task.updated', task: updated })
      return ok(c, { updated: true, task: updated }, 202)
    }

    const task = deps.store.createTask({
      projectId: project.id,
      title: issue.title,
      description: issue.body ?? '',
      status: desiredStatus,
      priority: 2,
      labels,
      sourceKind: 'github',
      sourceExternalId: externalId,
      sourceUrl: issue.html_url ?? null
    })
    deps.store.upsertExternalLink({
      taskId: task.id,
      provider: 'github',
      externalId,
      url: issue.html_url ?? null
    })
    deps.bus.publish({ type: 'task.created', task })
    return ok(c, { created: true, task }, 202)
  })
}

function findProject(
  deps: AppDeps,
  repository: { name?: string; full_name?: string }
): Project | null {
  const name = (repository.name ?? '').toLowerCase()
  const fullName = (repository.full_name ?? '').toLowerCase()
  const projects = deps.store.listProjects()
  return (
    projects.find((project) => path.basename(project.repoPath).toLowerCase() === name) ??
    projects.find((project) => project.name.toLowerCase() === name) ??
    projects.find((project) => project.repoPath.toLowerCase().endsWith(`/${name}`)) ??
    projects.find((project) => fullName.endsWith(project.name.toLowerCase())) ??
    null
  )
}

function verifySignature(secret: string, body: string, signature: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
  const left = Buffer.from(expected)
  const right = Buffer.from(signature)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}
