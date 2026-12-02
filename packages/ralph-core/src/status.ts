import type { GoalRecord } from './goals.ts'

/**
 * Text from `.ralph/` made safe to print: `.ralph/` can be committed, so a
 * goal may carry terminal escapes. Control characters become `?`.
 */
export const display = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')

/** The `/ralph status` report for one session's goal. */
export function statusReport(goal: GoalRecord | undefined): string {
  if (!goal) return 'no goal recorded for this session'
  return [`goal ${display(goal.state)}`, `condition: ${display(goal.condition)}`, `rotations: ${goal.rotations}`].join('\n')
}
