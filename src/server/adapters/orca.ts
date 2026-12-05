import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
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
import { formatTaskKey, slugify } from '../../core/ids.ts'

const execFileAsync = promisify(execFile)

export type CommandRunner = (
  command: string,
  args: string[]
) => Promise<{ stdout: string; stderr: string }>

export interface OrcaCliOptions {
  cli?: string
  runner?: CommandRunner
  timeoutMs?: number
  environment?: string | null
}

interface OrcaEnvelope {
  ok?: boolean
  result?: Record<string, unknown>
  error?: { code?: string; message?: string }
}

function normalizeBranch(branch: string): string {
  return branch.replace(/^refs\/heads\//, '')
}

export class OrcaCliAdapter implements OrcaAdapter {
  readonly name = 'orca-cli'
  private readonly cli: string
  private readonly runner: CommandRunner
  private readonly timeoutMs: number
  private defaultEnvironment: string | null

  constructor(options: OrcaCliOptions = {}) {
    this.cli = options.cli || process.env.ORCA_CLI || process.env.ORCA_CLI_COMMAND || 'orca'
    this.runner = options.runner ?? ((command, args) => this.exec(command, args))
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.defaultEnvironment = options.environment ?? null
  }

  private async exec(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    try {
      return await execFileAsync(command, args, {
        timeout: this.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      })
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
      if (err.code === 'ENOENT') {
        throw new AppError('orca_cli_missing', `Orca CLI not found: ${command}`, {
          cli: command,
          hint: 'Set ORCA_CLI to the Orca executable'
        })
      }
      throw new AppError('orca_cli_failed', `Orca CLI failed: ${err.message}`, {
        command,
        args,
        stdout: err.stdout?.slice(-4000),
        stderr: err.stderr?.slice(-4000)
      })
    }
  }

  private envArgs(environment?: string | null): string[] {
    const env = environment ?? this.defaultEnvironment
    return env ? ['--environment', env] : []
  }

  private async runJson(
    args: string[],
    environment?: string | null
  ): Promise<Record<string, unknown>> {
    const full = [...args, '--json', ...this.envArgs(environment)]
    const { stdout } = await this.runner(this.cli, full)
    let parsed: OrcaEnvelope
    try {
      parsed = JSON.parse(stdout) as OrcaEnvelope
    } catch {
      throw new AppError('orca_cli_failed', 'Orca CLI returned non-JSON output', {
        command: this.cli,
        args: full,
        stdout: stdout.slice(-2000)
      })
    }
    if (parsed.ok === false) {
      throw new AppError('orca_cli_failed', parsed.error?.message || 'Orca CLI reported an error', {
        command: this.cli,
        args: full,
        error: parsed.error
      })
    }
    return parsed.result ?? (parsed as Record<string, unknown>)
  }

  async listRepos(environment?: string | null): Promise<OrcaRepo[]> {
    const result = await this.runJson(['repo', 'list'], environment)
    const repos = (result.repos as Array<Record<string, unknown>> | undefined) ?? []
    return repos.map((repo) => ({
      id: String(repo.id),
      path: String(repo.path),
      displayName: String(repo.displayName ?? repo.path),
      kind: String(repo.kind ?? 'git')
    }))
  }

  async createWorkspace(input: {
    project: Project
    task: Task
    prompt: string
  }): Promise<DispatchResult> {
    const { project, task, prompt } = input
    if (!project.orcaRepoId) {
      throw new AppError('project_unmapped', `project ${project.key} has no Orca repo mapping`, {
        projectId: project.id,
        hint: 'Run `orca-board project sync` or set orcaRepoId'
      })
    }
    const name = `${project.key}-${task.seq}-${slugify(task.title)}`
    const args = [
      'worktree',
      'create',
      '--repo',
      `id:${project.orcaRepoId}`,
      '--name',
      name,
      '--no-parent',
      '--agent',
      project.defaultAgent,
      '--prompt',
      prompt,
      '--base-branch',
      project.defaultBaseBranch
    ]
    const result = await this.runJson(args, project.orcaEnvironment)
    const worktree = (result.worktree as Record<string, unknown> | undefined) ?? {}
    const launch = (result.launch as Record<string, unknown> | undefined) ?? {}
    const outcome = (launch.outcome as Record<string, unknown> | undefined) ?? {}
    const workspaceId =
      (worktree.id as string | undefined) ??
      (result.worktreeId as string | undefined) ??
      (result.id as string | undefined)
    const worktreePath =
      (worktree.path as string | undefined) ?? (result.path as string | undefined) ?? ''
    const branch = normalizeBranch(
      (worktree.branch as string | undefined) ?? (result.branch as string | undefined) ?? name
    )
    const agentHandle =
      (outcome.handle as string | undefined) ??
      (result.agentTerminalHandle as string | undefined) ??
      (launch.handle as string | undefined) ??
      ''
    if (!workspaceId) {
      throw new AppError('orca_cli_failed', 'Orca CLI did not return a workspace id', { result })
    }
    return {
      workspaceId,
      worktreePath,
      branch,
      agentHandle,
      operationId:
        (result.operationId as string | undefined) ??
        (launch.operationId as string | undefined) ??
        (launch.replayId as string | undefined)
    }
  }

  async listAgents(environment?: string | null): Promise<OrcaAgent[]> {
    const result = await this.runJson(['agent', 'list'], environment)
    const agents = (result.agents as Array<Record<string, unknown>> | undefined) ?? []
    return agents.map((agent) => ({
      orcaSessionId: String(agent.orcaSessionId ?? agent.id ?? ''),
      kind: String(agent.kind ?? 'terminal'),
      agent: String(agent.agent ?? ''),
      state: String(agent.state ?? 'unknown'),
      worktreeId: agent.worktreeId == null ? null : String(agent.worktreeId),
      workspace: agent.workspace == null ? null : String(agent.workspace),
      hostId: agent.hostId == null ? null : String(agent.hostId),
      paneKey: agent.paneKey == null ? null : String(agent.paneKey),
      title: agent.title == null ? null : String(agent.title),
      updatedAt: agent.updatedAt == null ? undefined : Number(agent.updatedAt)
    }))
  }

  async listWorkspaces(environment?: string | null): Promise<OrcaWorkspace[]> {
    const result = await this.runJson(['worktree', 'list'], environment)
    const worktrees = (result.worktrees as Array<Record<string, unknown>> | undefined) ?? []
    return worktrees.map((worktree) => ({
      id: String(worktree.id ?? ''),
      repoId: String(worktree.repoId ?? ''),
      path: String(worktree.path ?? ''),
      branch: worktree.branch == null ? null : normalizeBranch(String(worktree.branch)),
      hostId: worktree.hostId == null ? null : String(worktree.hostId),
      displayName: worktree.displayName == null ? null : String(worktree.displayName)
    }))
  }

  async showWorkspace(
    selector: string,
    environment?: string | null
  ): Promise<OrcaWorkspace | null> {
    try {
      const result = await this.runJson(['worktree', 'show', '--worktree', selector], environment)
      const worktree = (result.worktree as Record<string, unknown> | undefined) ?? result
      if (!worktree || !worktree.id) return null
      return {
        id: String(worktree.id),
        repoId: String(worktree.repoId ?? ''),
        path: String(worktree.path ?? ''),
        branch: worktree.branch == null ? null : normalizeBranch(String(worktree.branch)),
        hostId: worktree.hostId == null ? null : String(worktree.hostId),
        displayName: worktree.displayName == null ? null : String(worktree.displayName)
      }
    } catch (error) {
      if (error instanceof AppError && error.code === 'orca_cli_failed') return null
      throw error
    }
  }

  async removeWorkspace(selector: string, environment?: string | null): Promise<void> {
    await this.runJson(['worktree', 'rm', '--worktree', selector, '--force'], environment)
  }

  async openTab(url: string, worktreeSelector?: string): Promise<void> {
    const args = ['tab', 'create', '--url', url, '--focus']
    if (worktreeSelector) args.push('--worktree', worktreeSelector)
    await this.runJson(args)
  }

  taskName(project: Project, task: Task): string {
    return `${project.key}-${task.seq}-${slugify(task.title)}`
  }

  taskKey(project: Project, task: Task): string {
    return formatTaskKey(project.key, task.seq)
  }
}
