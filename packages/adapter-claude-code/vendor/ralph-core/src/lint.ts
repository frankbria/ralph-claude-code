// /ralph lint-goal and /ralph packet (#422): checks a person runs before or
// during a long goal.
import { estimateTokens, type Packet } from '../../context-packet/src/index.ts'
import { display, formatTokens } from './status.ts'

export interface GoalWarning {
  /** The words in the condition, as written. */
  phrase: string
  why: string
}

const PAST = "the goal's evaluator judges only the transcript, and a rotation replaces it with a handoff, so it can't see what happened before. State the end state instead (what is true when the goal is met)"

// What makes a condition depend on history: past actions, "again"/"remaining"
// (relative to an earlier state), and open ends that wait on the person.
const RULES: { pattern: RegExp; why: string }[] = [
  // A bare "when …ing" is usually a present condition ("exits 0 when building"): "when" needs a "you".
  { pattern: /\b(?:(?:after|once|since)\s+(?:you(?:'ve|\s+have)?\s+)?|when\s+you(?:'ve|\s+have)?\s+)\w+(?:ing|ed)\b/gi, why: `refers to an action in the past: ${PAST}` },
  { pattern: /\byou\s+(?:did|tried|wrote|made|fixed|changed|added|removed|ran)\b/gi, why: `refers to what you did: ${PAST}` },
  { pattern: /\b(?:again|still|anymore|any more|no longer|as before|previously|earlier|so far|already|remaining|the rest|leftover|left over)\b/gi, why: `compares with an earlier state: ${PAST}` },
  { pattern: /\b(?:keep going|keep working|continue|until I (?:say|tell))\b/gi, why: 'has no end the evaluator can check: it waits on you, and the evaluator treats your messages during a goal as hook output. Name a condition that becomes true' },
]

/** Phrases in a /goal condition that depend on history, in the order they appear; none for a checkable end state. */
export function lintGoal(condition: string): GoalWarning[] {
  const found: (GoalWarning & { at: number })[] = []
  for (const { pattern, why } of RULES) for (const m of condition.matchAll(pattern)) found.push({ phrase: m[0], why, at: m.index ?? 0 })
  found.sort((a, b) => a.at - b.at || b.phrase.length - a.phrase.length)
  // Overlaps ("after you fixed" and "you fixed") are one phrase: keep the first, longest.
  const kept: GoalWarning[] = []
  let end = 0
  for (const { phrase, why, at } of found) {
    if (at < end) continue
    kept.push({ phrase, why })
    end = at + phrase.length
  }
  return kept
}

/** `/ralph packet`: the packet's sections with their token counts, what was left out, then `full`, the exact text a rotation would inject. */
export function packetPreview(full: string, packet: Packet, budget: number): string {
  const rows = packet.sections.map(s => [s.providerId, display(s.title), formatTokens(s.estTokens), s.freshness ? `  (as of ${display(s.freshness)})` : ''] as const)
  const width = (i: 0 | 1) => Math.max(0, ...rows.map(r => r[i].length)) + 2
  const total = packet.sections.reduce((n, s) => n + s.estTokens, 0)
  return [
    `packet: ~${formatTokens(estimateTokens(full))} tokens in all (sections: ~${formatTokens(total)} of a ${formatTokens(budget)} budget)`,
    ...rows.map(([id, title, tokens, fresh]) => `  ${id.padEnd(width(0))}${title.padEnd(width(1))}${tokens}${fresh}`),
    ...(packet.skipped.length ? [`  left out: ${packet.skipped.map(s => `${s.providerId} (${display(s.reason)})`).join(', ')}`] : []),
    '',
    '--- what Ralph would inject ---',
    full,
  ].join('\n')
}
