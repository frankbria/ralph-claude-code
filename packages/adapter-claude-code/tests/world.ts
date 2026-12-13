// The engine beneath the plugin in harness tests: an in-memory file system
// (with $.fs's version contract) and fixed session facts.
import type { CommandRunInput, On } from 'claude-code'
import { mock, type Engine, type MockClock } from 'claude-code/testing'

export const files = new Map<string, { text: string; version: number }>()
let nextVersion = 1
export const session = { id: 's1' }
/** Commands the plugin registered, in order. */
export const registered: string[] = []
/** Slash commands that reached the engine beneath the plugin (`name args`). */
export const ran: string[] = []
/** Switches a test flips: `refuse` names a command the engine then refuses. */
export const engine: { refuse?: string; readOnly?: boolean; readOnlyPath?: string; /** What a read of .ralph/handoff.md answers instead (another session's write). */ handoffSeenAs?: string } = {}
/** Every file the plugin read, in order (paths as seeded). */
export const reads: string[] = []
/** The status line the plugin pinned last (undefined: none). */
export const statusLines: (string | undefined)[] = []
/** Context use as `$.session.usage()` answers it; a test moves it. */
export const context: { tokens?: number; window: number } = { tokens: 212_000, window: 1_000_000 }
/** Toasts the plugin raised. */
export const toasts: string[] = []
/** The session's subagents as `$.agent.list()` answers them (only `status` is read). */
export const agents: { id: string; status: string }[] = []
/** What `git status` answers; a test sets `throws` to make the engine refuse the process. */
export const git: { exitCode: number; stdout: string; stderr: string; throws?: string } = { exitCode: 0, stdout: '', stderr: '' }
/** What the native /goal's Stop hook answers beneath Ralph: `block` = not met yet, keep going. */
export const nativeStop: { block?: string } = {}
/** Prompts the plugin submitted. */
export const submitted: string[] = []
/** The repository the progress fingerprint reads: HEAD, `git diff --cached` (`diff`), untracked and modified files by content. */
/** The folder each `git hash-object` ran in. */
export const hashCwds: (string | undefined)[] = []
export const repo: { head: string; diff: string; untracked: Record<string, string>; modified: Record<string, string> } = { head: 'c0ffee', diff: '', untracked: {}, modified: {} }
/** Processes the plugin ran (argv joined). */
export const processes: string[] = []
/** Each compaction as the engine ran it: the trigger and the conversation it became. */
export const compactions: { trigger: string; messages: { role: string; text: string }[]; handoffBefore?: string }[] = []
/** What each classic.SessionStart answered (the plugin's additionalContext for the model), in order. */
export const starts: { source: string; additionalContext?: string[] }[] = []
/** What `$.session.version()` answers. */
export const version = { version: '2.1.333 (Claude Code)', base: '2.1.333' as string | undefined }
/** What `$.model.fork` answers (`reason`: it can't), and the prompts it was given. */
export const fork: { text: string; reason?: string; prompts: string[] } = { text: '', prompts: [] }

// The engine hands fs hooks absolute paths; tests name files from the repo root.
const rel = (path: string): string =>
  path.includes('/.ralph/') ? path.slice(path.lastIndexOf('/.ralph/') + 1) : ([...files.keys()].find(key => !key.startsWith('/') && path.endsWith(`/${key}`)) ?? path)

// The test's engine, so /compact can raise session.compact through the plugin as Claude Code does.
let engineOf: Engine | undefined
let clears = 0

