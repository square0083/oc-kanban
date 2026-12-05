import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppDeps } from '../app.ts'
import { ok, readJson } from '../http.ts'
import { projectCreateSchema, projectPatchSchema } from '../../core/schema.ts'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

export function registerProjectRoutes(app: Hono, deps: AppDeps): void {
  app.get('/api/projects', (c) => {
    const projects = deps.store.listProjects().map((project) => {
      const stats = deps.store.projectStats(project.id)
      return {
        ...project,
        health: {
          mapped: Boolean(project.orcaRepoId) && project.state === 'active',
          reason:
            project.state === 'unmapped'
              ? 'not mapped to an Orca repository'
              : project.state === 'archived'
                ? 'archived'
                : null,
          activeRuns: stats.activeRuns,
          openTasks: stats.openTasks
        }
      }
    })
    return ok(c, projects)
  })

  app.post('/api/projects', async (c) => {
    const input = await readJson(c, projectCreateSchema)
    const project = deps.store.createProject(input)
    deps.bus.publish({
      type: 'notification',
      level: 'info',
      title: `Project added: ${project.key}`,
      body: project.repoPath
    })
    return ok(c, project, 201)
  })

  app.get('/api/projects/:ref', (c) => {
    const project = deps.store.requireProject(c.req.param('ref'))
    const stats = deps.store.projectStats(project.id)
    return ok(c, {
      ...project,
      health: {
        mapped: Boolean(project.orcaRepoId) && project.state === 'active',
        reason: project.state === 'unmapped' ? 'not mapped to an Orca repository' : null,
        activeRuns: stats.activeRuns,
        openTasks: stats.openTasks
      }
    })
  })

  app.patch('/api/projects/:ref', async (c) => {
    const input = await readJson(c, projectPatchSchema)
    const project = deps.store.updateProject(c.req.param('ref'), input)
    return ok(c, project)
  })

  app.post('/api/projects/:ref/sync', async (c) => {
    const project = deps.store.requireProject(c.req.param('ref'))
    return ok(c, await syncProject(deps, project.id))
  })

  app.post('/api/projects/sync', async (c) => {
    const results = []
    for (const project of deps.store.listProjects()) {
      results.push(await syncProject(deps, project.id))
    }
    return ok(c, results)
  })

  app.get('/api/projects/:ref/templates', (c) => {
    const project = deps.store.requireProject(c.req.param('ref'))
    return ok(
      c,
      deps.store
        .listPromptTemplates()
        .filter((template) => !template.projectId || template.projectId === project.id)
    )
  })

  app.post('/api/projects/:ref/templates', async (c) => {
    const project = deps.store.requireProject(c.req.param('ref'))
    const input = await readJson(c, z.object({ name: z.string().min(1), body: z.string().min(1) }))
    return ok(c, deps.store.createPromptTemplate({ ...input, projectId: project.id }), 201)
  })
}

async function syncProject(
  deps: AppDeps,
  projectId: string
): Promise<{
  projectId: string
  synced: boolean
  repoId: string | null
  state: string
  reason: string | null
}> {
  const project = deps.store.requireProject(projectId)
  let repos
  try {
    repos = await deps.adapter.listRepos(project.orcaEnvironment)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    deps.store.updateProject(project.id, { state: 'unmapped' })
    return {
      projectId: project.id,
      synced: false,
      repoId: project.orcaRepoId,
      state: 'unmapped',
      reason: `Orca CLI unavailable: ${message}`
    }
  }
  const normalizedPath = path.resolve(project.repoPath)
  const match =
    (project.orcaRepoId ? repos.find((repo) => repo.id === project.orcaRepoId) : undefined) ??
    repos.find((repo) => path.resolve(repo.path) === normalizedPath) ??
    repos.find((repo) => repo.displayName.toLowerCase() === project.name.toLowerCase()) ??
    repos.find((repo) => path.basename(repo.path).toLowerCase() === project.name.toLowerCase())
  if (!match) {
    deps.store.updateProject(project.id, { state: 'unmapped' })
    return {
      projectId: project.id,
      synced: false,
      repoId: null,
      state: 'unmapped',
      reason: `no Orca repository matches ${project.repoPath}`
    }
  }
  const updated = deps.store.updateProject(project.id, {
    orcaRepoId: match.id,
    state: 'active'
  })
  return {
    projectId: updated.id,
    synced: true,
    repoId: match.id,
    state: updated.state,
    reason: null
  }
}

export function projectRepoLink(projectId: string): string {
  return pathToFileURL(projectId).href
}
