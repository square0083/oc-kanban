#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { loadConfigIfPresent, localBaseUrl } from '../server/config.ts'
import { BoardClient, BoardApiError } from '../cli/client.ts'

const VERSION = '0.1.0'

function resolveConnection(): { client: BoardClient; url: string } {
  const stored = loadConfigIfPresent()
  const url =
    process.env.ORCA_BOARD_URL?.trim() || (stored ? localBaseUrl(stored) : 'http://127.0.0.1:4317')
  const token = process.env.ORCA_BOARD_TOKEN?.trim() || stored?.token
  if (!token) {
    throw new Error(
      'orca-board: no token found. Start the board once (`orca-board init`) or set ORCA_BOARD_TOKEN.'
    )
  }
  return { client: new BoardClient(url, token), url }
}

const connection = resolveConnection()
const client = connection.client

const server = new McpServer({
  name: 'orca-board',
  version: VERSION
})

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  structuredContent?: Record<string, unknown>
}

function ok(data: unknown): ToolResult {
  return {
    content: [
      { type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }
    ],
    structuredContent:
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : { data }
  }
}

function errorResult(error: unknown): ToolResult {
  if (error instanceof BoardApiError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `orca-board error (${error.code}): ${error.message}${
            error.data ? `\n${JSON.stringify(error.data, null, 2)}` : ''
          }`
        }
      ]
    }
  }
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `orca-board error: ${error instanceof Error ? error.message : String(error)}`
      }
    ]
  }
}

async function guarded<T>(fn: () => Promise<T>): Promise<ToolResult> {
  try {
    return ok(await fn())
  } catch (error) {
    return errorResult(error)
  }
}

function cwdDefault(cwd?: string): string {
  return cwd ?? process.cwd()
}

server.registerTool(
  'board_list_projects',
  {
    title: 'List board projects',
    description:
      'List every project registered on the Orca Board with its key, state, repo path and Orca mapping health.',
    inputSchema: {}
  },
  async () => guarded(() => client.listProjects())
)

server.registerTool(
  'board_create_task',
  {
    title: 'Create a board task',
    description:
      'Create a task on the Orca Board. The project is inferred from `project`/`projectId`, or from `cwd` (defaults to the agent working directory). Returns the task id and human key such as PAY-42.',
    inputSchema: {
      title: z.string().min(1).describe('Short imperative task title'),
      description: z
        .string()
        .optional()
        .describe('Full task body, acceptance criteria and context'),
      project: z.string().optional().describe('Project key, id or name'),
      projectId: z.string().optional().describe('Project id'),
      cwd: z.string().optional().describe('Working directory used to infer the project'),
      status: z
        .enum(['backlog', 'todo', 'doing', 'review', 'done'])
        .optional()
        .describe('Initial status (default backlog)'),
      priority: z.number().int().min(0).max(3).optional().describe('0 = urgent, 3 = low'),
      labels: z.array(z.string()).optional().describe('Labels such as bug, frontend'),
      sourceKind: z.enum(['ui', 'agent', 'github', 'api']).optional().describe('Defaults to agent')
    }
  },
  async (args) =>
    guarded(() =>
      client.createTask({
        ...args,
        cwd: cwdDefault(args.cwd),
        sourceKind: args.sourceKind ?? 'agent'
      })
    )
)

server.registerTool(
  'board_list_tasks',
  {
    title: 'List board tasks',
    description: 'List tasks filtered by project, status, label or free-text query.',
    inputSchema: {
      project: z.string().optional().describe('Project key, id or name'),
      status: z.enum(['backlog', 'todo', 'doing', 'review', 'done']).optional(),
      label: z.string().optional(),
      q: z.string().optional().describe('Free-text search over title and description'),
      limit: z.number().int().min(1).max(500).optional()
    }
  },
  async (args) => guarded(() => client.listTasks(args))
)

server.registerTool(
  'board_get_task',
  {
    title: 'Get a board task',
    description:
      'Fetch a task with its comments, activity timeline and run history. Accepts a key (PAY-42) or a raw id.',
    inputSchema: {
      id: z.string().min(1).describe('Task key such as PAY-42, or the task id')
    }
  },
  async (args) => guarded(() => client.getTask(args.id))
)

server.registerTool(
  'board_update_task',
  {
    title: 'Update a board task',
    description:
      'Update task fields. Use attention=true to flag that a human should look at it. Set unverified=false after verifying a polling-detected completion.',
    inputSchema: {
      id: z.string().min(1).describe('Task key such as PAY-42, or the task id'),
      title: z.string().optional(),
      description: z.string().optional(),
      priority: z.number().int().min(0).max(3).optional(),
      labels: z.array(z.string()).optional(),
      attention: z.boolean().optional(),
      unverified: z.boolean().optional()
    }
  },
  async ({ id, ...patch }) => guarded(() => client.updateTask(id, { ...patch, actor: 'agent' }))
)

server.registerTool(
  'board_move_task',
  {
    title: 'Move a board task',
    description:
      'Move a task between backlog, todo, doing, review and done. Agents should move to review when finished, and avoid done (humans verify).',
    inputSchema: {
      id: z.string().min(1).describe('Task key such as PAY-42, or the task id'),
      status: z.enum(['backlog', 'todo', 'doing', 'review', 'done']),
      position: z.number().optional().describe('Optional fractional position within the column')
    }
  },
  async ({ id, status, position }) =>
    guarded(() => client.moveTask(id, { status, position, actor: 'agent' }))
)

server.registerTool(
  'board_comment',
  {
    title: 'Comment on a board task',
    description:
      'Add a comment to a task. Use this as the primary completion callback: summarise changes, tests and PR links, then call board_move_task to review.',
    inputSchema: {
      id: z.string().min(1).describe('Task key such as PAY-42, or the task id'),
      body: z.string().min(1).describe('Markdown comment body'),
      authorRef: z.string().optional().describe('Agent name or session id')
    }
  },
  async ({ id, body, authorRef }) =>
    guarded(() => client.comment(id, { body, authorKind: 'agent', authorRef }))
)

server.registerTool(
  'board_claim_task',
  {
    title: 'Claim a board task',
    description:
      'Mark a task as assigned to this agent so humans and other agents can see ownership.',
    inputSchema: {
      id: z.string().min(1).describe('Task key such as PAY-42, or the task id'),
      agent: z.string().optional().describe('Agent name, defaults to $ORCA_AGENT or opencode')
    }
  },
  async ({ id, agent }) =>
    guarded(() =>
      client.claim(id, {
        agent: agent ?? process.env.ORCA_AGENT ?? process.env.ORCA_AGENT_NAME ?? 'agent'
      })
    )
)

server.registerTool(
  'board_dispatch_task',
  {
    title: 'Dispatch a task to an Orca worktree',
    description:
      'Queue a task for automatic dispatch: the board creates an Orca worktree and launches an agent with the rendered prompt. Requires the project to be mapped to an Orca repo.',
    inputSchema: {
      id: z.string().min(1).describe('Task key such as PAY-42, or the task id'),
      agent: z.string().optional().describe('Override the project default agent')
    }
  },
  async ({ id, agent }) => guarded(() => client.dispatch(id, { agent }))
)

async function main(): Promise<void> {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  process.stderr.write(`orca-board-mcp ${VERSION} connected to ${connection.url}\n`)
}

void main().catch((error) => {
  process.stderr.write(
    `orca-board-mcp failed: ${error instanceof Error ? error.message : String(error)}\n`
  )
  process.exit(1)
})