export function world(on: On, seed: Record<string, string> = {}, $?: Engine): MockClock {
  engineOf = $
  files.clear()
  session.id = 's1'
  registered.length = 0
  ran.length = 0
  toasts.length = 0
  statusLines.length = 0
  reads.length = 0
  context.tokens = 212_000
  context.window = 1_000_000
  engine.refuse = undefined
  agents.length = 0
  processes.length = 0
  compactions.length = 0
  nativeStop.block = undefined
  submitted.length = 0
  starts.length = 0
  clears = 0
  Object.assign(version, { version: '2.1.333 (Claude Code)', base: '2.1.333' })
  Object.assign(fork, { text: '## 2. Done so far\nwork done', reason: undefined, prompts: [] })
  Object.assign(git, { exitCode: 0, stdout: '## main\n', stderr: '', throws: undefined })
  Object.assign(repo, { head: 'c0ffee', diff: '', untracked: {}, modified: {} })
  hashCwds.length = 0
  engine.readOnly = undefined
  engine.readOnlyPath = undefined
  engine.handoffSeenAs = undefined
  for (const [path, text] of Object.entries(seed)) files.set(path, { text, version: nextVersion++ })
  mock.store(on)
  on('fs.exists', (_, e) => ({ value: files.has(rel(e.path)) }))
  on('fs.stat', (_, e) => {
    // A repository file the progress fingerprint looks at (content: LINK:<target>, BROKEN = dangling link, UNREADABLE:<n>).
    if (e.path.startsWith('/r/')) {
      const content = { ...repo.untracked, ...repo.modified }[e.path.slice(3)]
      if (content === undefined) throw new Error(`ENOENT: ${e.path}`)
      if (content === 'BROKEN') return { value: { size: 0, kind: 'other', mtimeMs: 0, isLink: true, version: 1 } }
      if (content.startsWith('LINK:')) return { value: { size: 1, kind: 'file', mtimeMs: 0, isLink: true, version: 1, ...(e.resolve ? { realPath: `/r/${content.slice(5)}` } : {}) } }
      const size = content.startsWith('UNREADABLE:') ? Number(content.slice(11)) : content.length
      return { value: { size, kind: 'file', mtimeMs: 0, isLink: false, version: 1 } }
    }
    const f = files.get(rel(e.path))
    // Resolving the project folder itself, or a seeded file (text OUTSIDE:<path>: a link out of the project).
    if (!f && e.resolve && !/\.[a-z]+$/.test(e.path)) return { value: { size: 0, kind: 'directory', mtimeMs: 0, isLink: false, version: 1, realPath: e.path } }
    if (!f) throw new Error(`ENOENT: ${e.path}`)
    if (e.resolve && f.text.startsWith('UNRESOLVABLE')) throw new Error(`ELOOP: ${e.path}`)
    const out = f.text.startsWith('OUTSIDE:') ? f.text.slice(8) : undefined
    return { value: { size: f.text.length, kind: 'file', mtimeMs: 0, isLink: out !== undefined, version: f.version, ...(e.resolve ? { realPath: out ?? e.path } : {}) } }
  })
  on('fs.read', (_, e) => {
    reads.push(rel(e.path))
    if (engine.handoffSeenAs !== undefined && rel(e.path) === '.ralph/handoff.md') return { value: engine.handoffSeenAs }
    const f = files.get(rel(e.path))
    if (!f) throw new Error(`ENOENT: ${e.path}`)
    // Ranged reads as $.fs does them (the test texts are ASCII, so chars = bytes).
    const offset = e.offset ?? 0
    return { value: f.text.slice(offset, e.length === undefined ? undefined : offset + e.length) }
  })
  on('fs.write', (_, e) => {
    if (engine.readOnly || engine.readOnlyPath === rel(e.path)) throw new Error('EROFS: read-only file system')
    const current = files.get(rel(e.path))?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== current) return { value: { isSet: false, version: current } }
    const version = nextVersion++
    files.set(rel(e.path), { text: e.text, version })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version } }
  })
  on('session.id', () => {
    // A test sets the id to 'unavailable' to make the engine refuse it.
    if (session.id === 'unavailable') throw new Error('no session yet')
    return { value: session.id }
  })
  on('command.register', (_, e) => (registered.push(e.name), { value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.run', async (_, e) => {
    if (engine.refuse === e.command) throw new Error('a turn is running')
    ran.push(`${e.command} ${e.args}`.trim())
    if (e.command === 'compact') {
      if (!engineOf) throw new Error('world: pass $ to compact')
      const handoffBefore = files.get('.ralph/handoff.md')?.text
      const result = await engineOf.session.compact({ trigger: 'manual', messages: [] })
      compactions.push({ trigger: 'manual', messages: (result.messages ?? []).map(m => ({ role: m.role, text: m.text })), handoffBefore })
      context.tokens = undefined // unknown until the next request (M0 U5)
    }
    if (e.command === 'clear') {
      // As live on 2.1.337: the old session ends and the new one starts before the command returns.
      if (!engineOf) throw new Error('world: pass $ to clear')
      const from = session.id
      await engineOf.session.end({ reason: 'clear', sessionId: from, resume: { id: from } })
      session.id = `${from.split('~')[0]}~${++clears}`
      const r = await engineOf.classic.SessionStart({ source: 'clear', session_id: session.id, transcript_path: transcriptOf(session.id) })
      starts.push({ source: 'clear', additionalContext: r.additionalContext })
      context.tokens = 20_000
    }
    return { text: '' }
  })
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  on('session.info', () => ({ value: { transcriptPath: transcriptOf(session.id) } }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('classic.Stop', () => (nativeStop.block ? { block: nativeStop.block, stopReason: nativeStop.block } : {}))
  on('prompt.submit', (_, e) => (submitted.push(e.text), { text: e.text }))
  on('ui.status', (_, e) => (statusLines.push(e.text), { value: undefined }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { ...context }, rateLimits: [] } }))
  on('turn.complete', () => ({ text: '' }))
  // Only `status` is read; the rest of AgentInfo stays out.
  // Core's own compaction: a summary, unless a plugin above answers.
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'core summary', toolUses: [] }] }))
  on('session.version', () => ({ value: { ...version, builtAt: '' } as never }))
  on('agent.list', () => ({ value: agents.map(a => ({ ...a, description: '', type: 'general-purpose', kind: 'local_agent' })) as never }))
  on('model.fork', (_, e) => {
    fork.prompts.push(e.prompt)
    const usage = { input_tokens: 1, output_tokens: 1 }
    return { value: (fork.reason ? { isAnswered: false, reason: fork.reason } : { isAnswered: true, text: fork.text, usage }) as never }
  })
  on('process.run', (_, e) => {
    processes.push(e.argv.join(' '))
    if (git.throws) throw new Error(git.throws)
    const content = { ...repo.untracked, ...repo.modified }
    // `git -C <root>/<sub> rev-parse HEAD` on a submodule (content `SUB:<commit>`): its commit.
    if (e.argv.includes('-C')) {
      const sub = content[(e.argv[e.argv.indexOf('-C') + 1] ?? '').replace(/^\/r\//, '')]
      // `SUB:<commit>:dirty`: the submodule has edits of its own.
      if (e.argv.includes('status')) return { value: { exitCode: 0, stdout: sub?.endsWith(':dirty') ? ' M f\0' : '', stderr: '' } as never }
      return { value: { exitCode: sub?.startsWith('SUB:') ? 0 : 1, stdout: sub?.startsWith('SUB:') ? `${sub.slice(4).replace(/:dirty$/, '')}\n` : '', stderr: '' } as never }
    }
    const stdout = e.argv.includes('--show-toplevel')
      ? '/r\n'
      : e.argv.includes('--is-inside-work-tree')
        ? 'true\n'
      : e.argv.includes('log')
        ? `${repo.head} the last commit\n`
      : e.argv.includes('rev-parse')
        ? `${repo.head}\n`
      : e.argv.includes('diff')
        ? repo.diff
        : e.argv.includes('status') && e.argv.includes('-z')
          ? [...Object.keys(repo.untracked).map(p => `?? ${p}\0`), ...Object.keys(repo.modified).map(p => ` M ${p}\0`)].join('')
          : e.argv.includes('hash-object')
            ? hashInput(e.argv, e.init?.stdin).map(p => `h(${followed(p)})\n`).join('')
            : git.stdout
    const unborn = e.argv.includes('HEAD') && e.argv.includes('rev-parse') && repo.head === ''
    // A path whose content is BROKEN (a dangling symlink) or SUB:<commit> (a submodule's folder) fails hash-object.
    // --stdin-paths unquotes a leading `"` (another file, or none): fail like a missing one.
    const broken = e.argv.includes('hash-object') && hashInput(e.argv, e.init?.stdin).some(p => content[p] === undefined || content[p] === 'BROKEN' || content[p]?.startsWith('SUB:') || content[p]?.startsWith('UNREADABLE:') || (e.argv.includes('--stdin-paths') && p.startsWith('"')))
    if (e.argv.includes('hash-object')) hashCwds.push(e.init?.cwd)
    return { value: { exitCode: unborn || broken ? 1 : git.exitCode, stdout: unborn ? '' : stdout, stderr: git.stderr } as never }
  })
  return mock.clock(on)
}

/** The paths a `git hash-object` names: one per stdin line with --stdin-paths, else after `--`. */
function hashInput(argv: readonly string[], stdin: string | undefined): string[] {
  return argv.includes('--stdin-paths') ? (stdin ?? '').split('\n').filter(Boolean) : argv.slice(argv.indexOf('--') + 1)
}

/** What hash-object reads for a path: a link's target's content (it follows links). */
function followed(p: string): string | undefined {
  const content = { ...repo.untracked, ...repo.modified }
  const c = content[p]
  return c?.startsWith('LINK:') ? content[c.slice(5)] : c
}

/** The Stop event at the end of a main-thread response (the native /goal judges here). */
export const stopEvent = { session_id: 's1', transcript_path: '/t/s1.jsonl', cwd: '/r', stop_hook_active: true, last_assistant_message: '' } as never

/** A main-thread turn ending cleanly. */
export const turnEnd = { answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

/** Where a session's transcript lives in the test world. */
export const transcriptOf = (id: string) => `/t/${id}.jsonl`

/** A transcript line as the native /goal writes it (Claude Code 2.1.333). */
export const goalStatus = (condition: string, status: { met: boolean; sentinel?: boolean }) =>
  JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', condition, ...status } })

/** The session's goal.json, parsed; the events logged so far. */
export const goals = () => JSON.parse(files.get('.ralph/goal.json')?.text ?? '{"goals":{}}').goals as Record<string, { condition: string; state: string; sessionId: string }>
export const events = () =>
  (files.get('.ralph/events.jsonl')?.text ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { event: string; key?: string; during?: string })

export const ralph = (args: string): CommandRunInput => slash('ralph', args)

/** A slash command as the person types it. */
export const slash = (command: string, args = ''): CommandRunInput => ({
  command,
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
})

/** One main-thread response ending, as the engine raises it: Stop, then turn.complete. */
export async function endTurn($: Engine): Promise<void> {
  await $.classic.Stop(stopEvent)
  await $.turn.complete(turnEnd)
}
