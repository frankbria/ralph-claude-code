// Ralph's Claude Code adapter: wires engine events to ralph-core, which is
// vendored into ../vendor (a hooks module may import only files inside its
// plugin folder; `npm run vendor` refreshes the copy).
import type { EngineInterface, Register, TurnCompleteInput } from 'claude-code'

import {
  appendEvent,
  boundarySkip,
  guardSkip,
  NO_PROGRESS_ROTATIONS,
  progressFingerprint,
  stalled,
  carryGoalAcrossClear,
  goalFor,
  onGoalCommand,
  claimRearm,
  pauseGoal,
  MIN_CLAUDE_CODE,
  recordRotation,
  resumePrompt,
  rotationPacket,
  versionAtLeast,
  renderHandoff,
  releaseRearm,
  resumeGoal,
  rotationConfig,
  rotationDue,
  rotationSummary,
  sessionKey,
  settleGoal,
  statusLine,
  statusReport,
  TRANSCRIPT_CHUNK,
  type ContextUsage,
  type GitStatus,
  type GoalRecord,
  type NativeGoal,
  handoffPrompt,
  parseHandoff,
  saveHandoff,
  type HandoffNote,
  evidenceOf,
  display,
  HANDOFF_FILE,
  lintGoal,
  packetPreview,
  builtInProviders,
  collectPacket,
  PACKET_BUDGET_TOKENS,
  parseDocsList,
  type SavedHandoff,
  type DocCheck,
} from '../vendor/ralph-core/src/index.ts'
import { buildPacket, type Packet } from '../vendor/context-packet/src/index.ts'
import { engineIO, readNativeGoal } from './io.ts'

const AGENT = 'claude-code'
const USAGE = 'usage: /ralph status | pause | resume | packet | lint-goal [condition]'

// A /clear raises session.end (old id) then classic.SessionStart (new id),
// 11–173 ms apart (M0 U4). The old session's goal, as Ralph and its
// transcript see it, waits here for the start; a module variable survives a
// /clear (U4). One slot: a reload in between, or a second clear before the
// start, loses that re-arm (never re-arms the wrong goal).
let pendingClear: Promise<{ key: string; native: NativeGoal; unwritten: number } | undefined> | undefined

// The packet Ralph's own compaction answers with, set only while Ralph runs
// /compact (ADR 0003: recognised by this flag, never by the trigger).
let packet: string | undefined

// Ralph's own /clear (H3, `rotateBy: clear`), set while it runs: the start
// that follows hands the new session the packet and leaves the re-arm to the
// rotation (inline, no timer), which reads the carried goal back from here.
let clearing: { key: string; packet: string; carried?: GoalRecord } | undefined

// The native goal's unmet verdict, set when Ralph ended a /goal run's turn at
// its check to rotate there; turn.complete hands it back as the next prompt.
let resumeWith: string | undefined

// Sessions whose last rotation attempt failed: Ralph stops ending /goal turns
// to rotate there until a rotation succeeds, so a rotation that keeps failing
// can't end and resume the run (and pay for a fork) at every goal check.
const failedRotation = new Set<string>()

// Loop guards (#418): model responses (Stops) since this process's last
// rotation, per session (absent: none yet, so nothing to wait for), and the
// sessions already told their goal reached maxRotations.
const turnsSince = new Map<string, number>()
// Rotations made whose count could not be written to goal.json (#452): the
// guard adds them to the written count, so maxRotations holds while (and
// after) the write fails. They move with the goal across a /clear.
const unwritten = new Map<string, number>()
const warnedMax = new Set<string>()

// The rotation settings from userConfig, read at each load (a change in /config reloads the module).
let rotation: ReturnType<typeof rotationConfig> = rotationConfig({})
// The files userConfig `docs` lists for a rotated session (#420).
let docs: string[] = []

// Re-arms the native goal in the new session. Run from a timer: $.command.run
// is refused or blocks inside some hooks (ADR 0003, H3 step 4).
async function rearm($: EngineInterface, key: string, condition: string): Promise<void> {
  const io = engineIO($)
  let claimed = false
  try {
    // The timer ran after the hook: another /clear may have moved the session
    // on, a /goal clear, a new goal or a pause come first, or another re-arm
    // got here first. Claiming `needsRearm` (compare-and-swap) settles all of
    // it right before the run: only an active goal still waiting is armed, once.
    if (sessionKey(AGENT, await $.session.id()) !== key) return
    claimed = await claimRearm(io, key, condition)
    if (!claimed) return
    await $.command.run({ command: 'goal', args: condition })
    // The goal is armed now; a lost log line must not read as a failed re-arm.
    await appendEvent(io, { event: 'rearmed', key, condition }).catch(() => undefined)
  } catch (err) {
    // Refused: the goal still needs arming, so /ralph resume can retry it.
    if (claimed) await releaseRearm(io, key, condition).catch(() => undefined)
    $.ui.toast(`ralph: could not re-arm the goal (retry with /ralph resume): ${String(err)}`)
    await appendEvent(io, { event: 'failed', key, during: 'rearm', reason: String(err) }).catch(() => undefined)
  }
}

