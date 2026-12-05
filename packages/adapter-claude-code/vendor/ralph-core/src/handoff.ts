// The handoff note (vision §4.3) Ralph writes before a rotation, so the next
// context starts from what was done, not from an empty window.
import type { IO } from '../../context-packet/src/index.ts'
import type { GoalRecord } from './goals.ts'
import { display } from './status.ts'

export const HANDOFF_FILE = '.ralph/handoff.md'

/** `git status` at the boundary: its output, or why there is none (not a repository, git missing). */
export type GitStatus = { output: string } | { error: string }

/** Text as an indented code block: no fence a file name could close, control characters as `?`. */
const block = (text: string): string =>
  text
    .split('\n')
    .map(line => `    ${display(line)}`)
    .join('\n')

/** The handoff's repository section: `git status` as Ralph ran it, never as the model tells it. */
export function gitStatusSection(git: GitStatus): string {
  if ('error' in git) return `## Repository state\n\n\`git status\` failed: ${display(git.error)}\n`
  const output = git.output.trimEnd()
  return `## Repository state\n\n\`git status --porcelain=v1 --branch\`:\n\n${output ? block(output) : '    (no output)'}\n`
}

/** The handoff note for `goal` at time `at`. */
export function renderHandoff(goal: GoalRecord, key: string, at: string, git: GitStatus): string {
  return [`# Ralph handoff`, ``, `Session ${display(key)}, ${at}, after rotation ${goal.rotations}.`, ``, `## Goal`, ``, block(goal.condition), ``, gitStatusSection(git)].join('\n')
}

export async function writeHandoff(io: IO, text: string): Promise<void> {
  await io.write(HANDOFF_FILE, text)
}
