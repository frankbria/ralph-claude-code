// Restoring the goal after a /clear (vision §5 M1; ADR 0003 H3 steps 3–4).
// A /clear ends the native goal and starts a new session id; Ralph's record
// moves to the new id and the caller re-arms the native goal from it.
// A /compact keeps the native goal (M0 U9), so it needs none of this.
import type { IO } from '../../context-packet/src/index.ts'
import { updateGoals, type GoalRecord } from './goals.ts'
import { appendEvent, type RalphEvent } from './store.ts'
import type { NativeGoal } from './transcript.ts'

/** Conditions compared as text, whatever whitespace each side kept. */
const sameCondition = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

/**
 * Settles the old session's goal after a /clear. `native` is what the old
 * session's transcript said last about its goal: when it shows the goal met
 * or cleared (by the user, or before Ralph heard of it) the record is marked
 * so and stays put. An active goal moves to the new session's key, keeping
 * its history, and is returned: the caller re-arms it. A goal Ralph already
 * has as met or cleared is never returned.
 */
export async function carryGoalAcrossClear(
  io: IO,
  fromKey: string,
  to: { key: string; sessionId: string },
  native: NativeGoal,
): Promise<GoalRecord | undefined> {
  let carried: GoalRecord | undefined
  let event: Omit<RalphEvent, 't'> | undefined
  await updateGoals(io, file => {
    carried = undefined
    event = undefined
    const prev = file.goals[fromKey]
    if (prev?.state !== 'active') return false
    const ending = native.state === 'met' || native.state === 'cleared' ? native.state : undefined
    if (ending && (native.condition === undefined || sameCondition(native.condition, prev.condition))) {
      file.goals[fromKey] = { ...prev, state: ending, updatedAt: io.now() }
      event = { event: ending, key: fromKey, condition: prev.condition, via: 'transcript' }
      return true
    }
    // A /goal typed in the new session before this carry landed wins; the old
    // goal is superseded, so it is never re-armed or left running under a dead id.
    if (file.goals[to.key]) {
      file.goals[fromKey] = { ...prev, state: 'cleared', updatedAt: io.now() }
      event = { event: 'cleared', key: fromKey, condition: prev.condition, via: 'superseded' }
      return true
    }
    carried = { ...prev, sessionId: to.sessionId, updatedAt: io.now() }
    delete file.goals[fromKey]
    file.goals[to.key] = carried
    // `native` says whether the transcript backed the re-arm ('none': unread or no record).
    event = { event: 'carried', key: to.key, from: fromKey, condition: prev.condition, native: native.state }
    return true
  })
  // The trail only: a goal already moved must still be returned for re-arming.
  if (event) await appendEvent(io, event).catch(() => undefined)
  return carried
}
