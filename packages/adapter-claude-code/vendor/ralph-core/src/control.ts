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

/**
 * Pauses an active goal; `reason` says why Ralph paused it itself (`no
 * progress`), shown with the state. Resolves to the goal afterwards
 * (unchanged unless it was active).
 */
export async function pauseGoal(io: IO, key: string, reason?: string): Promise<GoalRecord | undefined> {
  return changeGoal(io, key, goal =>
    goal.state === 'active'
      ? { goal: { ...goal, state: 'paused', ...(reason ? { pausedFor: reason } : {}), updatedAt: io.now() }, event: 'paused', ...(reason ? { extra: { reason } } : {}) }
      : undefined,
  )
}

/**
 * Resumes a paused goal. `rearm` is true while the native goal still needs
 * arming (`needsRearm`: a /clear ended it and no re-arm has succeeded since),
 * also for an active goal, so a refused re-arm can be retried.
 */
export async function resumeGoal(io: IO, key: string): Promise<{ goal: GoalRecord | undefined; rearm: boolean }> {
  // A fresh start: the no-progress count begins again.
  const goal = await changeGoal(io, key, ({ pausedFor: _, ...goal }) =>
    goal.state === 'paused' ? { goal: { ...goal, state: 'active', stale: 0, updatedAt: io.now() }, event: 'resumed' } : undefined,
  )
  return { goal, rearm: goal?.state === 'active' && goal.needsRearm === true }
}

/**
 * Takes the right to re-arm: clears `needsRearm` on an active goal with this
 * condition, by compare-and-swap, so of two re-arms racing only one runs.
 * True when this call took it; `releaseRearm` gives it back after a refusal.
 */
export async function claimRearm(io: IO, key: string, condition: string): Promise<boolean> {
  let claimed = false
  await updateGoals(io, file => {
    const current = file.goals[key]
    claimed = current?.needsRearm === true && current.state === 'active' && current.condition === condition
    if (claimed && current) {
      const { needsRearm: _, ...armed } = current
      file.goals[key] = armed
    }
    return claimed
  })
  return claimed
}

/**
 * Marks the goal as still needing a re-arm (the engine refused one), while it
 * is still the goal with that condition: a newer /goal is never flagged.
 */
export async function releaseRearm(io: IO, key: string, condition: string): Promise<void> {
  await updateGoals(io, file => {
    const goal = file.goals[key]
    if (!goal || goal.condition !== condition || (goal.state !== 'active' && goal.state !== 'paused') || goal.needsRearm) return false
    file.goals[key] = { ...goal, needsRearm: true }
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