async function usage($: EngineInterface): Promise<ContextUsage | undefined> {
  try {
    const { context } = await $.session.usage()
    return { tokens: context.tokens, window: context.window }
  } catch {
    return undefined
  }
}

/**
 * The session's goal, brought in line with what the transcript says (met or
 * cleared natively). `maxBytes` bounds how far back the transcript is read.
 */
async function settledGoal($: EngineInterface, key: string, maxBytes?: number) {
  const io = engineIO($)
  const goal = await goalFor(io, key)
  if (goal?.state !== 'active' && goal?.state !== 'paused') return goal
  return settleGoal(io, key, await readNativeGoal($, maxBytes))
}

// The status line: `ralph: goal active · ctx 212K/1M · rotation 3` (the engine
// adds `ralph: `). It keeps showing a met or cleared goal until a new /goal;
// a session with no goal on record has none.
async function refreshStatus($: EngineInterface, key: string, goal?: GoalRecord) {
  $.ui.status(statusLine(goal ?? (await goalFor(engineIO($), key)), await usage($)))
}

// Read-only git, with the repository's own fsmonitor hook off and no optional index refresh (no index.lock to collide with the agent's own git): Ralph runs git unasked, at a turn's end.
const GIT = ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false']

// `git status` at the boundary, for the handoff: read-only, the one process Ralph runs (vision §8).
async function gitStatus($: EngineInterface): Promise<GitStatus> {
  try {
    const r = await $.process.run([...GIT, 'status', '--porcelain=v1', '--branch'], { timeoutMs: 10_000 })
    return r.exitCode === 0 ? { output: r.stdout } : { error: r.stderr.trim().split('\n')[0] || `exit code ${r.exitCode}` }
  } catch (err) {
    return { error: String(err) }
  }
}

// The Handoff Writer: the session's own model writes sections 2–7 in a fork,
// right at turn.complete while the prompt cache is warm (M0 U6: ~$0.09 and
// ~18 s at 213K). A fork that can't answer leaves the reason in each section.
async function handoffNote($: EngineInterface, condition: string): Promise<HandoffNote> {
  try {
    const reply = await $.model.fork({ prompt: handoffPrompt(condition) })
    if (!reply.isAnswered) return { error: reply.reason }
    // A reply with none of the numbered sections carries nothing forward: no better than no reply.
    return [...parseHandoff(reply.text).values()].some(Boolean) ? { text: reply.text } : { error: 'the reply had none of the numbered sections' }
  } catch (err) {
    return { error: String(err) }
  }
}

// The Context Monitor, at the end of a main-thread turn: once context reaches
// the threshold, and only at a clean boundary (vision §4.1), it writes the
// handoff and rotates. Resolves to whether it rotated.
// Why a due rotation can't run now (unclean boundary, a loop guard), or undefined.
// A rotation happened but goal.json would not take its count: logged, and counted in memory.
async function countUnwritten(io: ReturnType<typeof engineIO>, key: string, err: unknown): Promise<void> {
  unwritten.set(key, (unwritten.get(key) ?? 0) + 1)
  await appendEvent(io, { event: 'failed', key, during: 'record-rotation', reason: String(err) }).catch(() => undefined)
}

// After a failed rotation. H1 stops ending /goal turns until a rotation succeeds at an
// ordinary turn end. H3 never rotates there (monitor), so it would never recover:
// it waits minTurnsBetweenRotations goal checks instead, then tries again.
function rotationFailed(key: string): void {
  if ('config' in rotation && rotation.config.by === 'clear') turnsSince.set(key, 0)
  else failedRotation.add(key)
}

function forgetGuards(key: string): void {
  turnsSince.delete(key)
  unwritten.delete(key)
  warnedMax.delete(key)
  failedRotation.delete(key)
}

