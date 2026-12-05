#!/usr/bin/env node
/**
 * Bundle the CLI and MCP server into dist/ for publishing.
 *
 * - dist/cli.js  (ESM, shebang, executable)   from src/cli/index.ts
 * - dist/mcp.js  (ESM, shebang, executable)   from src/mcp/index.ts
 * - dist/web/    copied from web/dist when the web build exists
 *
 * Both entries bundle their dependencies; Node builtins (including
 * node:sqlite) stay external automatically because platform is "node".
 */
import { build } from 'esbuild'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const cliEntry = path.join(root, 'src/cli/index.ts')
const mcpEntry = path.join(root, 'src/mcp/index.ts')
const webSrc = path.join(root, 'web/dist')
const webDest = path.join(dist, 'web')

/**
 * The source resolves the bundled web UI relative to the *unbundled* module
 * (src/server/app.ts -> ../../web/dist). Once inlined into dist/cli.js that
 * would point outside the package, so rewrite just this fallback to dist/web.
 * Runtime candidates web/dist and dist/web (relative to cwd) still work first.
 */
const webDistPathPlugin = {
  name: 'resolve-dist-web',
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]server[\\/]app\.ts$/ }, async (args) => {
      const source = await fs.readFile(args.path, 'utf8')
      const from = "path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../web/dist')"
      const to = "path.resolve(path.dirname(new URL(import.meta.url).pathname), 'web')"
      if (!source.includes(from)) {
        throw new Error(`bundle: could not find web dist fallback in ${args.path}`)
      }
      return {
        contents: source.replace(from, to),
        loader: 'ts',
        resolveDir: path.dirname(args.path)
      }
    })
  }
}

const common = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  plugins: [webDistPathPlugin]
}

async function bundleEntry(entry, outfile, banner) {
  await build({
    ...common,
    entryPoints: [entry],
    outfile,
    ...(banner ? { banner: { js: banner } } : {})
  })
  await fs.chmod(outfile, 0o755)
}

async function copyWebDist() {
  try {
    const stat = await fs.stat(webSrc)
    if (!stat.isDirectory()) throw new Error('not a directory')
  } catch {
    console.warn(
      `warning: ${path.relative(root, webSrc)} not found; skipping dist/web. ` +
        'Run `pnpm build:web` before packaging to include the UI.'
    )
    return false
  }
  await fs.rm(webDest, { recursive: true, force: true })
  await fs.cp(webSrc, webDest, { recursive: true })
  console.log(`copied ${path.relative(root, webSrc)} -> ${path.relative(root, webDest)}`)
  return true
}

async function fileSize(file) {
  const stat = await fs.stat(file)
  return `${(stat.size / 1024).toFixed(1)} KiB`
}

async function main() {
  await fs.rm(dist, { recursive: true, force: true })
  await fs.mkdir(dist, { recursive: true })

  console.log('bundling dist/cli.js')
  await bundleEntry(cliEntry, path.join(dist, 'cli.js'), '#!/usr/bin/env node')

  console.log('bundling dist/mcp.js')
  // src/mcp/index.ts already starts with a shebang; esbuild keeps it.
  await bundleEntry(mcpEntry, path.join(dist, 'mcp.js'))

  const hasWeb = await copyWebDist()

  console.log('\ndist:')
  console.log(`  cli.js  ${await fileSize(path.join(dist, 'cli.js'))}`)
  console.log(`  mcp.js  ${await fileSize(path.join(dist, 'mcp.js'))}`)
  console.log(`  web/    ${hasWeb ? 'included' : 'missing (see warning above)'}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
  process.exit(1)
})
