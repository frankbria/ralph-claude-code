// Ralph's side of the packet builder (vision §4.4): build it, and log each
// provider that failed to `.ralph/events.jsonl` (`provider-failed`).
import { buildPacket, type ContextProvider, type IO, type Packet, type PacketContext } from '../../context-packet/src/index.ts'
import { appendEvent } from './store.ts'

/** The packet for `ctx`; a failing provider is skipped and logged under `key`, never fatal (a lost log line neither). */
export async function collectPacket(io: IO, key: string, providers: readonly ContextProvider[], ctx: PacketContext): Promise<Packet> {
  const packet = await buildPacket(io, providers, ctx)
  for (const { providerId, reason } of packet.skipped) {
    if (reason.startsWith('failed: ')) await appendEvent(io, { event: 'provider-failed', key, provider: providerId, reason: reason.slice(8) }).catch(() => undefined)
  }
  return packet
}