async function rotationBlocked($: EngineInterface, key: string, goal: GoalRecord, turn: { isAborted: boolean; reason: string }): Promise<string | undefined> {
  if (!('config' in rotation)) return 'off'
  const skip = boundarySkip(turn, await $.agent.list()) ?? guardSkip(rotation.config, { ...goal, rotations: goal.rotations + (unwritten.get(key) ?? 0) }, turnsSince.get(key))
  if (skip?.startsWith('max-rotations') && !warnedMax.has(key)) {
    warnedMax.add(key)
    $.ui.toast(`ralph: this goal reached maxRotations (${rotation.config.maxRotations}): Ralph stops rotating it; Claude Code compacts on its own when the window fills`)
  }
  return skip
}

// Paths whose working-tree content `git status --porcelain=v1 -z` says differs
// from the index, or is untracked; a deleted file has none.
function worktreePaths(z: string): string[] {
  const entries = z.split('\0')
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? ''
    if (entry.length < 4) continue
    const [x, y, path] = [entry[0], entry[1], entry.slice(3)]
    if (x === 'R' || x === 'C') i++ // the next entry is the original name
    if (x === '?' || (y !== ' ' && y !== 'D')) paths.push(path)
  }
  return paths
}

// shortcut: past this many changed files (or odd names) Ralph neither looks at each one (links, unreadable files) nor runs a git per file (a failed batch, odd names): links then count by content, and a failed batch or too many odd names leaves the guard off for that rotation.
const MAX_ONE_BY_ONE = 100

type Run = (argv: string[], init?: { stdin?: string; cwd?: string }) => Promise<{ exitCode: number; stdout: string }>

// Each path's content as git would store it, read with no filter, from the
// repository's root (porcelain paths are relative to it, not to the session's
// folder); undefined when git can't tell. A symbolic link counts by where it
// leads (#452: hash-object follows it, so re-pointing it between identical
// files looked unchanged), a file git can't read by its size and time.
async function contentHashes($: EngineInterface, run: Run, paths: string[]): Promise<string | undefined> {
  const top = await run([...GIT, 'rev-parse', '--show-toplevel'])
  if (top.exitCode !== 0) return undefined
  const root = top.stdout.replace(/\n$/, '') // a folder name may end in a space
  const stats = paths.length <= MAX_ONE_BY_ONE ? await Promise.all(paths.map(p => $.fs.stat(`${root}/${p}`, { resolve: true }).catch(() => $.fs.stat(`${root}/${p}`).catch(() => undefined)))) : []
  const links = paths.flatMap((p, i) => (stats[i]?.isLink ? [`${p}\0link:${stats[i]?.realPath ?? '-'}\n`] : []))
  const files = paths.filter((_, i) => !stats[i]?.isLink)
  // --stdin-paths reads a line per path and unquotes a leading quote: such a name goes through argv instead (#452).
  const isOdd = (p: string) => p.includes('\n') || p.startsWith('"')
  const plain = files.filter(p => !isOdd(p))
  const odd = files.filter(isOdd)
  if (odd.length > MAX_ONE_BY_ONE) return undefined // a git per name past the cap: the guard is off this rotation
  const hashOne = (p: string) => run([...GIT, 'hash-object', '--no-filters', '--', p], { cwd: root })
  const all = plain.length > 0 ? await run([...GIT, 'hash-object', '--no-filters', '--stdin-paths'], { stdin: `${plain.join('\n')}\n`, cwd: root }) : { exitCode: 0, stdout: '' }
  if (all.exitCode !== 0 && files.length > MAX_ONE_BY_ONE) return undefined
  // A failed batch (a dangling symlink past the stat cap, a submodule's folder, an unreadable file): file by file.
  const each = all.exitCode === 0 ? odd : files
  const one = await Promise.all(
    each.map(async p => {
      const r = await hashOne(p)
      if (r.exitCode === 0) return `${p}\0${r.stdout}`
      // A submodule's folder: its checked-out commit is its content; with edits of its own, Ralph can't tell (unknown).
      const sub = await run([...GIT, '-C', `${root}/${p}`, 'rev-parse', '--verify', '--quiet', 'HEAD'])
      if (sub.exitCode !== 0) {
        // Unreadable (or gone): what the file system says of it, so a new size or time still counts.
        const st = stats[paths.indexOf(p)]
        return `${p}\0-${st ? `${st.size}:${st.mtimeMs}` : ''}\n`
      }
      const dirty = await run([...GIT, '-C', `${root}/${p}`, 'status', '--porcelain=v1', '-z', '--untracked-files=all'])
      return dirty.exitCode === 0 && dirty.stdout === '' ? `${p}\0${sub.stdout}` : undefined
    }),
  )
  if (one.includes(undefined)) return undefined
  return `${all.exitCode === 0 ? all.stdout : ''}${links.join('')}${one.join('')}`
}

