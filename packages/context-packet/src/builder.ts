// The packet builder (vision §4.4): deterministic given its providers'
// outputs. Collect (a failing provider is skipped, never fatal), sort by
// priority, apply each provider's cap, then the total budget, then render.
// No host APIs: everything outside goes through the injected IO.
import type { ContextProvider, ContextSection, IO, PacketContext } from './index.ts'

/** A provider left out of the packet, and why: `unavailable`, `empty`, `over-budget`, or `failed: <error>`. */
export interface SkippedProvider {
  providerId: string
  reason: string
}

export interface Packet {
  /** The sections rendered as markdown, in order; empty when none made it. */
  text: string
  /** What made it in, in order, after caps and budget (`estTokens` as counted). */
  sections: ContextSection[]
  /** In priority order. The caller logs the `failed: …` ones (vision §4.4). */
  skipped: SkippedProvider[]
}

/** Tokens a text costs, estimated: four characters a token, rounded up. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4)

/** Below this many tokens left, a section is left out rather than cut to a stub. */
export const MIN_SECTION_TOKENS = 32

const render = (s: ContextSection): string => `## ${s.title}\n\n${s.body}${s.freshness ? `\n\n_As of ${s.freshness}._` : ''}`

/** What a section costs: its rendered text, or what the provider said if that is more. */
const cost = (s: ContextSection): number => Math.max(s.estTokens, estimateTokens(render(s)))

/** The fence still open at the end of `text` (a CommonMark ``` or ~~~ run), or ''. */
function openFence(text: string): string {
  let open = ''
  for (const line of text.split('\n')) {
    const run = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (!run) continue
    if (!open) open = run
    else if (run[0] === open[0] && run.length >= open.length && line.trim() === run) open = ''
  }
  return open
}

/** The section cut so it costs at most `tokens`, marked as cut; a fence the cut leaves open is closed first. */
function cut(s: ContextSection, tokens: number): ContextSection {
  if (cost(s) <= tokens) return s
  const marker = `\n\n… (cut to fit ${tokens} tokens)`
  let room = Math.max(0, tokens * 4 - (render({ ...s, body: '' }).length + marker.length))
  for (;;) {
    // Never end on half a surrogate pair.
    let body = s.body.slice(0, room).replace(/[\uD800-\uDBFF]$/, '')
    const fence = openFence(body)
    if (fence) body += `${body.endsWith('\n') ? '' : '\n'}${fence}`
    const next = { ...s, body: body + marker, estTokens: 0 }
    const over = estimateTokens(render(next)) - tokens
    if (over <= 0 || room === 0) return { ...next, estTokens: estimateTokens(render(next)) }
    room = Math.max(0, room - over * 4)
  }
}

/** One provider's section, or why there is none. Never throws. */
async function collect(io: IO, p: ContextProvider, ctx: PacketContext): Promise<ContextSection | string> {
  try {
    if (!(await p.isAvailable(io))) return 'unavailable'
    const section = await p.collect(io, ctx)
    return section ? { ...section, providerId: p.id } : 'empty'
  } catch (err) {
    return `failed: ${String(err)}`
  }
}

/** Builds the packet from `providers` within `ctx.totalBudgetTokens`. Providers run concurrently; the result does not depend on their timing. */
export async function buildPacket(io: IO, providers: readonly ContextProvider[], ctx: PacketContext): Promise<Packet> {
  const ordered = [...providers].sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const collected = await Promise.all(ordered.map(p => collect(io, p, ctx)))
  const sections: ContextSection[] = []
  const skipped: SkippedProvider[] = []
  let left = ctx.totalBudgetTokens
  ordered.forEach((p, i) => {
    const got = collected[i] as ContextSection | string
    if (typeof got === 'string') return void skipped.push({ providerId: p.id, reason: got })
    const capped = cut(got, p.maxTokens)
    const fitted = cost(capped) <= left ? capped : left >= MIN_SECTION_TOKENS ? cut(capped, left) : undefined
    // A cut can still cost more than is left (a long title): leave it out, never go past the budget.
    if (!fitted || cost(fitted) > left) return void skipped.push({ providerId: p.id, reason: 'over-budget' })
    sections.push({ ...fitted, estTokens: cost(fitted) })
    left -= cost(fitted)
  })
  return { text: sections.map(render).join('\n\n'), sections, skipped }
}
