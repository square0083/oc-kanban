import type { Project, Task } from './types.ts'
import { formatTaskKey } from './ids.ts'

export const DEFAULT_PROMPT_TEMPLATE = `你在项目 {{project.name}}（{{repoPath}}）的独立 worktree 中处理任务 {{task.key}}。

任务：{{title}}
描述：
{{description}}

要求：
1. 先阅读 AGENTS.md / README / 相关代码约定。
2. 完成后 commit 并 push，创建 PR。
3. 调用 board_comment({ id: "{{task.key}}", body: "改动摘要 + PR 链接" })。
4. 调用 board_move_task({ id: "{{task.key}}", status: "review" })。
5. 若被阻塞：board_update_task({ id: "{{task.key}}", attention: true })，并 board_comment 说明阻塞原因。
`

export interface PromptContext {
  project: Project
  task: Task
  template?: string | null
}

export function renderPrompt({ project, task, template }: PromptContext): string {
  const source = template?.trim() ? template : DEFAULT_PROMPT_TEMPLATE
  const replacements: Record<string, string> = {
    'project.name': project.name,
    'project.key': project.key,
    repoPath: project.repoPath,
    'task.key': formatTaskKey(project.key, task.seq),
    'task.id': task.id,
    'task.seq': String(task.seq),
    title: task.title,
    description: task.description || '（无描述）'
  }
  return source.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, name: string) => {
    return replacements[name] ?? whole
  })
}
