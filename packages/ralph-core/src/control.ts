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
  // The record is the state; a lost trail line must not stop what follows (a re-arm).
  if (event) await appendEvent(io, event).catch(() => undefined)
  return goal
}

/** Pauses an active goal. Resolves to the goal afterwards (unchanged unless it was active). */
export async function pauseGoal(io: IO, key: string): Promise<GoalRecord | undefined> {
  return changeGoal(io, key, goal => (goal.state === 'active' ? { goal: { ...goal, state: 'paused', updatedAt: io.now() }, event: 'paused' } : undefined))
}

/**
 * Resumes a paused goal. `rearm` is true while a /clear has ended the native
 * goal and no re-arm has succeeded since (`rearmOnResume`), so the caller
 * must re-arm it and then call `markRearmed`; an active goal still flagged is
 * returned with `rearm` too, so a refused re-arm can be retried.
 */
export async function resumeGoal(io: IO, key: string): Promise<{ goal: GoalRecord | undefined; rearm: boolean }> {
  const goal = await changeGoal(io, key, goal =>
    goal.state === 'paused' ? { goal: { ...goal, state: 'active', updatedAt: io.now() }, event: 'resumed' } : undefined,
  )
  const rearm = goal?.state === 'active' && goal.rearmOnResume === true
  return { goal, rearm }
}

/** Clears `rearmOnResume` once the native goal is armed again. */
export async function markRearmed(io: IO, key: string): Promise<void> {
  await updateGoals(io, file => {
    const goal = file.goals[key]
    if (!goal?.rearmOnResume) return false
    const { rearmOnResume: _, ...armed } = goal
    file.goals[key] = armed
    return true
  })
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
