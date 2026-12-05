import type { GoalState, GoalStatus, IO } from '../../context-packet/src/index.ts'
import { updateFile } from './store.ts'

export const GOAL_FILE = '.ralph/goal.json'

/** One goal, as `.ralph/goal.json` keeps it under its session key. */
export interface GoalRecord extends GoalState {
  /** The agent's own session id (the key carries the agent's name too). */
  sessionId: string
  createdAt: string
  updatedAt: string
  /** Context rotations Ralph has made under this goal. */
  rotations: number
  /**
   * Carried across a /clear and not armed since: the native goal is gone until
   * a re-arm (timer, or `/ralph resume`) claims this flag and succeeds.
   */
  needsRearm?: boolean
  /** The repository's progress fingerprint at the last rotation (`progressFingerprint`). */
  progress?: string
  /** Rotations in a row that found the fingerprint unchanged. */
  stale?: number
  /** Why Ralph paused the goal itself (`no progress`); absent for `/ralph pause`. */
  pausedFor?: string
}

export interface GoalFile {
  version: 1
  /** Keyed by `<agent>:<sessionId>`, e.g. `claude-code:3f2a…`. */
  goals: Record<string, GoalRecord>
}

/** The key a session's goal is filed under. */
export const sessionKey = (agent: string, sessionId: string): string => `${agent}:${sessionId}`

const empty = (): GoalFile => ({ version: 1, goals: {} })

const STATES: readonly string[] = ['active', 'paused', 'met', 'cleared'] satisfies GoalStatus[]

// The fields Ralph reads; the timestamps and sessionId are informational.
const isRecord = (g: unknown): g is GoalRecord =>
  !!g &&
  typeof (g as GoalRecord).condition === 'string' &&
  STATES.includes((g as GoalRecord).state) &&
  Number.isInteger((g as GoalRecord).rotations) &&
  (g as GoalRecord).rotations >= 0

/** goal.json's entries as stored, or undefined when it can't be read as a goal file. */
function decodeRaw(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as { version?: unknown; goals?: unknown } | null
    const goals = parsed?.goals
    if (parsed?.version !== 1 || !goals || typeof goals !== 'object' || Array.isArray(goals)) return undefined
    return goals as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** The well-formed entries only. */
const valid = (raw: Record<string, unknown>): Record<string, GoalRecord> =>
  Object.fromEntries(Object.entries(raw).filter(([, g]) => isRecord(g))) as Record<string, GoalRecord>

function decode(text: string): GoalFile | undefined {
  const raw = decodeRaw(text)
  return raw && { version: 1, goals: valid(raw) }
}

/**
 * Parses goal.json text. Anything unreadable (bad JSON, another schema
 * version) reads as no goals, and a malformed entry is dropped; never throws.
 */
export function parseGoals(text: string | undefined): GoalFile {
  return (text && decode(text)) || empty()
}

/** The goals on record; a file that can't be read (even for permissions) reads as none. */
export async function readGoals(io: IO): Promise<GoalFile> {
  const file = await io.read(GOAL_FILE).catch(() => null)
  return parseGoals(file?.text)
}

export async function goalFor(io: IO, key: string): Promise<GoalRecord | undefined> {
  const { goals } = await readGoals(io)
  // Own entries only: 'constructor' or '__proto__' must not read Object's.
  return Object.hasOwn(goals, key) ? goals[key] : undefined
}

/**
 * How many goals of each kind goal.json keeps, newest by `updatedAt`: ended
 * (met or cleared) and running (active or paused, e.g. of sessions that ended
 * without a /clear). History stays in events.jsonl.
 */
export const MAX_ENDED_GOALS = 100
export const MAX_RUNNING_GOALS = 100

const stamp = (g: GoalRecord): string => (typeof g.updatedAt === 'string' ? g.updatedAt : '')

/**
 * Changes goal.json with compare-and-swap, so a concurrent session's change
 * is never lost: `change` edits the well-formed goals in place and returns
 * whether to write; it may run again when another writer got there first.
 * Entries Ralph can't read are written back untouched, and a file that
 * exists but can't be read as goals is never overwritten. The caps above
 * keep the file far below the 4 MiB `$.fs.read` accepts.
 */
export async function updateGoals(io: IO, change: (file: GoalFile) => boolean): Promise<void> {
  await updateFile(io, GOAL_FILE, text => {
    const raw = text?.trim() ? decodeRaw(text) : {}
    if (!raw) throw new Error(`${GOAL_FILE} is unreadable (bad JSON or another schema version); not overwriting it`)
    const file: GoalFile = { version: 1, goals: valid(raw) }
    const before = { ...file.goals }
    if (!change(file)) return undefined
    const goals = { ...raw }
    for (const key of Object.keys(before)) if (!(key in file.goals)) delete goals[key]
    for (const [ended, cap] of [[true, MAX_ENDED_GOALS], [false, MAX_RUNNING_GOALS]] as const) {
      const kind = Object.entries(file.goals).filter(([, g]) => (g.state === 'met' || g.state === 'cleared') === ended)
      // What this change just wrote is never pruned, whatever its stamp ties with.
      const fresh = kind.filter(([key, g]) => g !== before[key]).length
      const older = kind.filter(([key, g]) => g === before[key]).sort(([, a], [, b]) => (stamp(a) < stamp(b) ? 1 : -1))
      for (const [key] of older.slice(Math.max(0, cap - fresh))) {
        delete goals[key]
        delete file.goals[key]
      }
    }
    return `${JSON.stringify({ version: 1, goals: { ...goals, ...file.goals } }, null, 2)}\n`
  })
}
