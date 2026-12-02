// /ralph pause and resume, and settling the record from the transcript.
// Pausing stops Ralph from re-arming or rotating; the native goal is never
// touched (vision §5 M1).
import type { IO } from '../../context-packet/src/index.ts'
import { updateGoals, type GoalRecord } from './goals.ts'
import { appendEvent, type RalphEvent } from './store.ts'
import { nativeEnding, type NativeGoal } from './transcript.ts'

/**
 * Changes one session's goal and logs the change. `change` gets the current
 * goal and returns the new one with the event to log, or undefined to leave
 * it. Resolves to the goal afterwards.
 */
async function changeGoal(
  io: IO,
  key: string,
  change: (goal: GoalRecord) => { goal: GoalRecord; event: string; extra?: Record<string, unknown> } | undefined,
): Promise<GoalRecord | undefined> {
  let goal: GoalRecord | undefined
  let event: Omit<RalphEvent, 't'> | undefined
  await updateGoals(io, file => {
    goal = file.goals[key]
    event = undefined
    const next = goal && change(goal)
    if (!next) return false
    goal = next.goal
    file.goals[key] = goal
    event = { event: next.event, key, condition: goal.condition, ...next.extra }
    return true
  })
  if (event) await appendEvent(io, event)
  return goal
}

/** Pauses an active goal. Resolves to the goal afterwards (unchanged unless it was active). */
export async function pauseGoal(io: IO, key: string): Promise<GoalRecord | undefined> {
  return changeGoal(io, key, goal => (goal.state === 'active' ? { goal: { ...goal, state: 'paused', updatedAt: io.now() }, event: 'paused' } : undefined))
}

/**
 * Resumes a paused goal. `rearm` is true when a /clear ended the native goal
 * while it was paused, so the caller must re-arm it.
 */
export async function resumeGoal(io: IO, key: string): Promise<{ goal: GoalRecord | undefined; rearm: boolean }> {
  let rearm = false
  const goal = await changeGoal(io, key, ({ rearmOnResume, ...goal }) => {
    if (goal.state !== 'paused') return undefined
    rearm = rearmOnResume === true
    return { goal: { ...goal, state: 'active', updatedAt: io.now() }, event: 'resumed' }
  })
  return { goal, rearm }
}

/**
 * Brings an active or paused goal in line with the native goal: when the
 * transcript shows it met or cleared, it is marked so (and so never re-armed).
 */
export async function settleGoal(io: IO, key: string, native: NativeGoal): Promise<GoalRecord | undefined> {
  return changeGoal(io, key, goal => {
    const ending = goal.state === 'active' || goal.state === 'paused' ? nativeEnding(native, goal.condition) : undefined
    return ending && { goal: { ...goal, state: ending, updatedAt: io.now() }, event: ending, extra: { via: 'transcript' } }
  })
}
