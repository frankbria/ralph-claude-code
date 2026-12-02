// The engine beneath the plugin in harness tests: an in-memory file system
// (with $.fs's version contract) and fixed session facts.
import type { CommandRunInput, On } from 'claude-code'
import { mock } from 'claude-code/testing'

export const files = new Map<string, { text: string; version: number }>()
let nextVersion = 1
export const session = { id: 's1' }
/** Commands the plugin registered, in order. */
export const registered: string[] = []

// The engine hands fs hooks absolute paths; tests name files from the repo root.
const rel = (path: string): string => (path.includes('/.ralph/') ? path.slice(path.lastIndexOf('/.ralph/') + 1) : path)

export function world(on: On, seed: Record<string, string> = {}) {
  files.clear()
  session.id = 's1'
  registered.length = 0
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
  on('session.id', () => ({ value: session.id }))
  on('command.register', (_, e) => (registered.push(e.name), { value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

export const ralph = (args: string): CommandRunInput => ({
  command: 'ralph',
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
})
