// The Rotator (ADR 0003, H1): compaction is the rotation. The conversation is
// replaced by Ralph's packet (the handoff and how to go on from it); the
// session and its native /goal stay (M0 U7, U9).
import type { IO } from '../../context-packet/src/index.ts'
import { updateGoals, type GoalRecord } from './goals.ts'
import { appendEvent } from './store.ts'

/** The oldest Claude Code the rotation was verified on (ADR 0003). */
export const MIN_CLAUDE_CODE = '2.1.332'

/** Whether release `base` (`2.1.336`, `2.1.280-dev`) is `min` or newer; an unreadable one is not. */
export function versionAtLeast(base: string | undefined, min: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number)
  const [have, need] = [parse(base ?? ''), parse(min)]
  if (!have || !need) return false
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return (have[i] as number) > (need[i] as number)
  return true
}

/**
 * What the rotated context starts from: the packet's sections (the handoff
 * among them, vision §4.4), led by what to do first.
 * The goal's evaluator judges only the transcript, so the evidence of
 * progress must be shown again (vision §3). `via: 'clear'` (H3): the session
 * was cleared and the goal re-armed, so its last check's `verdict` comes too.
 */
export function rotationPacket(sections: string, rotation: number, options: { via?: 'compact' | 'clear'; verdict?: string; evidence?: string } = {}): string {
  const lead =
    options.via === 'clear'
      ? `Ralph rotated this session's context (rotation ${rotation}) by clearing it to keep it small: the handoff note and context below stand for the conversation so far, and Ralph re-armed the /goal with the same condition. Keep working toward it.`
      : `Ralph rotated this session's context (rotation ${rotation}) to keep it small: the conversation so far was replaced by the handoff note and context below. The /goal is still active; keep working toward it.`
  return [
    lead,
    ...(options.verdict ? ['', `The goal's last check said: ${options.verdict}`] : []),
    '',
    // #421: the commands themselves lead, so the first step after a rotation reruns them.
    ...(options.evidence
      ? [
          'First, rerun these commands from "3. Evidence to re-surface" and show their output, so the goal\'s evaluator sees the current progress again (it judges only what this conversation shows):',
          '',
          options.evidence,
          '',
          'Then continue from "4. In flight" and "5. Next steps". Do not retry anything under "6. Dead ends".',
        ]
      : ['First, rerun the commands under "3. Evidence to re-surface" and show their output, so the goal\'s evaluator sees the current progress. Then continue from "4. In flight" and "5. Next steps". Do not retry anything under "6. Dead ends".']),
    '',
    sections,
  ].join('\n')
}

/**
 * The prompt that starts the turn after a rotation inside a /goal run: Ralph
 * ended the turn at the goal's check to rotate, so the check's verdict (why
 * the goal is not met yet) is handed back as the next prompt.
 */
export function resumePrompt(verdict: string): string {
  return `Continue toward the /goal. Its last check said: ${verdict}`
}

/**
 * Counts a rotation on the goal (still the goal with that condition) and logs
 * it, keeping the repository's `progress` fingerprint and how many rotations
 * in a row found it unchanged (an unknown one counts as changed). Resolves to
 * the goal afterwards.
 */
export async function recordRotation(io: IO, key: string, condition: string, extra: Record<string, unknown> = {}, progress?: string): Promise<GoalRecord | undefined> {
  let goal: GoalRecord | undefined
  await updateGoals(io, file => {
    goal = file.goals[key]
    if (!goal || goal.condition !== condition) return false
    const stale = progress !== undefined && progress === goal.progress ? (goal.stale ?? 0) + 1 : 0
    const { progress: _, ...rest } = goal
    goal = { ...rest, rotations: goal.rotations + 1, stale, ...(progress === undefined ? {} : { progress }), updatedAt: io.now() }
    file.goals[key] = goal
    return true
  })
  if (goal?.condition === condition) await appendEvent(io, { event: 'rotated', key, condition, rotation: goal.rotations, ...extra }).catch(() => undefined)
  return goal
}
