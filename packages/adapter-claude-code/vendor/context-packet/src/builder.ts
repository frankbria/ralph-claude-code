// The packet builder (vision §4.4): deterministic given its providers'
// outputs. Collect (a failing provider is skipped, never fatal), sort by
// priority, apply each provider's cap, then the total budget, then render.
// No host APIs: everything outside goes through the injected IO.
import type { ContextProvider, ContextSection, IO, PacketContext } from './index.ts'

/** A provider left out of the packet, and why: `unavailable`, `empty`, `over-cap` (can't be cut to its own `maxTokens`), `over-budget`, or `failed: <error>`. */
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
  for (const line of text.split(/\r\n?|\n/)) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const run = m?.[1]
    // A backtick fence's info string has no backtick (```x``` is inline code, not a fence).
    if (!run || (!open && run[0] === '`' && m[2]?.includes('`'))) continue
    if (!open) open = run
    else if (run[0] === open[0] && run.length >= open.length && line.trim() === run) open = ''
  }
  return open
}

/** A cap or budget as a whole number of tokens; one that isn't a number (NaN, negative) allows nothing. */
const tokensOf = (n: number): number => (n >= 0 ? Math.floor(n) : 0)

/** A thrown value as text; one with no string form (String() throws) still gets a reason. */
function describe(err: unknown): string {
  try {
    return String(err)
  } catch {
    return '(an error with no description)'
  }
}

/** The section cut so it costs at most `tokens`, marked as cut; a fence the cut leaves open is closed first. */
function cut(s: ContextSection, tokens: number): ContextSection {
  if (cost(s) <= tokens) return s
  // A provider that counts more tokens than chars/4 (dense text) keeps that ratio for what is left of it.
  const density = Math.max(1, s.estTokens / Math.max(1, estimateTokens(render(s))))
  const costOf = (x: ContextSection) => Math.ceil(estimateTokens(render(x)) * density)
  const marker = `\n\n… (cut to fit ${tokens} tokens)`
  let room = Math.max(0, Math.floor((tokens * 4) / density) - (render({ ...s, body: '' }).length + marker.length))
  for (;;) {
    // Never end on half a surrogate pair.
    let body = s.body.slice(0, room).replace(/[\uD800-\uDBFF]$/, '')
    const fence = openFence(body)
    if (fence) body += `${body.endsWith('\n') ? '' : '\n'}${fence}`
    const next = { ...s, body: body + marker, estTokens: 0 }
    const over = costOf(next) - tokens
    if (over <= 0 || room === 0) return { ...next, estTokens: costOf(next) }
    room = Math.max(0, room - Math.max(1, Math.ceil((over * 4) / density)))
  }
}

/** One provider's section with its cap, or why there is none. Never throws, whatever the provider's getters do. */
async function collect(io: IO, p: ContextProvider, id: string, ctx: PacketContext): Promise<{ section: ContextSection; cap: number } | string> {
  try {
    const cap = tokensOf(p.maxTokens)
    if (!(await p.isAvailable(io))) return 'unavailable'
    const section = await p.collect(io, ctx)
    if (!section) return 'empty'
    // Read field by field (a class's getters survive), as text; an estimate that isn't a number (NaN, negative) is ignored.
    const { title, body, estTokens, freshness } = section
    return { cap, section: { providerId: id, title: String(title), body: String(body), estTokens: estTokens >= 0 ? estTokens : 0, ...(freshness ? { freshness: String(freshness) } : {}) } }
  } catch (err) {
    return `failed: ${describe(err)}`
  }
}

/** Builds the packet from `providers` within `ctx.totalBudgetTokens`. Providers run concurrently; the result does not depend on their timing. */
export async function buildPacket(io: IO, providers: readonly ContextProvider[], ctx: PacketContext): Promise<Packet> {
  // Read once, field by field (class getters work), before any provider runs: none can change the budget or another's view.
  const budget = tokensOf(ctx.totalBudgetTokens)
  const { goal, sessionId, repoRoot } = ctx
  const view = (): PacketContext => ({ goal: { condition: goal.condition, state: goal.state }, sessionId, repoRoot, totalBudgetTokens: budget })
  // Each provider's id and priority, read once; a getter that throws makes that provider a failed one (filed by its position).
  const metas = providers.map((p, n) => {
    try {
      const priority = Number(p.priority)
      return { p, id: String(p.id), priority: Number.isNaN(priority) ? Number.POSITIVE_INFINITY : priority } // NaN would make the sort order depend on the input order
    } catch (err) {
      return { p, id: `provider ${n}`, priority: Number.POSITIVE_INFINITY, failed: `failed: ${describe(err)}` }
    }
  })
  const ordered = metas.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const collected = await Promise.all(ordered.map(m => ('failed' in m ? m.failed : collect(io, m.p, m.id, view()))))
  const sections: ContextSection[] = []
  const skipped: SkippedProvider[] = []
  let left = budget
  ordered.forEach(({ id }, i) => {
    const got = collected[i] as Awaited<ReturnType<typeof collect>>
    if (typeof got === 'string') return void skipped.push({ providerId: id, reason: got })
    const { section, cap } = got
    const capped = cut(section, cap)
    // A cut can still cost more than asked (a long title): such a section is left out, never let past a limit.
    if (cost(capped) > cap) return void skipped.push({ providerId: id, reason: 'over-cap' })
    // The blank line joining it to the one before costs a token (2 chars), so the packet text stays in budget.
    const room = left - (sections.length > 0 ? 1 : 0)
    const fitted = cost(capped) <= room ? capped : room >= MIN_SECTION_TOKENS ? cut(capped, room) : undefined
    if (!fitted || cost(fitted) > room) return void skipped.push({ providerId: id, reason: 'over-budget' })
    sections.push({ ...fitted, estTokens: cost(fitted) })
    left = room - cost(fitted)
  })
  return { text: sections.map(render).join('\n\n'), sections, skipped }
}
