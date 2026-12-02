#!/usr/bin/env node
// ralph CLI: reads Ralph's state outside a Claude Code session.
//   node packages/cli/src/main.ts status [repo]
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import type { IO } from '../../context-packet/src/index.ts'
import { display, readGoals } from '../../ralph-core/src/index.ts'
import { nodeIO } from './node-io.ts'

const USAGE = 'usage: ralph status [repo]'

/** Runs one command; resolves to what it prints and its exit code. */
export async function run(args: string[], io: (root: string) => IO = nodeIO): Promise<{ out: string; code: number }> {
  const [command = 'status', root = '.'] = args
  if (command !== 'status') return { out: `ralph: unknown command "${command}"\n${USAGE}`, code: 2 }
  const { goals } = await readGoals(io(root))
  const rows = Object.entries(goals).map(([key, g]) => display(`${key}  ${g.state}  rotations ${g.rotations}  ${g.condition}`))
  return { out: rows.length ? rows.join('\n') : 'ralph: no goals recorded', code: 0 }
}

// realpath: run through a symlink, argv[1] keeps the link while import.meta.url resolves it.
const invoked = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : ''
if (import.meta.url === invoked) {
  const { out, code } = await run(process.argv.slice(2))
  console.log(out)
  process.exitCode = code
}
