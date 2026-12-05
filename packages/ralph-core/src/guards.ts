// Loop guards (vision §4.1, the Classic circuit breaker's job in the mod):
// a rotation waits some turns after the last one, a goal gets a limited number,
// and rotations that change nothing in the repository pause the goal.
import type { RotationConfig } from './config.ts'
import type { GoalRecord } from './goals.ts'

/** Rotations in a row with the repository unchanged that pause the goal. */
export const NO_PROGRESS_ROTATIONS = 2

/**
 * Why a due rotation must wait, or undefined: `min-turns (k of n)` since this
 * process's last rotation (undefined turns: it made none), `max-rotations (n)`.
 */
export function guardSkip(config: RotationConfig, goal: GoalRecord, turnsSinceRotation: number | undefined): string | undefined {
  if (config.maxRotations && goal.rotations >= config.maxRotations) return `max-rotations (${config.maxRotations})`
  if (turnsSinceRotation !== undefined && turnsSinceRotation < config.minTurns) return `min-turns (${turnsSinceRotation} of ${config.minTurns})`
  return undefined
}

/** FNV-1a, 32 bits, as hex: enough to tell two consecutive repository states apart. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** A `git status --porcelain` line about Ralph's own control files (`.ralph/…`, under any folder: git reports paths from the repository root, the session may start below it), which every rotation writes. */
const ralphOwn = (line: string): boolean => /^.. "?(?:[^"]*\/)?\.ralph(\/|"?$)/.test(line)

/**
 * The repository's progress at a rotation: HEAD (a new commit) and a hash of
 * `git status` and `diff` (the adapter's staged blobs and file contents: an
 * edit, a new file). It stands in for "check results", which Ralph cannot
 * read. Ralph's own `.ralph/` lines are left out of the status (the adapter
 * leaves them out of `diff` too, every `.ralph` folder in the repository, by a top-level glob exclude), or each rotation would look like progress.
 */
export function progressFingerprint(git: { head: string; status: string; diff: string }): string {
  const status = git.status
    .split('\n')
    .filter(line => !ralphOwn(line))
    .join('\n')
  return `${git.head.trim()}:${fnv1a(`${status}\u0000${git.diff}`)}`
}

/** Whether rotating now would be the NO_PROGRESS_ROTATIONS-th rotation in a row with nothing changed. */
export function stalled(goal: GoalRecord, fingerprint: string | undefined): boolean {
  return fingerprint !== undefined && goal.progress === fingerprint && (goal.stale ?? 0) + 1 >= NO_PROGRESS_ROTATIONS
}
