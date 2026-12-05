import { existsSync } from 'node:fs'
import path from 'node:path'

/**
 * Location of the built web UI.
 *
 * The board serves the SPA from a plain directory, so both the server and the
 * CLI have to agree on where that directory is. The resolution order is:
 *
 *   1. the `webDist` value from the board config (`ORCA_BOARD_WEB`)
 *   2. `ORCA_BOARD_WEB` from the environment
 *   3. `web/dist` relative to the working directory
 *   4. `dist/web` relative to the working directory (packaged CLI)
 *   5. `web/dist` relative to this module (source checkout)
 *   6. `web` next to this module (packaged CLI, `dist/web`)
 *
 * The first candidate that contains an `index.html` wins. When nothing is
 * built, the first configured candidate is returned so callers can report a
 * meaningful path.
 *
 * The function is side-effect free: it only reads the file system.
 */
export interface WebDistOptions {
  /** Environment used for the `ORCA_BOARD_WEB` fallback. */
  env?: Record<string, string | undefined>
  /** Working directory used for the relative candidates. */
  cwd?: string
  /** Extra candidates appended to the search list. */
  extra?: string[]
}

/** Every candidate directory, in priority order. Empty entries are ignored. */
export function webDistCandidates(options: WebDistOptions = {}): string[] {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const moduleDir = path.dirname(new URL(import.meta.url).pathname)
  return [
    ...(options.extra ?? []),
    env.ORCA_BOARD_WEB ?? '',
    path.resolve(cwd, 'web/dist'),
    path.resolve(cwd, 'dist/web'),
    path.resolve(moduleDir, '../../web/dist'),
    path.resolve(moduleDir, 'web')
  ]
}

/**
 * Resolve the directory that holds the built web UI.
 *
 * @param preferred explicit path from the board config, checked first
 */
export function resolveWebDist(preferred?: string, options: WebDistOptions = {}): string {
  const candidates = [preferred ?? '', ...webDistCandidates(options)]
  for (const candidate of candidates) {
    if (candidate && webDistBuilt(candidate)) return candidate
  }
  return candidates.find(Boolean) ?? path.resolve('web/dist')
}

/** True when `dir` contains the SPA entry point. */
export function webDistBuilt(dir: string): boolean {
  return Boolean(dir) && existsSync(path.join(dir, 'index.html'))
}
