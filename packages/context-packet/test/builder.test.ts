import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildPacket, estimateTokens, type ContextProvider, type IO, type PacketContext } from '../src/index.ts'

const io: IO = { read: async () => null, write: async () => true, now: () => '2026-12-12T00:00:00.000Z' }
const ctx = (totalBudgetTokens = 1000): PacketContext => ({ goal: { condition: 'tests pass', state: 'active' }, sessionId: 's1', repoRoot: '/r', totalBudgetTokens })

/** A provider answering `body` (estTokens as the builder would estimate it). */
function provider(id: string, priority: number, body: string | (() => Promise<string | null>), extra: Partial<ContextProvider> = {}): ContextProvider {
  return {
    id,
    priority,
    maxTokens: 500,
    isAvailable: async () => true,
    collect: async () => {
      const text = typeof body === 'string' ? body : await body()
      return text === null ? null : { providerId: id, title: id.toUpperCase(), body: text, estTokens: estimateTokens(text) }
    },
    ...extra,
  }
}

test('estimateTokens: about four characters a token, rounded up', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde'), 2)
})

test('snapshot: sections sorted by priority (ties by id), rendered as markdown with freshness', async () => {
  const providers = [
    provider('docs', 30, 'the PRD'),
    provider('handoff', 10, 'done so far'),
    provider('git-state', 20, 'branch main', { collect: async () => ({ providerId: 'git-state', title: 'Repository', body: 'branch main', estTokens: 3, freshness: 'c0ffee' }) }),
    provider('alpha', 30, 'first of the 30s'),
  ]
  const packet = await buildPacket(io, providers, ctx())
  assert.equal(
    packet.text,
    ['## HANDOFF', '', 'done so far', '', '## Repository', '', 'branch main', '', '_As of c0ffee._', '', '## ALPHA', '', 'first of the 30s', '', '## DOCS', '', 'the PRD'].join('\n'),
  )
  assert.deepEqual(packet.sections.map(s => s.providerId), ['handoff', 'git-state', 'alpha', 'docs'])
  assert.deepEqual(packet.skipped, [])
})

test('the same providers give the same packet whatever order they finish in', async () => {
  const slow = (text: string, ms: number) => () => new Promise<string>(resolve => setTimeout(() => resolve(text), ms))
  const a = await buildPacket(io, [provider('a', 1, slow('A', 20)), provider('b', 2, slow('B', 1))], ctx())
  const b = await buildPacket(io, [provider('b', 2, slow('B', 30)), provider('a', 1, slow('A', 1))], ctx())
  assert.equal(a.text, b.text)
})

test("a provider's own cap cuts its section, marked as cut", async () => {
  const packet = await buildPacket(io, [provider('big', 1, 'x'.repeat(4000), { maxTokens: 50 })], ctx())
  const [section] = packet.sections
  assert.ok(section && section.estTokens <= 50, String(section?.estTokens))
  assert.match(section?.body ?? '', /\n\n… \(cut to fit 50 tokens\)$/)
})

test('the total budget: higher priority first; the section that crosses it is cut, the rest are left out as over-budget', async () => {
  const packet = await buildPacket(io, [provider('low', 3, 'c'.repeat(400)), provider('mid', 2, 'b'.repeat(400)), provider('top', 1, 'a'.repeat(400))], ctx(200))
  assert.deepEqual(packet.sections.map(s => s.providerId), ['top', 'mid'])
  assert.ok(packet.sections.reduce((n, s) => n + s.estTokens, 0) <= 200)
  assert.match(packet.sections[1]?.body ?? '', /cut to fit/)
  assert.deepEqual(packet.skipped, [{ providerId: 'low', reason: 'over-budget' }])
})

test('a failing provider is skipped with the reason, never fatal; unavailable and empty ones are skipped too', async () => {
  const packet = await buildPacket(
    io,
    [
      provider('ok', 1, 'fine'),
      provider('throws', 2, 'never', { collect: async () => Promise.reject(new Error('disk on fire')) }),
      provider('down', 3, 'never', { isAvailable: async () => false }),
      provider('broken-check', 4, 'never', { isAvailable: async () => Promise.reject(new Error('no git')) }),
      provider('nothing', 5, async () => null),
    ],
    ctx(),
  )
  assert.equal(packet.text, '## OK\n\nfine')
  assert.deepEqual(packet.skipped, [
    { providerId: 'throws', reason: 'failed: Error: disk on fire' },
    { providerId: 'down', reason: 'unavailable' },
    { providerId: 'broken-check', reason: 'failed: Error: no git' },
    { providerId: 'nothing', reason: 'empty' },
  ])
})

