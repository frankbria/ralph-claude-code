import type { GoalRecord } from './goals.ts'

/** The `/ralph status` report for one session's goal. */
export function statusReport(goal: GoalRecord | undefined): string {
  if (!goal) return 'no goal recorded for this session'
  return [`goal ${goal.state}`, `condition: ${goal.condition}`, `rotations: ${goal.rotations}`].join('\n')
}