// The repository's progress (#418): HEAD, the staged blobs, and every changed
// or untracked file's content as git would store it; undefined when git can't
// tell. No working-tree diff: Ralph's git calls run no external diff, textconv
// or clean filter the repository configures (hash-object --no-filters).
async function progressOf($: EngineInterface, git: GitStatus): Promise<string | undefined> {
  if ('error' in git) return undefined
  try {
    const run = (argv: string[], init: { stdin?: string; cwd?: string } = {}) => $.process.run(argv, { timeoutMs: 10_000, ...init })
    const head = await run([...GIT, 'rev-parse', '--verify', '--quiet', 'HEAD'])
    const staged = await run([...GIT, 'diff', '--cached', '--raw', '-z', '--no-ext-diff', '--no-textconv', '--', ':/', ':(top,exclude,glob)**/.ralph/**'])
    const changed = await run([...GIT, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ':/', ':(top,exclude,glob)**/.ralph/**'])
    if (staged.exitCode !== 0 || changed.exitCode !== 0) return undefined
    const paths = worktreePaths(changed.stdout)
    const hashes = paths.length > 0 ? await contentHashes($, run, paths) : ''
    if (hashes === undefined) return undefined
    // No first commit yet (unborn HEAD) still has a state to compare.
    const at = head.exitCode === 0 ? head.stdout : '(no commit)'
    return progressFingerprint({ head: at, status: git.output, diff: `${staged.stdout}\0${paths.join('\0')}\0${hashes}` })
  } catch {
    return undefined
  }
}

async function monitor($: EngineInterface, key: string, goal: GoalRecord | undefined, now: ContextUsage | undefined, turn: TurnCompleteInput): Promise<boolean> {
  if (goal?.state !== 'active' || !('config' in rotation) || !rotationDue(rotation.config, now)) return false
  const io = engineIO($)
  const skipped = async (reason: string) => (await appendEvent(io, { event: 'rotation-skipped', key, reason, tokens: now?.tokens }), false)
  try {
    const skip = await rotationBlocked($, key, goal, turn)
    if (skip) return await skipped(skip)
    // An active goal blocks every turn end until met, so an ordinary turn end under one means the
    // native goal stopped on its own (its pause after repeated unmet checks): H3's re-arm would restart it.
    if (rotation.config.by === 'clear' && resumeWith === undefined) return await skipped('rotateBy clear rotates only at a goal check')
    // ADR 0003: refuse to rotate on a build the rotation was not verified on.
    const { version, base } = await $.session.version()
    if (!versionAtLeast(base, MIN_CLAUDE_CODE)) return await skipped(`claude-code ${version} is older than ${MIN_CLAUDE_CODE}`)
    // git status first: the repository as the turn left it.
    const git = await gitStatus($)
    const progress = await progressOf($, git)
    if (stalled(goal, progress)) {
      await pauseGoal(io, key, 'no progress')
      $.ui.toast(`ralph: paused the goal: ${NO_PROGRESS_ROTATIONS} rotations in a row without a new commit or a changed file. The native /goal keeps running; /ralph resume to rotate again`)
      return true
    }
    const note = await handoffNote($, goal.condition)
    const handoff = renderHandoff(goal, key, io.now(), git, note)
    const n = await saveHandoff(io, handoff)
    // Built from the handoff just written, never a re-read: another session may have replaced the shared file.
    const built = await packetFor($, key, goal, { text: handoff, n })
    const packet = built.text
    await appendEvent(io, { event: 'handoff', key, n, tokens: now?.tokens, ...('error' in note ? { writer: note.error } : {}) })
    // A packet of placeholders would replace the conversation with nothing: keep it, as after a failed compaction.
    if ('error' in note) {
      rotationFailed(key)
      return await skipped(`the handoff writer failed: ${note.error}`)
    }
    // Nor rotate when the handoff didn't make it into the packet: the progress, evidence and next steps would be lost.
    const lost = built.skipped.find(s => s.providerId === 'handoff')
    const kept = built.sections.find(s => s.providerId === 'handoff')
    if (lost || !kept) {
      rotationFailed(key)
      return await skipped(`the packet has no handoff (${lost ? lost.reason : 'left out'})`)
    }
    // A cut handoff loses its later sections (dead ends, next steps, pointers): as bad as none.
    if (/\n\n… \(cut to fit \d+ tokens\)$/.test(kept.body)) {
      rotationFailed(key)
      return await skipped('the handoff is over its share of the packet (12K tokens) and would be cut')
    }
    // $ may cross into a function only at a call spelled out in full (the engine's rule).
    const evidence = evidenceOf(note)
    if (rotation.config.by === 'clear') return await rotateByClear($, key, goal, packet, now, progress, evidence)
    return await rotate($, key, goal, packet, now, progress, evidence)
  } catch (err) {
    rotationFailed(key)
    await appendEvent(io, { event: 'failed', key, during: 'monitor', reason: String(err) }).catch(() => undefined)
    return false
  }
}

