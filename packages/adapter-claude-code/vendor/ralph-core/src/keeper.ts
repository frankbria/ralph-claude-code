// The Goal Keeper (vision §4.1): turns `/goal` commands into the session's
// goal record. GetGoal/SetGoal are not registered (M0 U8), so this record is
// Ralph's own account of the native goal.
import type { IO } from '../../context-packet/src/index.ts'
import { goalFor, updateGoals, type GoalRecord } from './goals.ts'
import { appendEvent, type RalphEvent } from './store.ts'

/**
 * What the native /goal takes as `clear`: the whole argument, any case
 * (checked on Claude Code 2.1.333 and 2.1.336; the docs list the aliases).
 * Re-check on every Claude Code bump (adapter README, "Upgrading").
 */
export const CLEAR_WORDS: readonly string[] = ['clear', 'stop', 'off', 'reset', 'none', 'cancel']

/**
 * Records what `/goal <args>` did to the session's goal and logs the change:
 * a condition starts a goal (the same condition again keeps the running one),
 * `clear` (or an alias, CLEAR_WORDS) marks it cleared, a bare `/goal` only shows it. Resolves to the
 * session's goal afterwards.
 */
export async function onGoalCommand(io: IO, key: string, sessionId: string, args: string): Promise<GoalRecord | undefined> {
  const arg = args.trim()
  if (!arg) return goalFor(io, key)
  let goal: GoalRecord | undefined
  let event: Omit<RalphEvent, 't'> | undefined
  await updateGoals(io, file => {
    const prev = file.goals[key]
    goal = prev
    event = undefined
    if (CLEAR_WORDS.includes(arg.toLowerCase())) {
      if (!prev || prev.state === 'cleared' || prev.state === 'met') return false
      goal = { ...prev, state: 'cleared', updatedAt: io.now() }
      event = { event: 'cleared', key, condition: prev.condition }
    } else {
      if (prev?.condition === arg && (prev.state === 'active' || prev.state === 'paused')) {
        if (!prev.needsRearm) return false
        // The user armed the native goal again by hand: nothing is left to re-arm.
        const { needsRearm: _, ...armed } = prev
        goal = armed
        event = { event: 'rearmed', key, condition: arg, via: 'user' }
        file.goals[key] = goal
        return true
      }
      const now = io.now()
      goal = { sessionId, condition: arg, state: 'active', createdAt: now, updatedAt: now, rotations: 0 }
      event = { event: 'captured', key, condition: arg, ...(prev && prev.condition !== arg ? { replaced: prev.condition } : {}) }
    }
    file.goals[key] = goal
    return true
  })
  // goal.json is the record and this log its trail: two files can't change
  // in one step, so a failed append is reported as just that.
  if (event) await appendEvent(io, event).catch(err => {
    throw new Error(`the goal was recorded, but its ${event?.event} event was not logged: ${String(err)}`)
  })
  return goal
}
