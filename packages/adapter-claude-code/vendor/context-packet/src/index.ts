// The context-packet contract (vision §4.4), shared with CodeFRAME: the
// types, and the packet builder (./builder.ts). No host APIs, so any host can
// import it. Any change here or in the builder is a `contract-change`
// (vision §10).

/** A file's text and the version it stands at. */
export interface FileVersion {
  text: string
  /**
   * Opaque: hand it back as `ifVersion`, never order or count by it. A whole
   * number above 0, meaningful only to the IO that returned it.
   */
  version: number
}

/**
 * Everything Ralph's core does outside its own memory goes through this.
 * The Claude Code mod implements it with `$.fs`; a CLI or a test with Node or
 * an in-memory fake. Paths are relative to the project directory: the
 * directory the session or command runs in, where `.ralph/` lives.
 */
export interface IO {
  /** The file's text and version, or null when it is absent. */
  read(path: string): Promise<FileVersion | null>
  /**
   * Writes the whole file, creating its directories. With `ifVersion` it
   * writes only while the file stands at that version (0: only while absent)
   * and resolves false on a miss, having written nothing.
   */
  write(path: string, text: string, options?: { ifVersion?: number }): Promise<boolean>
  /** The current time, ISO-8601. */
  now(): string
}

/** Where a goal stands. `met` and `cleared` are final. */
export type GoalStatus = 'active' | 'paused' | 'met' | 'cleared'

/** The part of a goal a provider sees. */
export interface GoalState {
  condition: string
  state: GoalStatus
}

export interface PacketContext {
  goal: GoalState
  sessionId: string
  repoRoot: string
  totalBudgetTokens: number
}

export interface ContextSection {
  providerId: string
  title: string
  /** Markdown. */
  body: string
  estTokens: number
  /** What the content reflects, e.g. a commit sha or a timestamp. */
  freshness?: string
}

export interface ContextProvider {
  /** "handoff", "git-state", "docs", "codemap:<tool>", ... */
  id: string
  /** Lower is included first when the budget is tight. */
  priority: number
  /** This provider's own cap. */
  maxTokens: number
  isAvailable(io: IO): Promise<boolean>
  collect(io: IO, ctx: PacketContext): Promise<ContextSection | null>
}

export * from './builder.ts'