// What the rotated session starts from (vision §4.4): the built-in providers
// (goal, the handoff just saved, read-only git state, the user's docs) within
// the packet budget; a provider that fails is left out and logged.
async function packetFor($: EngineInterface, key: string, goal: GoalRecord, handoff?: SavedHandoff): Promise<Packet> {
  const run = (argv: string[]) => $.process.run(argv, { timeoutMs: 10_000 })
  const ctx = packetContext(goal)
  return await collectPacket(engineIO($), key, builtInProviders(run, docs, { handoff, checkDoc: docsGuard($) }), ctx)
}

// The most of one docs file Ralph reads: past it, the file is left out unread (the packet's Docs cap is 8K tokens).
const MAX_DOC_BYTES = 1024 * 1024

// Why a docs file is left out: it lands outside the project folder once symlinks are resolved (a repository can plant
// links), it is over MAX_DOC_BYTES, or it can't be resolved; undefined when it may be read (or is missing).
function docsGuard($: EngineInterface): DocCheck {
  return async path => {
    const file = await $.fs.stat(path, { resolve: true }).catch(() => undefined)
    // Missing: the read says so. There but not resolvable: refused, never read unchecked.
    if (!file) return (await $.fs.exists(path).catch(() => true)) ? 'it could not be checked' : undefined
    const top = (await $.fs.stat('.', { resolve: true })).realPath?.replace(/\/+$/, '')
    if (top === undefined || file.realPath === undefined || !file.realPath.startsWith(`${top}/`)) return 'it leads outside the project'
    return file.size > MAX_DOC_BYTES ? 'it is over 1 MiB' : undefined
  }
}

const packetContext = (goal: GoalRecord) => ({ goal: { condition: goal.condition, state: goal.state }, sessionId: goal.sessionId, repoRoot: '.', totalBudgetTokens: PACKET_BUDGET_TOKENS })

// /ralph packet (#422): the packet a rotation would inject now, from the last
// handoff on disk (a rotation writes a new one first), with each section's
// token count. Built without logging: a preview is not a rotation.
async function packetCommand($: EngineInterface, key: string): Promise<string> {
  const io = engineIO($)
  const goal = await goalFor(io, key)
  if (!goal) return 'no goal recorded for this session'
  const run = (argv: string[]) => $.process.run(argv, { timeoutMs: 10_000 })
  // One read of the shared handoff serves both the Handoff section and the evidence: another session's rotation
  // can't make them disagree.
  const file = await io.read(HANDOFF_FILE).catch(() => null)
  const marker = file ? /^<!-- ralph-handoff (\d+) -->\n/.exec(file.text) : null
  const handoff = file ? { text: marker ? file.text.slice(marker[0].length) : file.text, n: marker ? Number(marker[1]) : 0 } : undefined
  const built = await buildPacket(io, builtInProviders(run, docs, { handoff, checkDoc: docsGuard($) }), packetContext(goal))
  const via = 'config' in rotation && rotation.config.by === 'clear' ? 'clear' : 'compact'
  const full = rotationPacket(built.text, goal.rotations + 1, { via, evidence: handoff ? evidenceOf({ text: handoff.text }) : undefined })
  return packetPreview(full, built, PACKET_BUDGET_TOKENS)
}

// /ralph lint-goal [condition] (#422): phrases that make a condition depend on history.
async function lintCommand($: EngineInterface, key: string, given: string): Promise<string> {
  const condition = given || (await goalFor(engineIO($), key))?.condition
  if (!condition) return 'no goal recorded for this session: /ralph lint-goal <condition> checks one before you set it'
  const warnings = lintGoal(condition)
  if (warnings.length === 0) return 'lint-goal: no phrase that depends on history; the evaluator can check this condition after a rotation'
  return [`lint-goal: ${warnings.length} warning${warnings.length > 1 ? 's' : ''}`, ...warnings.map(w => `- "${display(w.phrase)}" ${w.why}`)].join('\n')
}

