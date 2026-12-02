import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import type { IO } from '../../context-packet/src/index.ts'

// A version derived from the content: it changes whenever the text does.
const versionOf = (text: string): number => parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16) + 1

/** ralph-core's IO over Node's file system, paths relative to `root`. */
export function nodeIO(root: string): IO {
  const read: IO['read'] = async path => {
    try {
      const text = await readFile(resolve(root, path), 'utf8')
      return { text, version: versionOf(text) }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }
  return {
    read,
    async write(path, text, options) {
      // shortcut: check-then-write is not atomic against another writer; fine
      // while the CLI only reads, use a lock file once it writes goal.json.
      if (options?.ifVersion !== undefined && ((await read(path))?.version ?? 0) !== options.ifVersion) return false
      const full = resolve(root, path)
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, text)
      return true
    },
    now: () => new Date().toISOString(),
  }
}
