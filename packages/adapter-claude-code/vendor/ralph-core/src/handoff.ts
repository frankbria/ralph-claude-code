// The handoff note (vision §4.3) Ralph writes before a rotation, so the next
// context starts from what was done, not from an empty window. The session's
// own model writes sections 2–7 (a fork, served from the prompt cache: M0 U6);
// Ralph writes the goal verbatim and the repository state as it ran it.
import type { IO } from '../../context-packet/src/index.ts'
import type { GoalRecord } from './goals.ts'
import { display } from './status.ts'
import { MAX_TRIES, updateFile } from './store.ts'

export const HANDOFF_FILE = '.ralph/handoff.md'
/** Earlier handoffs go to `.ralph/handoffs/<n mod HANDOFF_ARCHIVE_MAX>.md`, a ring: the newest 20 are kept. */
export const HANDOFF_DIR = '.ralph/handoffs'
export const HANDOFF_ARCHIVE_MAX = 20

/** The seven sections of vision §4.3, in order. */
export const HANDOFF_SECTIONS = ['Goal', 'Done so far', 'Evidence to re-surface', 'In flight', 'Next steps', 'Dead ends', 'Pointers'] as const

/** `git status` at the boundary: its output, or why there is none (not a repository, git missing). */
export type GitStatus = { output: string } | { error: string }

/** What the handoff writer (the fork) answered: its text, or why there is none. */
export type HandoffNote = { text: string } | { error: string }

/** Text as an indented code block: no fence a file name could close, control characters as `?`. */
const block = (text: string): string =>
  text
    .split('\n')
    .map(line => `    ${display(line)}`)
    .join('\n')

/** The handoff's repository section: `git status` as Ralph ran it, never as the model tells it. */
export function gitStatusSection(git: GitStatus): string {
  if ('error' in git) return `## Repository state\n\n\`git status\` failed: ${display(git.error)}\n`
  const output = git.output.trimEnd()
  return `## Repository state\n\n\`git status --porcelain=v1 --branch\`:\n\n${output ? block(output) : '    (no output)'}\n`
}

/** What the fork is asked: sections 2–7 under fixed headings (the goal is Ralph's own, verbatim). */
export function handoffPrompt(condition: string): string {
  return [
    'Ralph is about to rotate this session\'s context: the conversation will be replaced by a handoff note, and work on the goal continues from it.',
    `The goal (verbatim): ${condition}`,
    '',
    'Write the handoff note now. Use exactly these six headings, in this order, and nothing before the first:',
    '## 2. Done so far',
    'Concrete and verifiable: files changed, tests now passing, commits.',
    '## 3. Evidence to re-surface',
    'The commands to rerun first, so the goal\'s evaluator sees current progress again.',
    '## 4. In flight',
    'What was being attempted at this moment, and the hypothesis behind it.',
    '## 5. Next steps',
    'Ordered, at most five.',
    '## 6. Dead ends',
    'Approaches tried and abandoned, each with the reason, so they are not repeated.',
    '## 7. Pointers',
    'Key files and docs to read first.',
    '',
    'Only facts from this conversation; write "none" under a heading with nothing to say. Do not use any tool.',
  ].join('\n')
}

/**
 * One line through CommonMark's fence rule, at any indent (a list item's fence sits 4+ deep): a fence opens on ``` or ~~~ (3 or
 * more) and closes on the same character, at least as long, with nothing after.
 */
function fenceStep(fence: string | undefined, line: string): { fence: string | undefined; isFence: boolean } {
  const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line)
  if (!marker) return { fence, isFence: false }
  const [, run = '', rest = ''] = marker
  // An opener's info string can't hold a backtick (CommonMark); such a line is text.
  if (fence === undefined) return run[0] === '`' && rest.includes('`') ? { fence, isFence: false } : { fence: run, isFence: true }
  if (run[0] === fence[0] && run.length >= fence.length && !rest.trim()) return { fence: undefined, isFence: true }
  return { fence, isFence: false }
}

/** Text with a fence it leaves open closed, so it can't swallow what follows it in the note. */
function closeFences(text: string): string {
  let fence: string | undefined
  for (const line of text.split('\n')) fence = fenceStep(fence, line).fence
  return fence === undefined ? text : `${text}\n${fence}`
}