// The Rotator (ADR 0003, H1): /compact through $.command.run (headless and
// interactive alike), awaited here at turn.complete, the tested call site (M0
// U7); our session.compact hook answers it with the packet. The handoff is on
// disk before the compaction starts.
async function rotate($: EngineInterface, key: string, goal: GoalRecord, sections: string, now: ContextUsage | undefined, progress: string | undefined, evidence: string | undefined): Promise<boolean> {
  const io = engineIO($)
  packet = rotationPacket(sections, goal.rotations + 1, { evidence })
  try {
    await $.command.run({ command: 'compact' })
    // Still set: no compaction reached our hook (skipped, or another plugin answered it).
    if (packet !== undefined) throw new Error('the compaction did not reach Ralph (skipped or answered elsewhere)')
  } catch (err) {
    rotationFailed(key)
    $.ui.toast(`ralph: could not rotate the context: ${String(err)}`)
    await appendEvent(io, { event: 'failed', key, during: 'rotate', reason: String(err) }).catch(() => undefined)
    return false
  } finally {
    packet = undefined
  }
  // The context was compacted: a count that can't be written is logged, the rotation still stands.
  failedRotation.delete(key)
  turnsSince.set(key, 0)
  await recordRotation(io, key, goal.condition, { tokensBefore: now?.tokens }, progress).catch(err => countUnwritten(io, key, err))
  return true
}

// The Rotator's H3 path (ADR 0003, `rotateBy: clear`): /clear from
// turn.complete, the tested call site (M0 U2). Live on 2.1.337 the old
// session's end and the new one's start run inside the command, so by its
// return the goal has moved to the new session (carryGoalAcrossClear) and the
// start has handed it the packet as context. The re-arm then runs right here,
// claim and /goal back to back, rather than from a timer as for a /clear the
// person types (#450: Ralph's own clear leaves no window for a /goal clear or
// a pause to land in). The re-armed /goal starts the next turn itself, so a
// verdict Ralph ended the turn on goes into the packet, not a resume prompt.
async function rotateByClear($: EngineInterface, key: string, goal: GoalRecord, sections: string, now: ContextUsage | undefined, progress: string | undefined, evidence: string | undefined): Promise<boolean> {
  const io = engineIO($)
  const own: NonNullable<typeof clearing> = { key, packet: rotationPacket(sections, goal.rotations + 1, { via: 'clear', verdict: resumeWith, evidence }) }
  clearing = own
  try {
    await $.command.run({ command: 'clear' })
  } catch (err) {
    rotationFailed(key)
    $.ui.toast(`ralph: could not rotate the context: ${String(err)}`)
    await appendEvent(io, { event: 'failed', key, during: 'rotate', reason: String(err) }).catch(() => undefined)
    return false
  } finally {
    clearing = undefined
  }
  // The session was cleared: there is nothing left to resume with a prompt.
  resumeWith = undefined
  const carried = own.carried
  // Not carried: the transcript showed the goal met or cleared (now marked so), or the start never reached Ralph.
  if (!carried) {
    const ended = await goalFor(io, key)
    if (ended?.state !== 'met' && ended?.state !== 'cleared') {
      $.ui.toast('ralph: cleared the context but could not carry the goal across; run /goal again to go on')
      await appendEvent(io, { event: 'failed', key, during: 'rotate', reason: 'the goal was not carried across the clear' }).catch(() => undefined)
    }
    return false
  }
  const to = sessionKey(AGENT, carried.sessionId)
  turnsSince.set(to, 0)
  await recordRotation(io, to, carried.condition, { tokensBefore: now?.tokens, via: 'clear' }, progress).catch(err => countUnwritten(io, to, err))
  await rearm($, to, carried.condition)
  return true
}

async function ralphCommand($: EngineInterface, sub: string, rest: string): Promise<string> {
  const io = engineIO($)
  const key = sessionKey(AGENT, await $.session.id())
  if (sub === 'packet') return packetCommand($, key)
  if (sub === 'lint-goal') return lintCommand($, key, rest)
  if (sub === 'status') {
    // A settle that can't be written (read-only .ralph/) still leaves a report.
    const goal = await settledGoal($, key).catch(() => goalFor(io, key))
    await refreshStatus($, key)
    const now = await usage($)
    return statusReport(goal, now, rotationSummary(rotation, now?.window))
  }
  // Settled first, so a goal the evaluator already judged met can't be paused.
  const before = await settledGoal($, key)
  if (!before) return 'no goal recorded for this session'
  if (sub === 'pause') {
    if (before.state !== 'active') return `goal ${before.state}: nothing to pause`
    // The record as paused, not `before`: a re-arm timer may have run in between.
    const paused = await pauseGoal(io, key)
    await refreshStatus($, key)
    // A goal waiting for its re-arm has no native /goal running (the /clear ended it).
    return paused?.needsRearm
      ? 'paused: Ralph will not re-arm or rotate this goal until /ralph resume; the native /goal is not running (it ended at /clear and was not re-armed yet)'
      : 'paused: Ralph will not re-arm or rotate this goal until /ralph resume; the native /goal keeps running'
  }
  // An active goal still flagged lost its re-arm (refused): resume retries it.
  if (before.state !== 'paused' && !(before.state === 'active' && before.needsRearm)) return `goal ${before.state}: nothing to resume`
  const { goal, rearm: needsRearm } = await resumeGoal(io, key)
  await refreshStatus($, key)
  // A /clear while paused ended the native goal; re-arm it from a timer (refused inside a command hook).
  if (goal && needsRearm) $.clock.after(0, () => rearm($, key, goal.condition))
  return needsRearm ? 'resumed: re-arming the goal /clear ended while paused' : 'resumed'
}

