#!/usr/bin/env node
/**
 * Smoke-check the publishable bundle in dist/.
 *
 * - dist/cli.js and dist/mcp.js exist, start with a shebang and are executable
 * - `node dist/cli.js --help` exits 0 and prints the CLI help
 * - `node dist/mcp.js` starts its stdio server and stays up (killed by timeout)
 */
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const cli = path.join(dist, 'cli.js')
const mcp = path.join(dist, 'mcp.js')

const errors = []

function rel(file) {
  return path.relative(root, file)
}

function checkBundle(file) {
  let stat
  try {
    stat = statSync(file)
  } catch {
    errors.push(`${rel(file)} is missing; run \`pnpm build\``)
    return false
  }
  if (!stat.isFile()) {
    errors.push(`${rel(file)} is not a file`)
    return false
  }
  if ((stat.mode & 0o111) === 0) {
    errors.push(`${rel(file)} is not executable`)
  }
  const firstLine = readFileSync(file, 'utf8').split('\n', 1)[0] ?? ''
  if (!firstLine.startsWith('#!')) {
    errors.push(`${rel(file)} is missing its shebang`)
  } else if (!firstLine.includes('node')) {
    errors.push(`${rel(file)} shebang does not point at node: ${firstLine}`)
  }
  return true
}

function checkHelp() {
  const result = spawnSync(process.execPath, [cli, '--help'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000
  })
  if (result.error) {
    errors.push(`node ${rel(cli)} --help failed to run: ${result.error.message}`)
    return
  }
  if (result.status !== 0) {
    errors.push(`node ${rel(cli)} --help exited ${result.status}\n${result.stderr}`)
    return
  }
  if (!result.stdout.includes('orca-board') || !result.stdout.includes('Usage:')) {
    errors.push(`node ${rel(cli)} --help did not print the expected help text`)
  }
}

function checkMcpStarts() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [mcp], {
      cwd: root,
      env: {
        ...process.env,
        // The MCP server needs a token before it opens the stdio transport.
        ORCA_BOARD_TOKEN: 'package-check-token',
        ORCA_BOARD_URL: 'http://127.0.0.1:4317'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let settled = false
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => {
      if (settled) return
      errors.push(`node ${rel(mcp)} failed to run: ${error.message}`)
      settled = true
      resolve()
    })
    child.on('exit', (code, signal) => {
      if (settled) return
      errors.push(
        `node ${rel(mcp)} exited before its stdio transport stayed up ` +
          `(status ${code}, signal ${signal})\n${stderr}`
      )
      settled = true
      resolve()
    })
    // Keep stdin open: the stdio transport treats EOF as a request to shut down.
    setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      resolve()
    }, 1000).unref()
  })
}

async function main() {
  const cliOk = checkBundle(cli)
  const mcpOk = checkBundle(mcp)
  if (cliOk && mcpOk) {
    checkHelp()
    await checkMcpStarts()
  }

  if (errors.length > 0) {
    console.error('package check failed:')
    for (const error of errors) console.error(`  - ${error}`)
    process.exit(1)
  }

  console.log('package check passed:')
  console.log('  dist/cli.js  shebang, executable, --help ok')
  console.log('  dist/mcp.js  shebang, executable, stdio startup ok')
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
  process.exit(1)
})
