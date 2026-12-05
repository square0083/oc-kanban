import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

export const stateFile = process.env.ORCA_E2E_STATE_FILE ?? path.join(here, '.state.json')

export interface SeedProject {
  id: string
  key: string
  name: string
}

export interface SeedTask {
  id: string
  key?: string
  title: string
}

export interface E2EState {
  url: string
  token: string
  project: SeedProject
  task: SeedTask
  home: string
  pid: number
}

export function loadState(): E2EState {
  return JSON.parse(readFileSync(stateFile, 'utf8')) as E2EState
}

export function boardUrl(state: E2EState): string {
  return `${state.url}/?token=${encodeURIComponent(state.token)}`
}

export function taskCardTestId(task: SeedTask): string {
  return `task-card-${task.key ?? task.id}`
}