export const register: Register = (on, options) => {
  // An invalid value turns rotation off (the goal is still kept) and says why, rather than failing the load.
  rotation = rotationConfig(options)
  docs = parseDocsList(options.docs)
  failedRotation.clear()
  turnsSince.clear()
  unwritten.clear()
  warnedMax.clear()
  on('session.start', async ($, e, next) => {
    if ('error' in rotation) $.ui.toast(`ralph: rotation is off: ${rotation.error}`)
    await $.command.register({
      name: 'ralph',
      description: 'Ralph, the /goal companion: status, pause or resume the goal it keeps; preview the rotation packet; lint a goal condition',
      argumentHint: 'status | pause | resume | packet | lint-goal [condition]',
    })
    // The id lookup sits inside the catch too, so a failed lookup is not a failed hook
    // (the engine would skip the hook and go on, but log it as failed).
    await (async () => refreshStatus($, sessionKey(AGENT, await $.session.id())))().catch(() => undefined)
    return next(e)
  })

  // Goal Keeper: `command.run` carries the raw condition (M0 U1). Recorded
  // before the native /goal runs; a failure here never blocks it.
  on('command.run', { command: 'goal' }, async ($, e, next) => {
    const io = engineIO($)
    let key: string | undefined
    try {
      const sessionId = await $.session.id()
      key = sessionKey(AGENT, sessionId)
      const before = await goalFor(io, key)
      // A new goal (or a clear) starts the loop guards over; bare /goal, or the same goal again, changes nothing.
      // Read back from the record, so a goal saved before a later step failed still resets them.
      const reset = async () => {
        const after = await goalFor(io, key as string)
        if (after?.condition !== before?.condition || after?.state !== before?.state) forgetGuards(key as string)
      }
      await onGoalCommand(io, key, sessionId, e.args).finally(() => reset().catch(() => undefined))
      await refreshStatus($, key)
    } catch (err) {
      $.ui.toast(`ralph: could not record the goal: ${String(err)}`)
      await appendEvent(io, { event: 'failed', key, during: 'goal', reason: String(err) }).catch(() => undefined)
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      const key = sessionKey(AGENT, e.sessionId)
      // Awaited here, while $.session still answers for the old session (its
      // transcript); the start awaits the same promise should it come first.
      const missed = unwritten.get(key) ?? 0 // read before forgetGuards below drops it
      pendingClear = (async () => {
        const goal = await goalFor(engineIO($), key)
        // Only a goal still running (or paused) needs the transcript's word.
        if (goal?.state !== 'active' && goal?.state !== 'paused') return undefined
        return { key, native: await readNativeGoal($), unwritten: missed }
      })().catch(() => undefined)
      await pendingClear
    }
    // The session is over: its in-memory guard state goes with it.
    forgetGuards(sessionKey(AGENT, e.sessionId))
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const io = engineIO($)
    let context: string | undefined
    // Whatever this start is, a pending clear is settled or dropped here.
    const pending = pendingClear
    pendingClear = undefined
    if (e.source === 'clear' && pending) {
      const ended = await pending
      if (ended) {
        const to = { key: sessionKey(AGENT, e.session_id), sessionId: e.session_id }
        try {
          const goal = await carryGoalAcrossClear(io, ended.key, to, ended.native)
          if (goal && ended.unwritten) unwritten.set(to.key, ended.unwritten)
          if (clearing?.key === ended.key) {
            // Ralph's own clear (H3): the rotation re-arms; the new session starts from the packet.
            clearing.carried = goal
            if (goal) context = clearing.packet
          }
          // A paused goal moves without re-arming: /ralph resume will.
          else if (goal?.state === 'active') $.clock.after(0, () => rearm($, to.key, goal.condition))
        } catch (err) {
          $.ui.toast(`ralph: could not restore the goal after /clear: ${String(err)}`)
          await appendEvent(io, { event: 'failed', key: to.key, during: 'clear', reason: String(err) }).catch(() => undefined)
        }
      }
    } else if (e.source === 'compact') {
      // The native goal survives compaction (M0 U9): only note that the record still holds.
      const key = sessionKey(AGENT, e.session_id)
      const goal = await goalFor(io, key)
      if (goal) await appendEvent(io, { event: 'compacted', key, state: goal.state }).catch(() => undefined)
    }
    await refreshStatus($, sessionKey(AGENT, e.session_id)).catch(() => undefined)
    const result = await next(e)
    return context === undefined ? result : { ...result, additionalContext: [...(result.additionalContext ?? []), context] }
  })

  // Each main-thread turn: settle the record from the native goal's verdict
  // and redraw the status line with the context use now exact (M0 U5).
  // A /goal run is one turn: the native goal is a Stop hook that blocks the
  // turn's end until it is met, so turn.complete comes only at the end (live,
  // 2.1.336). Where it blocks and a rotation is due, Ralph lets the turn end
  // instead: turn.complete rotates, then resumes the run with the verdict.
  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    try {
      const key = sessionKey(AGENT, await $.session.id())
      const turns = turnsSince.get(key)
      if (turns !== undefined) turnsSince.set(key, turns + 1)
      if (!result.block || failedRotation.has(key)) return result
      const goal = await goalFor(engineIO($), key)
      const now = await usage($)
      if (goal?.state !== 'active' || !('config' in rotation) || !rotationDue(rotation.config, now)) return result
      // Only the native goal's own verdict, `[<condition>]: …` (2.1.336); another hook's block stands.
      if (!result.block.startsWith(`[${goal.condition}]: `)) return result
      const skip = await rotationBlocked($, key, goal, { isAborted: false, reason: 'answer' })
      if (skip) {
        await appendEvent(engineIO($), { event: 'rotation-skipped', key, reason: skip, tokens: now?.tokens })
        return result
      }
      // A build the rotation would refuse at turn.complete: keep the goal's block.
      if (!versionAtLeast((await $.session.version()).base, MIN_CLAUDE_CODE)) return result
    } catch {
      return result
    }
    resumeWith = result.block
    const { block: _, stopReason: __, ...rest } = result
    return rest
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      // This turn's verdict sits at the end: one 1 MiB step, so a session with
      // no goal record (a goal paused across /clear) is never scanned deep.
      await (async () => {
        const key = sessionKey(AGENT, await $.session.id())
        const goal = await settledGoal($, key, TRANSCRIPT_CHUNK)
        await refreshStatus($, key, goal)
        // Re-read the id: an H3 rotation moved the goal to a new session.
        if (await monitor($, key, goal, await usage($), e)) await refreshStatus($, sessionKey(AGENT, await $.session.id()))
      })().catch(() => undefined)
      // Rotated or not, a /goal run Ralph ended goes on, unless the user interrupted it.
      // An interrupted turn is the user's to go on with.
      if (resumeWith !== undefined && e.isAborted) resumeWith = undefined
      if (resumeWith !== undefined) {
        const verdict = resumeWith
        resumeWith = undefined
        await $.prompt.submit({ text: resumePrompt(verdict) }).catch(async err => {
          $.ui.toast(`ralph: could not resume the /goal after a rotation (${String(err)}): send any prompt to go on`)
          await appendEvent(engineIO($), { event: 'failed', during: 'resume', reason: String(err) }).catch(() => undefined)
        })
      }
    }
    return result
  })

  // Ralph's own compaction (the packet is set): the conversation becomes the
  // packet. An auto compaction that lands first, or a subagent's, keeps core's
  // summary and leaves the packet for ours (ADR 0003).
  on('session.compact', async ($, e, next) => {
    if (packet === undefined || e.agentId !== undefined || e.trigger === 'auto' || e.trigger === 'precompute') return next(e)
    const text = packet
    packet = undefined
    return { messages: [{ role: 'user', text, toolUses: [] }] }
  })

  on('command.run', { command: 'ralph' }, async ($, e) => {
    const args = e.args.trim()
    const sub = args.split(/\s+/)[0] || 'status'
    if (!['status', 'pause', 'resume', 'packet', 'lint-goal'].includes(sub)) return { text: `unknown subcommand "${sub}"\n${USAGE}` }
    return { text: await ralphCommand($, sub, args.slice(sub.length).trim()) }
  })
}
