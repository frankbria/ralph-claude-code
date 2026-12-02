// What a Claude Code session transcript says about its native goal. GetGoal
// is not registered (M0 U8), but the native /goal leaves `goal_status`
// attachments in the transcript: set → { sentinel, met: false }; a verdict
// → { met, reason }; /goal clear → { sentinel, met: true }.
// shortcut: a private, undocumented format; re-check on every Claude Code
// upgrade (spike/m0 drive scripts). Unknown shapes read as 'none'.

export type NativeGoalState = 'none' | 'active' | 'met' | 'cleared'

export interface NativeGoal {
  state: NativeGoalState
  /** The condition the last record names, when it names one. */
  condition?: string
}

interface GoalStatusRecord {
  type?: string
  met?: boolean
  sentinel?: boolean
  condition?: string
}

/**
 * The native goal's state from the last `goal_status` record in transcript
 * text (JSON lines; a line cut by a ranged read is skipped). 'none' when
 * there is no record, which means "unknown", not "no goal".
 */
export function nativeGoalFromTranscript(text: string): NativeGoal {
  let last: GoalStatusRecord | undefined
  for (const line of text.split('\n')) {
    if (!line.includes('"goal_status"')) continue
    try {
      const attachment = (JSON.parse(line) as { attachment?: GoalStatusRecord }).attachment
      if (attachment?.type === 'goal_status') last = attachment
    } catch {
      // the first line of a ranged read can be cut
    }
  }
  if (!last) return { state: 'none' }
  const state: NativeGoalState = !last.met ? 'active' : last.sentinel ? 'cleared' : 'met'
  return typeof last.condition === 'string' ? { state, condition: last.condition } : { state }
}
