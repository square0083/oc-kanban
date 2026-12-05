import { z } from 'zod'
import { PROJECT_STATES, RUN_STATES, TASK_SOURCES, TASK_STATUSES } from './types.ts'

export const projectCreateSchema = z.object({
  key: z.string().min(2).max(6),
  name: z.string().min(1).max(120),
  repoPath: z.string().min(1),
  orcaRepoId: z.string().nullish(),
  orcaHostId: z.string().min(1).default('local'),
  orcaEnvironment: z.string().nullish(),
  defaultBaseBranch: z.string().min(1).default('main'),
  defaultAgent: z.string().min(1).default('codex'),
  promptTemplateId: z.string().nullish(),
  concurrency: z.number().int().min(1).max(16).default(2),
  maxActiveRuns: z.number().int().min(1).max(100).nullish(),
  autoDispatch: z.boolean().default(true)
})

export const projectPatchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  repoPath: z.string().min(1).optional(),
  orcaRepoId: z.string().nullish(),
  orcaHostId: z.string().min(1).optional(),
  orcaEnvironment: z.string().nullish(),
  defaultBaseBranch: z.string().min(1).optional(),
  defaultAgent: z.string().min(1).optional(),
  promptTemplateId: z.string().nullish(),
  concurrency: z.number().int().min(1).max(16).optional(),
  maxActiveRuns: z.number().int().min(1).max(100).nullish(),
  autoDispatch: z.boolean().optional(),
  state: z.enum(PROJECT_STATES).optional()
})

export const taskCreateSchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  title: z.string().min(1).max(300),
  description: z.string().max(100_000).default(''),
  status: z.enum(TASK_STATUSES).default('backlog'),
  priority: z.number().int().min(0).max(3).default(2),
  labels: z.array(z.string().min(1).max(40)).max(20).default([]),
  assigneeKind: z.enum(['human', 'agent']).nullish(),
  assigneeRef: z.string().max(200).nullish(),
  sourceKind: z.enum(TASK_SOURCES).default('api'),
  sourceExternalId: z.string().nullish(),
  sourceUrl: z.string().nullish()
})

export const taskPatchSchema = z.object({
  title: z.string().min(1).max(300).optional(),
  description: z.string().max(100_000).optional(),
  priority: z.number().int().min(0).max(3).optional(),
  labels: z.array(z.string().min(1).max(40)).max(20).optional(),
  attention: z.boolean().optional(),
  unverified: z.boolean().optional(),
  assigneeKind: z.enum(['human', 'agent']).nullish(),
  assigneeRef: z.string().max(200).nullish(),
  actor: z.enum(['human', 'agent', 'system']).default('human')
})

export const taskMoveSchema = z.object({
  status: z.enum(TASK_STATUSES),
  position: z.number().finite().optional(),
  afterId: z.string().optional(),
  beforeId: z.string().optional(),
  actor: z.enum(['human', 'agent', 'system']).default('human')
})

export const commentSchema = z.object({
  body: z.string().min(1).max(100_000),
  authorKind: z.enum(['human', 'agent', 'system']).default('agent'),
  authorRef: z.string().max(200).nullish()
})

export const claimSchema = z.object({
  agent: z.string().min(1).max(120).optional()
})

export const dispatchSchema = z.object({
  agent: z.string().min(1).max(120).optional()
})

export const taskListQuerySchema = z.object({
  project: z.string().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  assignee: z.string().optional(),
  label: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional()
})

export const runQuerySchema = z.object({
  state: z.enum(RUN_STATES).optional(),
  project: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional()
})

export const promptTemplateSchema = z.object({
  projectId: z.string().nullable().optional(),
  name: z.string().min(1).max(120),
  body: z.string().min(1).max(100_000)
})

export const projectSyncSchema = z.object({
  all: z.boolean().default(false)
})

export type ProjectCreateInput = z.infer<typeof projectCreateSchema>
export type ProjectPatchInput = z.infer<typeof projectPatchSchema>
export type TaskCreateInput = z.infer<typeof taskCreateSchema>
export type TaskPatchInput = z.infer<typeof taskPatchSchema>
export type TaskMoveInput = z.infer<typeof taskMoveSchema>
export type CommentInput = z.infer<typeof commentSchema>
