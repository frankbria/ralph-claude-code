// Rotation settings (vision §5 M2): when the Context Monitor calls for a
// rotation. Read from the plugin's userConfig; any host may pass the same
// record.
import { formatTokens, type ContextUsage } from './status.ts'

export interface RotationConfig {
  /** Rotate at all. */
  rotate: boolean
  /** Rotate once context reaches this percent of the window (0: off). */
  atPercent: number
  /** Rotate once context reaches this many tokens (0: off). */
  atTokens: number
  /** Main-thread turns there must be since this process's last rotation (0: none). */
  minTurns: number
  /** Most rotations one goal gets (0: no limit). */
  maxRotations: number
  /** How a rotation is made (ADR 0003): `compact` (H1, the default) or `clear` (H3: /clear, then re-arm the goal). */
  by: RotateBy
}

/** ADR 0003's two rotation strategies: H1 (compaction) and its fallback H3 (/clear + re-arm). */
export type RotateBy = 'compact' | 'clear'

/** The defaults, as plugin.json's userConfig declares them. */
export const DEFAULT_ROTATION: RotationConfig = { rotate: true, atPercent: 60, atTokens: 0, minTurns: 3, maxRotations: 20, by: 'compact' }

/**
 * Most a percent threshold may be: Claude Code's own auto-compaction fired at
 * 97% of the window in M0 (U5), and a threshold above it would never be hit.
 */
export const MAX_PERCENT = 95

/** A setting's value as the message shows it; never throws (a BigInt or a cycle can't be JSON, a null-prototype object can't be a string). */
const show = (v: unknown): string => {
  for (const format of [JSON.stringify, String]) {
    try {
      const text = format(v)
      if (text !== undefined) return text
    } catch {}
  }
  return 'a value that cannot be shown'
}

const wholeIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

/**
 * The rotation settings from `options` (userConfig values; a missing one takes
 * its default), or an error naming what is wrong. Never throws.
 */
export function rotationConfig(options: Readonly<Record<string, unknown>>): { config: RotationConfig } | { error: string } {
  const {
    rotate = DEFAULT_ROTATION.rotate,
    rotateAtPercent = DEFAULT_ROTATION.atPercent,
    rotateAtTokens = DEFAULT_ROTATION.atTokens,
    minTurnsBetweenRotations = DEFAULT_ROTATION.minTurns,
    maxRotations = DEFAULT_ROTATION.maxRotations,
    rotateBy = DEFAULT_ROTATION.by,
  } = options
  if (typeof rotate !== 'boolean') return { error: `rotate must be true or false, not ${show(rotate)}` }
  if (!wholeIn(rotateAtPercent, 0, MAX_PERCENT)) return { error: `rotateAtPercent must be a whole number from 0 (off) to ${MAX_PERCENT}, not ${show(rotateAtPercent)}` }
  if (!wholeIn(rotateAtTokens, 0, Number.MAX_SAFE_INTEGER)) return { error: `rotateAtTokens must be a whole number, 0 (off) or more, not ${show(rotateAtTokens)}` }
  if (!wholeIn(minTurnsBetweenRotations, 0, Number.MAX_SAFE_INTEGER)) return { error: `minTurnsBetweenRotations must be a whole number, 0 (no minimum) or more, not ${show(minTurnsBetweenRotations)}` }
  if (!wholeIn(maxRotations, 0, Number.MAX_SAFE_INTEGER)) return { error: `maxRotations must be a whole number, 0 (no limit) or more, not ${show(maxRotations)}` }
  if (rotateBy !== 'compact' && rotateBy !== 'clear') return { error: `rotateBy must be "compact" or "clear", not ${show(rotateBy)}` }
  if (rotate && rotateAtPercent === 0 && rotateAtTokens === 0) return { error: 'rotateAtPercent and rotateAtTokens are both 0: set one, or set rotate to false' }
  return { config: { rotate, atPercent: rotateAtPercent, atTokens: rotateAtTokens, minTurns: minTurnsBetweenRotations, maxRotations, by: rotateBy } }
}

/** The token count a rotation is due at in this window: the lower of the two thresholds; undefined when none applies. */
export function rotationThreshold(config: RotationConfig, window: number | undefined): number | undefined {
  if (!config.rotate) return undefined
  // Rounded up: a rotation is due once context has reached the percent, never just under it.
  const byPercent = config.atPercent && window ? Math.ceil((window * config.atPercent) / 100) : undefined
  const byTokens = config.atTokens || undefined
  if (byPercent === undefined) return byTokens
  return byTokens === undefined ? byPercent : Math.min(byPercent, byTokens)
}

/**
 * Whether context has reached the threshold. Unknown context (right after a
 * compaction, M0 U5) is never due.
 */
export function rotationDue(config: RotationConfig, usage: ContextUsage | undefined): boolean {
  const at = rotationThreshold(config, usage?.window)
  return at !== undefined && usage?.tokens !== undefined && usage.tokens >= at
}

/** How `/ralph status` describes the rotation settings: when a rotation is due, or why there is none. */
export function rotationSummary(settings: { config: RotationConfig } | { error: string }, window: number | undefined): string {
  if ('error' in settings) return `off (invalid setting: ${settings.error})`
  const { config } = settings
  if (!config.rotate) return 'off (rotate is false)'
  const at = rotationThreshold(config, window)
  const rules = [...(config.atPercent ? [`${config.atPercent}% of the window`] : []), ...(config.atTokens ? [`${formatTokens(config.atTokens)} tokens`] : [])]
  return `${at === undefined ? 'at' : `at ${formatTokens(at)}:`} ${rules.join(' or ')}${rules.length > 1 ? ', whichever comes first' : ''}${config.by === 'clear' ? ', by /clear and re-arm' : ''}`
}
