import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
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
      const full = resolve(root, path)
      const refuse = () => new Error(`${path}: not a regular file under ${MAX_READ} bytes`)
      // Check before opening: opening a device can act on it (a watchdog arms
      // on open). lstat, and O_NOFOLLOW below: a symlink is refused, so one
      // swapped in after this check can't lead the open to a device.
      let before
      try {
        before = await lstat(full)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
      if (!before.isFile()) throw refuse()
      // O_NONBLOCK: a FIFO swapped in after the check must not hang the open.
      let file
      try {
        file = await open(full, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT') return null // removed since the check
        if (code === 'ELOOP') throw refuse()
        throw err
      }
      try {
        // The file opened must be the one checked; a swap in between is refused.
        const opened = await file.stat()
        if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) throw refuse()
        // Read one byte past the cap rather than trust the size: the file can grow after the stat.
        const buffer = Buffer.alloc(MAX_READ + 1)
        // A read may return fewer bytes than asked: go on until end of file or one byte past the cap.
        let size = 0
        while (size < buffer.length) {
          const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
          if (bytesRead === 0) break
          size += bytesRead
        }
        if (size > MAX_READ) throw refuse()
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
