import type { IO } from '../../context-packet/src/index.ts'

export const MAX_TRIES = 20

/**
 * Rewrites `path` from its current text with compare-and-swap, reading again
 * whenever another writer moved the file first. `change` gets the current
 * text (undefined when absent) and returns the new text, or undefined to
 * write nothing.
 */
export async function updateFile(
  io: IO,
  path: string,
  change: (text: string | undefined) => string | undefined | Promise<string | undefined>,
): Promise<void> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const current = await io.read(path)
    const next = await change(current?.text)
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

/** Where events.jsonl goes once it is full: the archive holds the newest rotated lines. */
export const EVENTS_ARCHIVE = '.ralph/events.1.jsonl'
/**
 * The most events.jsonl grows to before it is archived, in UTF-16 units:
 * at most 1.5 MiB of UTF-8. The archive keeps twice that (3 MiB), both under
 * the 4 MiB `$.fs.read` accepts.
 */
export const EVENTS_MAX_CHARS = 512 * 1024

/** The newest whole lines of `text` that fit in `max` characters. */
function keepTail(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.indexOf('\n', text.length - max - 1)
  return cut < 0 ? '' : text.slice(cut + 1)
}

/**
 * Appends one event to events.jsonl; earlier lines are kept verbatim. $.fs
 * has no append, so this is read-modify-write with compare-and-swap. A full
 * log is first appended to events.1.jsonl (oldest lines dropped past
 * 2 × EVENTS_MAX_CHARS), then the log starts again.
 */
export async function appendEvent(io: IO, event: Omit<RalphEvent, 't'>): Promise<void> {
  const line = `${JSON.stringify({ t: io.now(), ...event })}\n`
  await updateFile(io, EVENTS_FILE, async text => {
    // A log cut mid-line (a crash, a hand edit) gets its newline back first,
    // so the new event never shares a line with the damaged one.
    if (text && !text.endsWith('\n')) text += '\n'
    if (!text || text.length + line.length <= EVENTS_MAX_CHARS) return (text ?? '') + line
    // Archived before the log restarts, so a crash can't lose the full log.
    // Appended under compare-and-swap, never replaced: a writer that lost the
    // race for the log can only repeat lines in the archive, not drop another
    // writer's.
    await updateFile(io, EVENTS_ARCHIVE, archive => keepTail((archive ?? '') + text, 2 * EVENTS_MAX_CHARS))
    return line
  })
}

/** The events logged so far; a damaged line, or one that isn't an event, is skipped. */
export async function readEvents(io: IO): Promise<RalphEvent[]> {
  const text = (await io.read(EVENTS_FILE))?.text ?? ''
  return text.split('\n').flatMap(line => {
    try {
      const event = line.trim() ? (JSON.parse(line) as RalphEvent | null) : null
      return event && typeof event === 'object' && typeof event.event === 'string' ? [event] : []
    } catch {
      return []
    }
  })
}
