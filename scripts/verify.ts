#!/usr/bin/env node
import { runVerification } from './verify-lib.ts'

const args = process.argv.slice(2)
let milestone: string | undefined
let scenario: string | undefined
let fake = true

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]!
  if (arg === '--scenario' || arg === '-s') {
    scenario = args[++i]
  } else if (arg.startsWith('--scenario=')) {
    scenario = arg.slice('--scenario='.length)
  } else if (arg === '--milestone' || arg === '-m') {
    milestone = args[++i]
  } else if (arg === '--real') {
    fake = false
  } else if (!arg.startsWith('-')) {
    if (/^S\d+$/i.test(arg)) scenario = arg
    else milestone = arg
  }
}

const code = await runVerification({ milestone, scenario, fake })
process.exit(code)
