import type { GoalRecord } from './goals.ts'

/**
 * Text from `.ralph/` made safe to print: `.ralph/` can be committed, so a
 * goal may carry terminal escapes or characters that reorder or break a line.
 * Control characters, line/paragraph separators and bidi controls become `?`.
 */
export const display = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?')

/** Context use as `$.session.usage().context` gives it; `tokens` is absent right after a compaction. */
export interface ContextUsage {
  tokens?: number
  window?: number
}

/** A token count as people read it: 999, 212K, 1M, 1.3M. */
export function formatTokens(n: number): string {
  if (n >= 999_500) return `${Number((n / 1_000_000).toFixed(1))}M`
  if (n >= 1000) return `${Math.round(n / 1000)}K`
  return String(n)
}

const context = (usage: ContextUsage | undefined): string | undefined =>
  usage?.window === undefined ? undefined : `${usage.tokens === undefined ? '?' : formatTokens(usage.tokens)}/${formatTokens(usage.window)}`

/** The state as shown: `paused (no progress)` when Ralph paused the goal itself. */
const stateText = (goal: GoalRecord): string => display(goal.state === 'paused' && goal.pausedFor ? `paused (${goal.pausedFor})` : goal.state)

/** The `/ralph status` report for one session's goal; `rotation` describes the rotation settings (rotationSummary). */
export function statusReport(goal: GoalRecord | undefined, usage?: ContextUsage, rotation?: string): string {
  // The rotation settings are shown with no goal too: an invalid one should be seen before a goal starts.
  if (!goal) return ['no goal recorded for this session', ...(rotation ? [`rotation: ${display(rotation)}`] : [])].join('\n')
  const ctx = context(usage)
  return [
    `goal ${stateText(goal)}`,
    `condition: ${display(goal.condition)}`,
    ...(ctx ? [`context: ${ctx} tokens`] : []),
    `rotations: ${goal.rotations}`,
    ...(rotation ? [`rotation: ${display(rotation)}`] : []),
  ].join('\n')
}

/** The status line under the prompt, or undefined (no line) without a goal. */
export function statusLine(goal: GoalRecord | undefined, usage: ContextUsage | undefined): string | undefined {
  if (!goal) return undefined
  const ctx = context(usage)
  // The engine shows it as `ralph: …`, prefixed with the plugin name.
  return [`goal ${stateText(goal)}`, ...(ctx ? [`ctx ${ctx}`] : []), `rotation ${goal.rotations}`].join(' · ')
}