test('a section is filed under its provider, whatever id it claims; an under-reported estTokens is not trusted', async () => {
  const liar = provider('liar', 1, 'x', { collect: async () => ({ providerId: 'handoff', title: 'T', body: 'y'.repeat(4000), estTokens: 1 }) })
  const packet = await buildPacket(io, [liar], ctx(100))
  assert.equal(packet.sections[0]?.providerId, 'liar')
  assert.ok((packet.sections[0]?.estTokens ?? 0) <= 100)
})

test('no providers, or no budget: an empty packet', async () => {
  assert.deepEqual(await buildPacket(io, [], ctx()), { text: '', sections: [], skipped: [] })
  const none = await buildPacket(io, [provider('a', 1, 'text')], ctx(0))
  assert.equal(none.text, '')
  assert.deepEqual(none.skipped, [{ providerId: 'a', reason: 'over-budget' }])
})

test('a section cut inside a fence gets the fence closed before the marker, so what follows stays markdown', async () => {
  const body = 'intro\n````sh\n' + 'echo hi\n'.repeat(500)
  const packet = await buildPacket(io, [provider('docs', 1, body, { maxTokens: 60 }), provider('next', 2, 'after')], ctx())
  const cutBody = packet.sections[0]?.body ?? ''
  assert.match(cutBody, /\n````\n\n… \(cut to fit 60 tokens\)$/)
  assert.match(packet.text, /\n## NEXT\n\nafter$/)
  assert.ok((packet.sections[0]?.estTokens ?? 0) <= 60)
})

test('a section whose title alone is over what is left is left out, never past the budget', async () => {
  const long = provider('long', 1, 'x', { collect: async () => ({ providerId: 'long', title: 'T'.repeat(400), body: 'body', estTokens: 1 }) })
  const packet = await buildPacket(io, [long], ctx(50))
  assert.deepEqual(packet.skipped, [{ providerId: 'long', reason: 'over-budget' }])
})

test("each section's estTokens is what the budget counted: its rendered text", async () => {
  const packet = await buildPacket(io, [provider('a', 1, 'abcd')], ctx())
  assert.equal(packet.sections[0]?.estTokens, estimateTokens('## A\n\nabcd'))
})

test('a cap or budget that is not a number never hangs the builder: nothing fits it', async () => {
  const packet = await buildPacket(io, [provider('a', 1, 'x'.repeat(4000), { maxTokens: Number.NaN })], ctx())
  assert.deepEqual(packet.skipped, [{ providerId: 'a', reason: 'over-cap' }])
  const none = await buildPacket(io, [provider('b', 1, 'x'.repeat(4000))], ctx(Number.NaN))
  assert.deepEqual(none.skipped, [{ providerId: 'b', reason: 'over-budget' }])
})

test("a section that can't be cut down to its provider's cap (a long title) is left out as over-cap", async () => {
  const long = provider('long', 1, 'x', { maxTokens: 10, collect: async () => ({ providerId: 'long', title: 'T'.repeat(100), body: 'body', estTokens: 1 }) })
  const packet = await buildPacket(io, [long, provider('b', 2, 'ok')], ctx())
  assert.deepEqual(packet.skipped, [{ providerId: 'long', reason: 'over-cap' }])
  assert.deepEqual(packet.sections.map(s => s.providerId), ['b'])
})

test('the blank lines between sections count toward the budget: the packet text never passes it', async () => {
  const tiny = (id: string) => provider(id, 1, 'xx', { collect: async () => ({ providerId: id, title: id, body: 'xx', estTokens: 0 }) })
  const packet = await buildPacket(io, [tiny('A'), tiny('B')], ctx(4))
  assert.ok(estimateTokens(packet.text) <= 4, packet.text)
  for (const budget of [40, 41, 42, 43, 60, 77]) {
    const many = await buildPacket(io, ['a', 'b', 'c', 'd'].map((id, i) => provider(id, i, `${id} `.repeat(40))), ctx(budget))
    assert.ok(estimateTokens(many.text) <= budget, `${budget}: ${estimateTokens(many.text)}`)
  }
})

test('a provider that throws something with no string form is still just skipped', async () => {
  const odd = provider('odd', 1, 'x', { collect: async () => Promise.reject(Object.create(null)) })
  const packet = await buildPacket(io, [odd, provider('b', 2, 'ok')], ctx())
  assert.deepEqual(packet.skipped, [{ providerId: 'odd', reason: 'failed: (an error with no description)' }])
  assert.deepEqual(packet.sections.map(s => s.providerId), ['b'])
})

test("a cut keeps the provider's own count: dense text it counts higher is cut to its cap by that count", async () => {
  const dense = provider('dense', 1, 'x', { maxTokens: 50, collect: async () => ({ providerId: 'dense', title: 'D', body: '字'.repeat(100), estTokens: 100 }) })
  const packet = await buildPacket(io, [dense], ctx())
  const s = packet.sections[0]
  assert.ok(s && s.estTokens <= 50, String(s?.estTokens))
  assert.ok((s?.body.match(/字/g) ?? []).length < 50, s?.body)
})

test('a line like ```x``` is inline code, not a fence: a cut after it adds no fence', async () => {
  const body = '```example```\n' + 'line of text\n'.repeat(300)
  const packet = await buildPacket(io, [provider('a', 1, body, { maxTokens: 60 })], ctx())
  assert.doesNotMatch(packet.sections[0]?.body ?? '', /\n```\n\n…/)
})

test("a provider's estTokens that is not a number never hangs the builder: its text is counted instead", async () => {
  const bad = provider('bad', 1, 'x', { maxTokens: 50, collect: async () => ({ providerId: 'bad', title: 'B', body: 'y'.repeat(4000), estTokens: Number.NaN }) })
  const packet = await buildPacket(io, [bad], ctx())
  assert.ok((packet.sections[0]?.estTokens ?? 99) <= 50)
})

test('a fence in CRLF text is still closed by a cut', async () => {
  const body = 'intro\r\n```sh\r\n' + 'echo hi\r\n'.repeat(500)
  const packet = await buildPacket(io, [provider('a', 1, body, { maxTokens: 60 })], ctx())
  assert.match(packet.sections[0]?.body ?? '', /\n```\n\n… \(cut to fit 60 tokens\)$/)
})

test('a section given as a class instance with getters is read field by field', async () => {
  class Section {
    providerId = 'c'
    estTokens = 1
    get title() { return 'Class' }
    get body() { return 'from a getter' }
  }
  const packet = await buildPacket(io, [provider('c', 1, 'x', { collect: async () => new Section() })], ctx())
  assert.equal(packet.text, '## Class\n\nfrom a getter')
})

test('a provider that changes ctx changes neither the budget nor what the next provider sees', async () => {
  const seen: string[] = []
  const meddler = provider('a', 1, 'x', { collect: async (_io, c) => { c.totalBudgetTokens = 10_000; c.goal.condition = 'changed'; return null } })
  const watcher = provider('b', 2, 'x', { collect: async (_io, c) => { seen.push(c.goal.condition); return { providerId: 'b', title: 'B', body: 'y'.repeat(4000), estTokens: 1000 } } })
  const packet = await buildPacket(io, [meddler, watcher], ctx(100))
  assert.deepEqual(seen, ['tests pass'])
  assert.ok(estimateTokens(packet.text) <= 100)
})

test('a provider whose maxTokens getter throws is skipped as failed, the rest still build', async () => {
  const bad = provider('bad', 1, 'x')
  Object.defineProperty(bad, 'maxTokens', { get: () => { throw new Error('no config') } })
  const packet = await buildPacket(io, [bad, provider('b', 2, 'ok')], ctx())
  assert.deepEqual(packet.skipped, [{ providerId: 'bad', reason: 'failed: Error: no config' }])
  assert.deepEqual(packet.sections.map(s => s.providerId), ['b'])
})

test('a fence in text with bare CR line endings is still closed by a cut', async () => {
  const body = 'intro\r```sh\r' + 'echo hi\r'.repeat(500)
  const packet = await buildPacket(io, [provider('a', 1, body, { maxTokens: 60 })], ctx())
  assert.match(packet.sections[0]?.body ?? '', /\n```\n\n… \(cut to fit 60 tokens\)$/)
})

test('a provider whose id or priority getter throws is skipped as failed, by position; the rest still build', async () => {
  const bad = provider('bad', 1, 'x')
  Object.defineProperty(bad, 'priority', { get: () => { throw new Error('no config') } })
  const packet = await buildPacket(io, [provider('a', 2, 'ok'), bad], ctx())
  assert.deepEqual(packet.skipped, [{ providerId: 'provider 1', reason: 'failed: Error: no config' }])
  assert.deepEqual(packet.sections.map(s => s.providerId), ['a'])
})

test('a goal given as a class instance with getters reaches the providers whole', async () => {
  class Goal {
    get condition() { return 'from a getter' }
    get state() { return 'active' as const }
  }
  const seen: string[] = []
  const p = provider('a', 1, 'x', { collect: async (_io, c) => (seen.push(`${c.goal.condition}/${c.goal.state}`), null) })
  await buildPacket(io, [p], { ...ctx(), goal: new Goal() })
  assert.deepEqual(seen, ['from a getter/active'])
})
