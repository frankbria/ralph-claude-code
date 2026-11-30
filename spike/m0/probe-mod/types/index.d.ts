export type ProbeNonce = string

declare module 'claude-code' {
  interface PluginState {
    'ralph-probe': { nonce: ProbeNonce }
  }
}
