// The Context Monitor's boundary rule (vision §4.1): a rotation happens only
// where a turn ended cleanly, never after an interrupted or failed turn and
// never while a subagent still works.

/** What the monitor needs from a turn's end (Claude Code's `turn.complete`). */
export interface TurnEnd {
  isAborted: boolean
  /** Why the turn ended; only `answer` is a clean end. */
  reason: string
}

/** Where a subagent's loop stands (Claude Code's AgentStatus). */
export type AgentState = 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed'

/** Agent states that still do work: about to run, running, or waiting on background work of their own. */
const WORKING: readonly string[] = ['pending', 'running', 'waiting'] satisfies AgentState[]

/**
 * Why this main-thread turn end is not a clean boundary, or undefined when it
 * is: `aborted` (interrupted), `turn-<reason>` (refusal, error), or
 * `subagents-running` with how many still work.
 */
export function boundarySkip(turn: TurnEnd, agents: readonly { status: string }[]): string | undefined {
  if (turn.isAborted) return 'aborted'
  if (turn.reason !== 'answer') return `turn-${turn.reason}`
  const working = agents.filter(a => WORKING.includes(a.status)).length
  return working ? `subagents-running (${working})` : undefined
}
