import type { IO } from '../../context-packet/src/index.ts'

const MAX_TRIES = 20

/**
 * Rewrites `path` from its current text with compare-and-swap, reading again
 * whenever another writer moved the file first. `change` gets the current
 * text (undefined when absent) and returns the new text, or undefined to
 * write nothing.
 */
export async function updateFile(io: IO, path: string, change: (text: string | undefined) => string | undefined): Promise<void> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const current = await io.read(path)
    const next = change(current?.text)
    if (next === undefined) return
    if (await io.write(path, next, { ifVersion: current?.version ?? 0 })) return
  }
  throw new Error(`${path} kept changing over ${MAX_TRIES} attempts; gave up`)
}

export const EVENTS_FILE = '.ralph/events.jsonl'

/** One line of events.jsonl. */
export interface RalphEvent {
  t: string
  event: string
  /** The session key the event belongs to. */
  key?: string
  [field: string]: unknown
}

/** Appends one event to events.jsonl (append-only: earlier lines are kept verbatim). */
export async function appendEvent(io: IO, event: Omit<RalphEvent, 't'>): Promise<void> {
  const line = `${JSON.stringify({ t: io.now(), ...event })}\n`
  // shortcut: append is read-modify-write ($.fs has no append) and $.fs.read
  // caps a read at 4 MiB; M1 logs a few lines per goal. Rotate the file
  // before M2's per-rotation events make it grow.
  await updateFile(io, EVENTS_FILE, text => (text ?? '') + line)
}

/** The events logged so far; a damaged line is skipped. */
export async function readEvents(io: IO): Promise<RalphEvent[]> {
  const text = (await io.read(EVENTS_FILE))?.text ?? ''
  return text.split('\n').flatMap(line => {
    try {
      return line.trim() ? [JSON.parse(line) as RalphEvent] : []
    } catch {
      return []
    }
  })
}
