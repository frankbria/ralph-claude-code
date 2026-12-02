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

const isRecord = (g: unknown): g is GoalRecord =>
  !!g &&
  typeof (g as GoalRecord).condition === 'string' &&
  typeof (g as GoalRecord).state === 'string' &&
  Number.isInteger((g as GoalRecord).rotations)

/**
 * Parses goal.json text. Anything unreadable (bad JSON, another schema
 * version) reads as no goals, and a malformed entry is dropped; never throws.
 */
export function parseGoals(text: string | undefined): GoalFile {
  if (!text) return empty()
  try {
    const parsed = JSON.parse(text) as Partial<GoalFile> | null
    const goals = parsed?.goals
    if (parsed?.version !== 1 || !goals || typeof goals !== 'object' || Array.isArray(goals)) return empty()
    return { version: 1, goals: Object.fromEntries(Object.entries(goals).filter(([, g]) => isRecord(g))) }
  } catch {
    return empty()
  }
}

/** The goals on record; a file that can't be read (even for permissions) reads as none. */
export async function readGoals(io: IO): Promise<GoalFile> {
  const file = await io.read(GOAL_FILE).catch(() => null)
  return parseGoals(file?.text)
}

export async function goalFor(io: IO, key: string): Promise<GoalRecord | undefined> {
  return (await readGoals(io)).goals[key]
}