/** Sections 2–7 of the fork's text by number; a heading the fork left out is absent. */
export function parseHandoff(text: string, notFences: ReadonlySet<number> = new Set()): Map<number, string> {
  // Inside a fenced block a `# 5. …` line is a shell comment, not a heading.
  let fence: string | undefined
  let opener = -1
  const all = text.replace(/\r\n?/g, '\n').split('\n')
  const found: { i: number; n: number; depth: number }[] = []
  for (const [i, line] of all.entries()) {
    const step = notFences.has(i) ? { fence, isFence: false } : fenceStep(fence, line)
    if (fence === undefined && step.fence !== undefined) opener = i
    fence = step.fence
    // `## 3. Evidence …`, `### 3) …`; the number decides, the words may vary.
    const heading = fence === undefined && !step.isFence ? /^ {0,3}(#{1,4})\s*([2-7])\s*[.)](?!\d)/.exec(line) : null
    if (heading) found.push({ i, n: Number(heading[2]), depth: heading[1]!.length })
  }
  // A fence never closed would hide every later heading: read again with that opener as plain text (closed fences still count).
  if (fence !== undefined) return parseHandoff(text, new Set([...notFences, opener]))
  // A number's section is its shallowest heading; a deeper one with the same number (`### 5.` under `## 2.`) is a subheading.
  const depth = new Map<number, number>()
  for (const h of found) depth.set(h.n, Math.min(depth.get(h.n) ?? 9, h.depth))
  const starts = found.filter((h) => h.depth === depth.get(h.n))
  const sections = new Map<number, string>()
  for (const [k, h] of starts.entries()) {
    if (sections.has(h.n)) continue
    const body = all.slice(h.i + 1, starts[k + 1]?.i ?? all.length).join('\n')
    sections.set(h.n, body.replace(/^(\s*\n)+/, '').trimEnd()) // blank lines only: an indented code block keeps its first line's indent
  }
  return sections
}

/** Model text made safe to keep: control characters but tab and newline as `?`. */
const clean = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?')

/**
 * Section 3, *Evidence to re-surface*, of the fork's reply, as the packet's
 * preamble quotes it (#421): cleaned, a fence it leaves open closed;
 * undefined when the fork failed, left it out or wrote "none".
 */
export function evidenceOf(note: HandoffNote): string | undefined {
  const text = 'text' in note ? parseHandoff(note.text).get(3)?.trim() : undefined
  if (!text || /^none\.?$/i.test(text) || text.startsWith('(not written')) return undefined
  if (text.length <= MAX_EVIDENCE_CHARS) return closeFences(clean(text))
  // The prompt quotes it ahead of everything else: a runaway section must not crowd out the goal. It is cut only
  // between whole commands (safeCut): a fenced block or heredoc stays whole, a continued line keeps its next. Where the rest is: the Handoff section of this same packet, never the shared file, which
  // another session's rotation may have replaced since.
  const cut = safeCut(text, MAX_EVIDENCE_CHARS)
  if (cut <= 0) return '(too long to quote here: rerun the commands under "3. Evidence to re-surface" in the Handoff section below)'
  return `${clean(text.slice(0, cut))}\n… (cut; the rest is under "3. Evidence to re-surface" in the Handoff section below)`
}

/**
 * The last line end at or before `max` that falls between whole commands: outside a fence and a heredoc, and not
 * after a line that continues (`\\`, `|`, `&&`, `||`); 0 for none.
 */
function safeCut(text: string, max: number): number {
  let fence: string | undefined
  let heredoc: string | undefined
  let at = 0
  let best = 0
  for (const line of text.split('\n')) {
    const end = at + line.length
    if (end > max) break
    fence = fenceStep(fence, line).fence
    if (heredoc !== undefined) {
      if (line.trim() === heredoc) heredoc = undefined
    } else {
      heredoc = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)?.[2]
    }
    if (fence === undefined && heredoc === undefined && !/(\\|\||&&)\s*$/.test(line)) best = end
    at = end + 1
  }
  return best
}

/** The most of section 3 the rehydration prompt quotes (about 1K tokens). */
export const MAX_EVIDENCE_CHARS = 4_000

/** The handoff note for `goal`: all seven sections, then the repository state. */
export function renderHandoff(goal: GoalRecord, key: string, at: string, git: GitStatus, note: HandoffNote): string {
  const sections = 'text' in note ? parseHandoff(note.text) : new Map<number, string>()
  const missing = 'error' in note ? `(not written: the handoff writer failed: ${display(note.error)})` : '(not written: the handoff writer left this section out)'
  const body = HANDOFF_SECTIONS.map((title, i) => {
    const n = i + 1
    const text = n === 1 ? block(goal.condition) : sections.get(n) ? closeFences(clean(sections.get(n) as string)) : missing
    return `## ${n}. ${title}\n\n${text}\n`
  })
  return [`# Ralph handoff`, ``, `Session ${display(key)}, ${at}, before rotation ${goal.rotations + 1}.`, ``, ...body, gitStatusSection(git)].join('\n')
}

const NUMBER = /^<!-- ralph-handoff (\d+) -->\n/

/**
 * Puts handoff `number` in its ring slot, by compare-and-swap, unless the slot
 * already holds a newer one: a writer that read an old handoff and stalled
 * never replaces what others archived since.
 */
async function archive(io: IO, path: string, text: string, number: number): Promise<void> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const slot = await io.read(path)
    const held = slot ? Number(NUMBER.exec(slot.text)?.[1] ?? 0) : -1
    if (Number.isSafeInteger(held) && held > number) return
    if (await io.write(path, text, { ifVersion: slot?.version ?? 0 })) return
  }
  throw new Error(`${path} kept changing over ${MAX_TRIES} attempts; gave up`)
}

/**
 * Writes the handoff to HANDOFF_FILE, first moving the one there to the
 * archive ring (HANDOFF_DIR, HANDOFF_ARCHIVE_MAX files). Each handoff carries
 * its number in a first-line comment. Resolves to the new handoff's number.
 */
export async function saveHandoff(io: IO, text: string): Promise<number> {
  let n = 1
  await updateFile(io, HANDOFF_FILE, async previous => {
    // A number that isn't a safe integer (an edited header) counts as none: the ring must stay 20 slots.
    const parsed = previous ? Number(NUMBER.exec(previous)?.[1] ?? 0) : undefined
    const prev = parsed === undefined ? undefined : Number.isSafeInteger(parsed) ? parsed : 0
    if (previous !== undefined && prev !== undefined) {
      // A handoff written before numbering (prev 0) still gets archived, as number 0.
      await archive(io, `${HANDOFF_DIR}/${String(prev % HANDOFF_ARCHIVE_MAX).padStart(2, '0')}.md`, previous, prev)
    }
    n = (prev ?? 0) + 1
    return `<!-- ralph-handoff ${n} -->\n${text}`
  })
  return n
}
