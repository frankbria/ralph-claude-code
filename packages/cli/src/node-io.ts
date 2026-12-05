import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { IO } from '../../context-packet/src/index.ts'

// A version derived from the content: it changes whenever the text does.
const versionOf = (text: string): number => parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16) + 1

/** The largest file read, as `$.fs.read` caps it. */
const MAX_READ = 4 * 2 ** 20

/**
 * ralph-core's IO over Node's file system, paths relative to `root`. Read
 * only: `write` refuses. Node has no compare-and-swap on a file, so a CLI
 * that writes `.ralph/` needs temp-file + rename under a lock first (#442).
 */
export function nodeIO(root: string): IO {
  return {
    async read(path) {
      let file
      try {
        // One handle for the check and the read, so a swap in between can't get past the check.
        // O_NONBLOCK: opening a FIFO (`.ralph/` can be committed) must not hang.
        file = await open(resolve(root, path), constants.O_RDONLY | constants.O_NONBLOCK)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
      try {
        // Read one byte past the cap rather than trust the size: the file can grow after the stat.
        if (!(await file.stat()).isFile()) throw new Error(`${path}: not a regular file under ${MAX_READ} bytes`)
        const buffer = Buffer.alloc(MAX_READ + 1)
        // A read may return fewer bytes than asked: go on until end of file or one byte past the cap.
        let size = 0
        while (size < buffer.length) {
          const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
          if (bytesRead === 0) break
          size += bytesRead
        }
        if (size > MAX_READ) throw new Error(`${path}: not a regular file under ${MAX_READ} bytes`)
        const text = buffer.toString('utf8', 0, size)
        return { text, version: versionOf(text) }
      } finally {
        await file.close()
      }
    },
    async write(path) {
      throw new Error(`${path}: the ralph CLI is read-only`)
    },
    now: () => new Date().toISOString(),
  }
}
