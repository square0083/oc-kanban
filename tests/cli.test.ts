import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(ROOT, 'src/cli/index.ts')

interface CliResult {
  stdout: string
  stderr: string
  code: number
}

interface DoctorCheck {
  name: string
  ok: boolean
  detail: string
  required: boolean
}

/**
 * Run the CLI in a throwaway board home. The board is never started, so
 * `doctor` always takes the offline path.
 */
async function runCli(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  const home = mkdtempSync(path.join(tmpdir(), 'orca-board-cli-'))
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        ORCA_BOARD_HOME: home,
        // Port 0 can never be connected to, so the board is always "not running".
        ORCA_BOARD_PORT: '0',
        ORCA_BOARD_WEB: '',
        ...env
      }
    })
    return { stdout: result.stdout, stderr: result.stderr, code: 0 }
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number }
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: failure.code ?? 1 }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test('-v prints the version instead of the help text', async () => {
  const result = await runCli(['-v'])
  assert.equal(result.code, 0)
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/)
  assert.doesNotMatch(result.stdout, /Usage: orca-board/)
})

test('--version prints the version too', async () => {
  const result = await runCli(['--version'])
  assert.equal(result.code, 0)
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/)
  assert.doesNotMatch(result.stdout, /Usage: orca-board/)
})

test('--version is not confused by a following argument', async () => {
  const result = await runCli(['--version', 'doctor'])
  assert.equal(result.code, 0)
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/)
})

test('the version command still prints the version', async () => {
  const result = await runCli(['version'])
  assert.equal(result.code, 0)
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/)
})

test('--help prints the usage with the board name', async () => {
  const result = await runCli(['--help'])
  assert.equal(result.code, 0)
  const [firstLine] = result.stdout.split('\n')
  assert.match(firstLine ?? '', /orca-board/)
})

test('-h prints the usage with the board name', async () => {
  const result = await runCli(['-h'])
  assert.equal(result.code, 0)
  const [firstLine] = result.stdout.split('\n')
  assert.match(firstLine ?? '', /orca-board/)
})

test('the offline doctor report finds the built web UI', async () => {
  const result = await runCli(['doctor', '--json'])
  // The board is not running, so the report falls back to the local checks and
  // exits with 2.
  assert.equal(result.code, 2)
  const report = JSON.parse(result.stdout) as { ok?: boolean; checks?: DoctorCheck[] }
  const checks = report.checks ?? []
  const web = checks.find((check) => check.name === 'web')
  assert.ok(web, `missing web check in ${JSON.stringify(checks.map((c) => c.name))}`)

  if (existsSync(path.join(ROOT, 'web/dist/index.html'))) {
    assert.equal(web.ok, true)
    assert.notEqual(web.detail, 'web/dist not built')
    assert.match(web.detail, /web[\\/]dist$/)
  } else {
    assert.equal(web.ok, false)
    assert.equal(web.detail, 'web/dist not built')
  }
})
