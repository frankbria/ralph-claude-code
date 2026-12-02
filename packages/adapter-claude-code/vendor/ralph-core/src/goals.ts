import type { GoalState, IO } from '../../context-packet/src/index.ts'

export const GOAL_FILE = '.ralph/goal.json'

/** One goal, as `.ralph/goal.json` keeps it under its session key. */
export interface GoalRecord extends GoalState {
  /** The agent's own session id (the key carries the agent's name too). */
  sessionId: string
  createdAt: string
  updatedAt: string
  /** Context rotations Ralph has made under this goal. */
  rotations: number
}

export interface GoalFile {
  version: 1
  /** Keyed by `<agent>:<sessionId>`, e.g. `claude-code:3f2a…`. */
  goals: Record<string, GoalRecord>
}

/** The key a session's goal is filed under. */
export const sessionKey = (agent: string, sessionId: string): string => `${agent}:${sessionId}`

const empty = (): GoalFile => ({ version: 1, goals: {} })

/** Parses goal.json text; anything unreadable reads as no goals, never throws. */
export function parseGoals(text: string | undefined): GoalFile {
  if (!text) return empty()
  try {
    const parsed = JSON.parse(text) as Partial<GoalFile> | null
    const goals = parsed?.goals
    return goals && typeof goals === 'object' && !Array.isArray(goals) ? { version: 1, goals } : empty()
  } catch {
    return empty()
  }
}

export async function readGoals(io: IO): Promise<GoalFile> {
  return parseGoals((await io.read(GOAL_FILE))?.text)
}

export async function goalFor(io: IO, key: string): Promise<GoalRecord | undefined> {
  return (await readGoals(io)).goals[key]
}
