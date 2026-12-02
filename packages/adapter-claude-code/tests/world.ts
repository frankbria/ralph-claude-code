// The engine beneath the plugin in harness tests: an in-memory file system
// (with $.fs's version contract) and fixed session facts.
import type { CommandRunInput, On } from 'claude-code'
import { mock } from 'claude-code/testing'

export const files = new Map<string, { text: string; version: number }>()
let nextVersion = 1
export const session = { id: 's1' }
/** Commands the plugin registered, in order. */
export const registered: string[] = []
/** Slash commands that reached the engine beneath the plugin (`name args`). */
export const ran: string[] = []
/** Toasts the plugin raised. */
export const toasts: string[] = []

// The engine hands fs hooks absolute paths; tests name files from the repo root.
const rel = (path: string): string => (path.includes('/.ralph/') ? path.slice(path.lastIndexOf('/.ralph/') + 1) : path)

export function world(on: On, seed: Record<string, string> = {}) {
  files.clear()
  session.id = 's1'
  registered.length = 0
  ran.length = 0
  toasts.length = 0
  for (const [path, text] of Object.entries(seed)) files.set(path, { text, version: nextVersion++ })
  mock.store(on)
  on('fs.exists', (_, e) => ({ value: files.has(rel(e.path)) }))
  on('fs.stat', (_, e) => {
    const f = files.get(rel(e.path))
    if (!f) throw new Error(`ENOENT: ${e.path}`)
    return { value: { size: f.text.length, kind: 'file', mtimeMs: 0, isLink: false, version: f.version } }
  })
  on('fs.read', (_, e) => {
    const f = files.get(rel(e.path))
    if (!f) throw new Error(`ENOENT: ${e.path}`)
    return { value: f.text }
  })
  on('fs.write', (_, e) => {
    const current = files.get(rel(e.path))?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== current) return { value: { isSet: false, version: current } }
    const version = nextVersion++
    files.set(rel(e.path), { text: e.text, version })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version } }
  })
  on('session.id', () => {
    // A test sets the id to 'unavailable' to make the engine refuse it.
    if (session.id === 'unavailable') throw new Error('no session yet')
    return { value: session.id }
  })
  on('command.register', (_, e) => (registered.push(e.name), { value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.run', (_, e) => (ran.push(`${e.command} ${e.args}`.trim()), { text: '' }))
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
}

/** The session's goal.json, parsed; the events logged so far. */
export const goals = () => JSON.parse(files.get('.ralph/goal.json')?.text ?? '{"goals":{}}').goals as Record<string, { condition: string; state: string; sessionId: string }>
export const events = () =>
  (files.get('.ralph/events.jsonl')?.text ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { event: string; key?: string; during?: string })

export const ralph = (args: string): CommandRunInput => slash('ralph', args)

/** A slash command as the person types it. */
export const slash = (command: string, args = ''): CommandRunInput => ({
  command,
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
})
