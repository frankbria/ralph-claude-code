import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ContextProvider } from '../../context-packet/src/index.ts'
import { collectPacket, readEvents } from '../src/index.ts'
import { memoryIO } from './memory-io.ts'

const ctx = { goal: { condition: 'tests pass', state: 'active' as const }, sessionId: 's1', repoRoot: '/r', totalBudgetTokens: 1000 }
const ok: ContextProvider = { id: 'ok', priority: 1, maxTokens: 100, isAvailable: async () => true, collect: async () => ({ providerId: 'ok', title: 'OK', body: 'fine', estTokens: 1 }) }
const bad: ContextProvider = { ...ok, id: 'bad', priority: 2, collect: async () => Promise.reject(new Error('no such file')) }
const off: ContextProvider = { ...ok, id: 'off', priority: 3, isAvailable: async () => false }

test('a failing provider is skipped and logged as provider-failed; an unavailable one is not logged', async () => {
  const { io } = memoryIO()
  const packet = await collectPacket(io, 'claude-code:s1', [ok, bad, off], ctx)

  assert.equal(packet.text, '## OK\n\nfine')
  const logged = (await readEvents(io)).filter(e => e.event === 'provider-failed')
  assert.deepEqual(logged.map(e => [e.key, e.provider, e.reason]), [['claude-code:s1', 'bad', 'Error: no such file']])
})

test('a log that cannot be written does not stop the packet', async () => {
  const { io } = memoryIO()
  const readOnly = { ...io, write: async () => Promise.reject(new Error('EROFS')) }
  assert.equal((await collectPacket(readOnly, 'k', [ok, bad], ctx)).text, '## OK\n\nfine')
})
