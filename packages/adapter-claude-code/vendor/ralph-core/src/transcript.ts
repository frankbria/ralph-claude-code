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
      // A record without a boolean `met` says nothing; it must not hide a verdict.
      if (attachment?.type === 'goal_status' && typeof attachment.met === 'boolean') last = attachment
    } catch {
      // the first line of a ranged read can be cut
    }
  }
  if (!last) return { state: 'none' }
  const state: NativeGoalState = !last.met ? 'active' : last.sentinel ? 'cleared' : 'met'
  return typeof last.condition === 'string' ? { state, condition: last.condition } : { state }
}

/**
 * How much is read per step and how far back to look at most. Offsets are
 * bytes (`size` comes from stat); a step edge that cuts a character only
 * garbles a line that is skipped anyway.
 */
export const TRANSCRIPT_CHUNK = 2 ** 20
// Each step also re-reads the whole step after it, so a record up to 1 MiB
// long that a boundary cut is read whole (reads stay under $.fs's 4 MiB). A
// longer record, or a verdict more than 64 MiB back, reads as 'none'
// (unknown), which callers treat as "still running".
const OVERLAP = TRANSCRIPT_CHUNK
export const TRANSCRIPT_SCAN_MAX = 64 * 2 ** 20

/**
 * The native goal from the end of a transcript of `size` bytes, read back in
 * overlapping 1 MiB steps (`read(offset, length)`) until a step holds a
 * `goal_status` record, so a verdict far behind later work still counts.
 * Looks back about `maxBytes` (64 MiB), in whole 1 MiB steps (a smaller
 * `maxBytes` still reads one); 'none' past that, or when nothing is found.
 */
export async function scanNativeGoal(
  size: number,
  read: (offset: number, length: number) => Promise<string>,
  maxBytes = TRANSCRIPT_SCAN_MAX,
): Promise<NativeGoal> {
  for (let end = size; end > 0 && size - end < maxBytes; ) {
    const start = Math.max(0, end - TRANSCRIPT_CHUNK)
    // The overlap re-reads the line a step boundary cut, whole.
    const native = nativeGoalFromTranscript(await read(start, Math.min(end + OVERLAP, size) - start))
    if (native.state !== 'none') return native
    end = start
  }
  return { state: 'none' }
}

/** Conditions compared as text, whatever whitespace each side kept. */
const sameCondition = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

/**
 * How the native goal ended, when the transcript shows this goal (the same
 * condition, or a record naming none) met or cleared; otherwise undefined.
 */
export function nativeEnding(native: NativeGoal, condition: string): 'met' | 'cleared' | undefined {
  if (native.state !== 'met' && native.state !== 'cleared') return undefined
  return native.condition === undefined || sameCondition(native.condition, condition) ? native.state : undefined
}
