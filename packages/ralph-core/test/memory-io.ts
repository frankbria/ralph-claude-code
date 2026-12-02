import type { IO } from '../../context-packet/src/index.ts'

/** An in-memory IO that keeps the `ifVersion` contract, for tests. */
export function memoryIO(seed: Record<string, string> = {}, clock = () => '2026-12-01T00:00:00.000Z') {
  const files = new Map<string, { text: string; version: number }>()
  let next = 1
  for (const [path, text] of Object.entries(seed)) files.set(path, { text, version: next++ })
  const io: IO = {
    async read(path) {
      const f = files.get(path)
      return f ? { ...f } : null
    },
    async write(path, text, options) {
      const current = files.get(path)?.version ?? 0
      if (options?.ifVersion !== undefined && options.ifVersion !== current) return false
      files.set(path, { text, version: next++ })
      return true
    },
    now: clock,
  }
  return { io, files, text: (path: string) => files.get(path)?.text }
}
