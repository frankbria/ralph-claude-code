// ralph-core's IO, served by the engine's $.fs. Paths are relative to the
// session's working directory.
import type { EngineInterface } from 'claude-code'

import type { IO } from '../vendor/context-packet/src/index.ts'
import { nativeGoalFromTranscript, type NativeGoal } from '../vendor/ralph-core/src/index.ts'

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

/** How much of a transcript's end is read for its goal records. */
const TRANSCRIPT_TAIL = 2 ** 20

/**
 * What this session's transcript last said about its native goal (M0 U8:
 * GetGoal is not registered). Reads the last 1 MiB; anything unreadable is
 * 'none', which callers treat as "unknown".
 */
export async function readNativeGoal($: EngineInterface): Promise<NativeGoal> {
  try {
    const { transcriptPath } = await $.session.info()
    const { size } = await $.fs.stat(transcriptPath)
    const offset = Math.max(0, size - TRANSCRIPT_TAIL)
    return nativeGoalFromTranscript(await $.fs.read(transcriptPath, { offset, length: size - offset }))
  } catch {
    return { state: 'none' }
  }
}
