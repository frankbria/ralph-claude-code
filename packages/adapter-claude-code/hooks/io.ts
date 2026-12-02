// ralph-core's IO, served by the engine's $.fs. Paths are relative to the
// session's working directory.
import type { EngineInterface } from 'claude-code'

import type { IO } from '../vendor/context-packet/src/index.ts'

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
