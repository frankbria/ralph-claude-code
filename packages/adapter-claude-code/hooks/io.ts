// ralph-core's IO, served by the engine's $.fs. Paths are relative to the
// session's working directory.
import type { EngineInterface } from 'claude-code'

import type { IO } from '../vendor/context-packet/src/index.ts'
import { scanNativeGoal, type NativeGoal } from '../vendor/ralph-core/src/index.ts'

// A function declaration, not an arrow bound to a const: `claude plugin
// validate` follows $ across an import only into a declared function.
export function engineIO($: EngineInterface): IO {
  return {
    async read(path) {
      if (!(await $.fs.exists(path))) return null
      // Stat before reading, as $.fs.write's docs say, so a version never
      // stands for newer text than the text returned. A hook above may
      // withhold the version: 0 then makes every conditional write miss.
      const { version = 0 } = await $.fs.stat(path)
      return { text: await $.fs.read(path), version }
    },
    async write(path, text, options) {
      if (options?.ifVersion === undefined) {
        await $.fs.write(path, text)
        return true
      }
      return (await $.fs.write(path, text, { ifVersion: options.ifVersion })).isSet
    },
    now: () => new Date().toISOString(),
  }
}

/**
 * What this session's transcript last said about its native goal (M0 U8:
 * GetGoal is not registered), read back from the end until a goal record
 * turns up. Anything unreadable is 'none', which callers treat as "unknown".
 */
export async function readNativeGoal($: EngineInterface, maxBytes?: number): Promise<NativeGoal> {
  try {
    const { transcriptPath } = await $.session.info()
    const { size } = await $.fs.stat(transcriptPath)
    return await scanNativeGoal(size, (offset, length) => $.fs.read(transcriptPath, { offset, length }), maxBytes)
  } catch {
    return { state: 'none' }
  }
}
