import type {
  DispatchResult,
  OrcaAdapter,
  OrcaAgent,
  OrcaRepo,
  OrcaWorkspace,
  Project,
  Task
} from '../../core/types.ts'
import { AppError } from '../../core/errors.ts'
import { formatTaskKey, newId, slugify } from '../../core/ids.ts'

export interface FakeAgentState {
  state: string
  worktreeId: string
  workspace: string
}

export class FakeOrcaAdapter implements OrcaAdapter {
  readonly name = 'fake'
  repos: OrcaRepo[]
  agents = new Map<string, OrcaAgent>()
  workspaces: OrcaWorkspace[] = []
  createCalls: Array<{ project: Project; task: Task; prompt: string }> = []
  openTabCalls: string[] = []
  failNextCreate: Error | null = null
  delayMs = 0
  private seq = 0

  constructor(
    options: { repos?: OrcaRepo[]; failNextCreate?: Error | null; delayMs?: number } = {}
  ) {
    this.repos = options.repos ?? []
    this.failNextCreate = options.failNextCreate ?? null
    this.delayMs = options.delayMs ?? 0
  }

  taskName(project: Project, task: Task): string {
    return `${project.key}-${task.seq}-${slugify(task.title)}`
  }

  async listRepos(): Promise<OrcaRepo[]> {
    return this.repos
  }

  async createWorkspace(input: {
    project: Project
    task: Task
    prompt: string
  }): Promise<DispatchResult> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    if (this.failNextCreate) {
      const error = this.failNextCreate
      this.failNextCreate = null
      throw error
    }
    this.createCalls.push(input)
    this.seq += 1
    const name = this.taskName(input.project, input.task)
    const worktreePath = `/tmp/orca-board-fake/${name}-${this.seq}`
    const workspaceId = `fake-repo::${worktreePath}`
    const agentHandle = `agent-${newId()}`
    this.agents.set(agentHandle, {
      orcaSessionId: agentHandle,
      kind: 'terminal',
      agent: input.project.defaultAgent,
      state: 'working',
      worktreeId: workspaceId,
      workspace: name,
      hostId: 'local',
      paneKey: null,
      title: formatTaskKey(input.project.key, input.task.seq)
    })
    this.workspaces.push({
      id: workspaceId,
      repoId: 'fake-repo',
      path: worktreePath,
      branch: `board/${name}`,
      hostId: 'local',
      displayName: name
    })
    return {
      workspaceId,
      worktreePath,
      branch: `board/${name}`,
      agentHandle,
      operationId: `op-${this.seq}`
    }
  }

  async listAgents(): Promise<OrcaAgent[]> {
    return [...this.agents.values()]
  }

  async listWorkspaces(): Promise<OrcaWorkspace[]> {
    return [...this.workspaces]
  }

  /** Registers a workspace that already exists in Orca, e.g. an orphan of a crashed dispatch. */
  addWorkspace(workspace: {
    path: string
    branch?: string | null
    repoId?: string | null
    displayName?: string | null
  }): OrcaWorkspace {
    const entry: OrcaWorkspace = {
      id: `${workspace.repoId ?? 'fake-repo'}::${workspace.path}`,
      repoId: workspace.repoId ?? 'fake-repo',
      path: workspace.path,
      branch: workspace.branch ?? null,
      hostId: 'local',
      displayName: workspace.displayName ?? null
    }
    this.workspaces.push(entry)
    return entry
  }

  async showWorkspace(selector: string): Promise<OrcaWorkspace | null> {
    for (const agent of this.agents.values()) {
      if (agent.worktreeId === selector) {
        return {
          id: selector,
          repoId: 'fake-repo',
          path: selector.split('::')[1] ?? selector,
          branch: null,
          hostId: 'local',
          displayName: agent.workspace
        }
      }
    }
    return null
  }

  async removeWorkspace(selector: string): Promise<void> {
    for (const [handle, agent] of this.agents) {
      if (agent.worktreeId === selector) this.agents.delete(handle)
    }
  }

  async openTab(url: string): Promise<void> {
    this.openTabCalls.push(url)
  }

  setAgentState(handle: string, state: string): void {
    const agent = this.agents.get(handle)
    if (!agent) throw new AppError('not_found', `fake agent not found: ${handle}`)
    this.agents.set(handle, { ...agent, state })
  }

  setStateByWorkspace(workspaceId: string, state: string): void {
    for (const [handle, agent] of this.agents) {
      if (agent.worktreeId === workspaceId) this.agents.set(handle, { ...agent, state })
    }
  }
}
