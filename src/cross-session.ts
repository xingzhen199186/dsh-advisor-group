/**
 * Cross-session ask (v0): let the current session deliver one question to
 * another existing ordinary session, wake it, and report what that session
 * said between the delivery receipt and its next whole-session idle.
 *
 * Facts this module is built on (DSH 0.2.0-rc.1/rc.2 types, verified):
 * - `ctx.sessionController.resolveAgent(sessionId)` yields the live Agent
 *   (`{ agent }` or `{ error }`), resuming a cold session.
 * - `agent.followup(createUserMessage({ content, source }))` queues one
 *   ordinary follow-up turn and wakes the driver.
 * - `ctx.sessionController.prompt({ sessionId, content, mode:'queue', requestId })`
 *   is the cheap fallback, but the Host hardcodes `source` to a user prompt, so
 *   that path is identity-dishonest and must be reported as such.
 * - There is NO API that returns "the answer to this message". The Host only
 *   guarantees delivery, so this module reports an INTERVAL, never a reply.
 * - The Host enforces no caller identity, no cycle guard, and hard-excludes
 *   subagent sessions, so every guard in `ask_session` lives here.
 *
 * The pure helpers below never touch `ctx`; only `askSession()` does I/O.
 */
import { createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ASK_BOOT_ID, askStoreDir, writeAskRecord, type AskRecord } from './ask-store'
import { isSessionExcluded, type JevDecisionLogEntry } from './session-router'

/** Maximum combined UTF-8 bytes of question + context (design §六.5). */
export const ASK_CONTENT_MAX_BYTES = 32000
/** Default and maximum wait for the target's next idle (design §十). */
export const ASK_WAIT_DEFAULT_MS = 180000
export const ASK_WAIT_MAX_MS = 600000
/**
 * Maximum hop count. `hop` counts how many session-ask relays a question has
 * already travelled; a delivery that would make it 3 is refused
 * (design §十: "默认最多 2 跳").
 */
export const ASK_HOP_LIMIT = 2
/** Poll interval while waiting for the target to reach whole-session idle. */
export const ASK_POLL_INTERVAL_MS = 1000
/** Same-session guard: the value is a plain string, not the branded SessionId. */
export type TargetSessionId = string

// ---------------------------------------------------------------------------
// Source vocabulary (declaration merging, following team-message/agent-message)
// ---------------------------------------------------------------------------

/**
 * Producer-declared source of a message one session sends to another.
 * `form: 'relay'` is the Host's own word for "a message another agent addressed
 * to this one"; we must not invent a form of our own.
 */
export type SessionAskMessageSource = {
  readonly kind: 'session-ask'
  readonly form: 'relay'
  /** Unique id; the receiver side may deduplicate on it. */
  readonly askId: string
  readonly senderSessionId: string
  readonly senderName: string
  /** Relays travelled so far; the receiving session raises it by one on a re-ask. */
  readonly hop: number
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'session-ask': SessionAskMessageSource
  }
}

// ---------------------------------------------------------------------------
// Minimal structural views of host objects (not every host package is installed)
// ---------------------------------------------------------------------------

/** The one event shape this module reads: `assistant/message` on a session log. */
export interface CrossSessionLogEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: {
    readonly message: { readonly content: readonly ContentBlock[] }
  }
}

/** Minimal live-Agent view: we only deliver and read the log back. */
export interface CrossSessionAgent {
  readonly session?: {
    readonly id?: string
    readonly header?: { readonly cwd?: string }
    snapshotEvents(): readonly CrossSessionLogEvent[]
  }
  followup(message: UserMessage): void
}

/** One `sessionController.list()` row, narrowed to the fields this module reads. */
export interface CrossSessionSummary {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly cwd?: string
  readonly parentSessionId?: string
  readonly origin?: 'subagent'
  readonly agentAvailable?: boolean
  readonly projections?: {
    readonly values?: { readonly title?: unknown }
  }
}

export type CrossSessionAgentResult =
  | { readonly agent: CrossSessionAgent }
  | { readonly error?: unknown }

/** Lazy host-service view; `sessionController` is absent on older hosts. */
export interface CrossSessionController {
  list(
    request: { readonly cursor?: string },
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly CrossSessionSummary[] }>
  resolveAgent(sessionId: string): Promise<CrossSessionAgentResult>
  prompt(request: {
    readonly requestId: string
    readonly sessionId: string
    readonly mode: 'queue' | 'steer'
    readonly content: readonly ContentBlock[]
  }, signal: AbortSignal): Promise<unknown>
}

export type CrossSessionDelivery = 'native' | 'fallback'
export type CrossSessionEndReason = 'idle' | 'timeout' | 'error'
export type CrossSessionErrorCode =
  | 'target-ambiguous'
  | 'target-not-found'
  | 'self-target'
  | 'subagent-target'
  | 'hop-limit'
  | 'already-waiting'
  | 'content-too-large'
  | 'service-missing'
  | 'delivery-failed'
  | 'delivery-rejected'
  | 'swarm-excluded'
  | 'session-archived'
  | 'session-unregistered'

export interface CrossSessionTarget {
  readonly sessionId: string
  readonly name: string
}

export interface CrossSessionCandidate {
  readonly sessionId: string
  readonly name: string
  readonly hint: string
  /** Working directory, when known (display only: tells same-title rows apart). */
  readonly cwd?: string
  /** Human age, e.g. 「3 天前」 (display only). */
  readonly age?: string
}

/** Refusal/skip reason for a session the user archived in the workspace. */
export const ARCHIVED_SESSION_MESSAGE = '这个会话已归档，先在工作区里取消归档才能唤醒它'

/** Refusal/skip reason for a session no workspace registers (the sidebar hides it). */
export const UNREGISTERED_SESSION_MESSAGE =
  '这个会话不在任何工作区里（可能已被移出工作区），先从工作区里找到它才能唤醒'

export interface CrossSessionInterval {
  readonly from: string
  readonly to: string | null
  readonly endedBecause: CrossSessionEndReason
}

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------

/**
 * Envelope the receiving model reads. The Host offers no registration point for
 * this framing (the official Agent Teams build their own too), so the identity
 * is carried in the content itself: a header block naming the asking session,
 * then the question, then optional background, then the reply convention.
 * @param senderName - title (or cwd+time fallback) of the asking session.
 * @param question - the question to hand over.
 * @param context - optional background; permanently recorded in the target log.
 * @returns content blocks, envelope first.
 */
export function buildAskEnvelope(
  senderName: string,
  question: string,
  context?: string,
  askId?: string,
): ContentBlock[] {
  const header = askId === undefined || askId.length === 0
    ? `【来自会话「${senderName}」的提问】`
    : `【来自会话「${senderName}」的提问 · askId=${askId}】`
  const blocks: ContentBlock[] = [
    { type: 'text', text: header },
    { type: 'text', text: question },
  ]
  if (context !== undefined && context.trim().length > 0) {
    blocks.push({ type: 'text', text: `【对方补充的背景】\n${context}` })
  }
  return blocks
}

/**
 * Build the identified user message handed to `agent.followup()`.
 * @param envelope - content blocks produced by {@link buildAskEnvelope}.
 * @param source - producer-declared session-ask source.
 * @returns an immutable identified user message carrying our source kind.
 */
export function buildAskMessage(envelope: ContentBlock[], source: SessionAskMessageSource): UserMessage {
  return createUserMessage({ content: envelope, source })
}

/**
 * UTF-8 byte length of the text a caller wants to hand over.
 * @param question - the question text.
 * @param context - optional background text.
 * @returns byte length of question + context.
 */
export function askContentBytes(question: string, context?: string): number {
  return Buffer.byteLength(question, 'utf8') + (context === undefined ? 0 : Buffer.byteLength(context, 'utf8'))
}

/** Deterministic fallback label: working directory plus most recent activity. */
export function fallbackSessionName(cwd: string | undefined, updatedAt: number | undefined): string {
  const where = cwd === undefined || cwd.length === 0 ? '（未知工作目录）' : cwd
  if (updatedAt === undefined || !Number.isFinite(updatedAt)) return where
  const at = new Date(updatedAt)
  const stamp = Number.isNaN(at.getTime()) ? String(updatedAt) : at.toISOString()
  return `${where} · ${stamp}`
}

/**
 * Model-visible name of one listed session. The host publishes the `title`
 * projection as a **plain string** (`dsh-session-title`: `z.string().min(1).nullable()`),
 * so a string is the normal shape here; the `{ title }` wrapper is accepted as
 * well because older cached rows used it. Every miss degrades to the cwd+time
 * fallback instead of throwing.
 */
export function sessionDisplayName(summary: CrossSessionSummary): string {
  const raw = summary.projections?.values?.title
  const text =
    typeof raw === 'string'
      ? raw
      : raw !== null && typeof raw === 'object' && typeof (raw as { readonly title?: unknown }).title === 'string'
        ? (raw as { readonly title: string }).title
        : ''
  const title = text.trim()
  if (title.length > 0) return title
  return fallbackSessionName(summary.cwd, summary.updatedAt)
}

/** Matching outcome for one target reference: exact id, unique title, ambiguous, or none. */
export type TargetMatch =
  | { readonly kind: 'unique'; readonly target: CrossSessionTarget }
  | {
      readonly kind: 'ambiguous'
      readonly candidates: CrossSessionCandidate[]
      /** Full same-name match count when `candidates` is capped for display. */
      readonly total?: number
    }
  | { readonly kind: 'missing' }

/** Max candidate lines one refusal/skip prints; the rest is summarized. */
export const CANDIDATE_DISPLAY_LIMIT = 10

const AGE_MINUTE_MS = 60_000

/**
 * Human age for one session, for display only: 「刚刚」 / 「N 分钟前」 /
 * 「N 小时前」 / 「N 天前」 / 「N 个月前」 / 「N 年前」.
 * @param updatedAt - last-activity timestamp in ms.
 * @param now - clock to measure against.
 */
function relativeAge(updatedAt: number, now: number): string {
  const age = now - updatedAt
  if (!Number.isFinite(age)) return '（未知时间）'
  if (age < AGE_MINUTE_MS) return '刚刚'
  const minutes = Math.floor(age / AGE_MINUTE_MS)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月前`
  return `${Math.floor(months / 12)} 年前`
}

function candidateOf(summary: CrossSessionSummary, now = Date.now()): CrossSessionCandidate {
  const cwd = summary.cwd
  return {
    sessionId: summary.sessionId,
    name: sessionDisplayName(summary),
    hint: fallbackSessionName(cwd, summary.updatedAt),
    ...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}),
    age: relativeAge(summary.updatedAt, now),
  }
}

/** `- name · sessionId · cwd · 多久前` for one candidate (display only). */
export function candidateLine(candidate: CrossSessionCandidate): string {
  const cwd = typeof candidate.cwd === 'string' && candidate.cwd.length > 0 ? candidate.cwd : '（未知工作目录）'
  const age = typeof candidate.age === 'string' && candidate.age.length > 0 ? candidate.age : '（未知时间）'
  return `- ${candidate.name} · ${candidate.sessionId} · ${cwd} · ${age}`
}

/**
 * The candidate block appended to an ambiguous / not-found refusal and to batch
 * skip reasons. Display only — matching never uses it.
 *
 * - One hint line when a title repeats.
 * - At most {@link CANDIDATE_DISPLAY_LIMIT} candidate lines, each carrying
 *   name · sessionId · cwd · 多久前.
 * - A remainder note when the list was truncated; the rest stay addressable by
 *   sessionId or directory, they are just not spread out.
 * - Ordering is the caller's: running first, then most recently updated. Names
 *   and ids are never used for sorting.
 * @param candidates - the ordered candidate pool (may be longer than the cap).
 * @param options.total - full match count when the pool is already capped.
 * @param options.sameTitle - false makes the remainder note say 「会话」 rather
 *   than 「同名会话」 (used for the not-found recent list).
 */
export function renderCandidateBlock(
  candidates: readonly CrossSessionCandidate[],
  options?: { total?: number; sameTitle?: boolean },
): string {
  const pool = Array.isArray(candidates) ? candidates : []
  const shown = pool.slice(0, CANDIDATE_DISPLAY_LIMIT)
  const total = Math.max(shown.length, Math.floor(options?.total ?? pool.length))
  const nameCounts = new Map<string, number>()
  for (const candidate of pool) nameCounts.set(candidate.name, (nameCounts.get(candidate.name) ?? 0) + 1)
  const repeated = [...nameCounts.values()].some((count) => count > 1)
  const lines: string[] = []
  if (repeated) lines.push('同名会话较多：按下面的 sessionId 或目录指定')
  lines.push(...shown.map(candidateLine))
  if (total > shown.length) {
    const noun = options?.sameTitle === false ? '个会话' : '个同名会话'
    lines.push(`…还有 ${total - shown.length} ${noun}，可用目录关键词进一步收窄`)
  }
  return lines.join('\n')
}

/** Every listed session as a display candidate: running first, then most recent. */
export function recentCandidates(
  sessions: readonly CrossSessionSummary[],
  now = Date.now(),
): CrossSessionCandidate[] {
  return orderCandidates(sessions).map((session) => candidateOf(session, now))
}

/** Most-recently-active first, running sessions ahead of idle ones. */
function orderCandidates(rows: readonly CrossSessionSummary[]): readonly CrossSessionSummary[] {
  return [...rows].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
}

/** When nothing matches, this many recent sessions come back as candidates. */
const NOT_FOUND_CANDIDATE_LIMIT = CANDIDATE_DISPLAY_LIMIT

/** The exclusion entries carried by `swarm.routingExclude`; malformed values are ignored. */
function exclusionEntries(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

/** True when this listed session is on the user's exclusion list. */
function summaryExcluded(entries: readonly string[], summary: CrossSessionSummary): boolean {
  return isSessionExcluded(entries, { sessionId: summary.sessionId, names: [sessionDisplayName(summary)] })
}

/**
 * Resolve a user/model-supplied target reference against the session list.
 * Ladder, in order: exact sessionId → exact display name → partial natural
 * name (substring of the display name OR of the workspace cwd, case-insensitive)
 * → missing. One hit resolves outright; several hits become candidates —
 * this function NEVER guesses. Partial candidates are ordered most-recently-
 * active first (running sessions first) and capped, so "ask the 极简遥控器
 * session" works without anyone digging session ids out of log directories.
 * @param sessions - rows from `sessionController.list()`.
 * @param reference - a session id, display name, or natural partial name.
 * @returns the unique target, the candidate list, or "missing".
 */
export function matchTargetSession(
  sessions: readonly CrossSessionSummary[],
  reference: string,
): TargetMatch {
  const needle = reference.trim()
  if (needle.length === 0) return { kind: 'missing' }
  const byId = sessions.find((session) => session.sessionId === needle)
  if (byId) return { kind: 'unique', target: { sessionId: byId.sessionId, name: sessionDisplayName(byId) } }
  const folded = needle.toLowerCase()
  const exact = sessions.filter((session) => sessionDisplayName(session).toLowerCase() === folded)
  if (exact.length === 1) {
    return { kind: 'unique', target: { sessionId: exact[0].sessionId, name: sessionDisplayName(exact[0]) } }
  }
  if (exact.length > 1) {
    // Display-only cap: `total` keeps the full count so the refusal can
    // summarize the hidden tail.
    const ordered = orderCandidates(exact).map((session) => candidateOf(session))
    return {
      kind: 'ambiguous',
      candidates: ordered.slice(0, CANDIDATE_DISPLAY_LIMIT),
      total: ordered.length,
    }
  }
  const partial = sessions.filter(
    (session) =>
      sessionDisplayName(session).toLowerCase().includes(folded) ||
      (session.cwd !== undefined && session.cwd.toLowerCase().includes(folded)),
  )
  if (partial.length === 1) {
    return { kind: 'unique', target: { sessionId: partial[0].sessionId, name: sessionDisplayName(partial[0]) } }
  }
  if (partial.length === 0) return { kind: 'missing' }
  const ordered = orderCandidates(partial).map((session) => candidateOf(session))
  return {
    kind: 'ambiguous',
    candidates: ordered.slice(0, CANDIDATE_DISPLAY_LIMIT),
    total: ordered.length,
  }
}

/**
 * Hop guard counter: the hop of the question this session is about to send.
 * The value is carried by the asking message that reached this session, so it
 * is read from the most recent inbound `user/message` whose source is
 * `session-ask`; a later plain human prompt does not reset it, because the
 * question being asked here still descends from that relay. No session-ask
 * source anywhere means this is a fresh, top-level question (hop 0).
 * @param events - this session's log events in order.
 * @returns the hop to stamp on the outgoing message.
 */
export function nextAskHop(events: readonly CrossSessionLogEvent[]): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.type !== 'user/message') continue
    const data = event.data as unknown as { readonly message?: { readonly source?: unknown } }
    const source = data.message?.source as { readonly kind?: unknown; readonly hop?: unknown } | undefined
    if (source?.kind !== 'session-ask') continue
    return typeof source.hop === 'number' && Number.isFinite(source.hop) ? source.hop + 1 : 1
  }
  return 0
}

/**
 * The askId of the inbound cross-session ask this session is currently
 * answering, if any. Reads the same source vocabulary as {@link nextAskHop}
 * but only the newest user message: once a plain human prompt arrives, the
 * model is answering that instead, so no parent is recorded. Returns undefined
 * when there is no inbound ask — the id is never parsed out of message text.
 * @param events - this session's log events in order.
 */
export function inboundAskId(events: readonly CrossSessionLogEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.type !== 'user/message') continue
    const data = event.data as unknown as { readonly message?: { readonly source?: unknown } }
    const source = data.message?.source as { readonly kind?: unknown; readonly askId?: unknown } | undefined
    return source?.kind === 'session-ask' && typeof source.askId === 'string' && source.askId.length > 0
      ? source.askId
      : undefined
  }
  return undefined
}

/**
 * Collect what the target session said inside the interval. Only
 * `assistant/message` events strictly after the delivery watermark count, so a
 * reply that predates the delivery cannot be reported as an answer. The
 * watermark (highest seq already present at delivery) is the authoritative cut;
 * `fromMs` is kept only as the recorded interval start.
 * @param events - the target session's log events in order.
 * @param fromSeq - highest event seq already present at delivery time.
 * @returns the newest event time seen and the per-message text pieces.
 */
export function collectAnswer(
  events: readonly CrossSessionLogEvent[],
  fromSeq: number,
): { readonly latestEventTime: number | null; readonly pieces: string[] } {
  const pieces: string[] = []
  let latestEventTime: number | null = null
  for (const event of events) {
    if (Number.isFinite(event.time) && (latestEventTime === null || event.time > latestEventTime)) {
      latestEventTime = event.time
    }
    if (event.type !== 'assistant/message') continue
    if (!(event.seq > fromSeq)) continue
    const text = (event.data?.message?.content ?? [])
      .filter((block): block is ContentBlock & { readonly type: 'text'; readonly text: string } =>
        block.type === 'text' && typeof (block as { readonly text?: unknown }).text === 'string',
      )
      .map((block) => block.text)
      .join('')
      .trim()
    if (text.length > 0) pieces.push(text)
  }
  return { latestEventTime, pieces }
}

/** Join the interval's text pieces into the returned answer body. */
export function joinAnswerPieces(pieces: readonly string[]): string {
  return pieces.join('\n\n')
}

/** A provisional body longer than this is truncated for display. */
export const PROVISIONAL_BODY_LIMIT = 2000

/**
 * Reconstruct the delivery watermark from the recorded delivery time: the
 * highest event seq at or before `fromMs`. The waiting record does not persist
 * the seq cut, so this recovers an equivalent floor from timestamps for a
 * read-only probe (settling still uses the real recorded watermark).
 * @param events - the target's log events in order.
 * @param fromMs - delivery time in ms since epoch.
 */
export function deliveryWatermark(events: readonly CrossSessionLogEvent[], fromMs: number): number {
  if (!Number.isFinite(fromMs)) return -1
  let highest = -1
  for (const event of events) {
    if (!Number.isFinite(event.time) || event.time > fromMs) continue
    if (typeof event.seq === 'number' && event.seq > highest) highest = event.seq
  }
  return highest
}

/**
 * Read-only probe for a still-waiting detached ask: did the target already
 * write body text after this delivery? Reuses {@link collectAnswer} with the
 * reconstructed watermark. Display only — nothing is written back and the
 * record stays `waiting`. Any failure (bad timestamp, missing agent, host
 * error) returns undefined so the caller keeps the old output.
 */
export async function probeWaitingBody(
  controller: CrossSessionController,
  record: { readonly targetSessionId: string; readonly from: string },
): Promise<string | undefined> {
  try {
    const fromMs = Date.parse(record.from)
    if (!Number.isFinite(fromMs)) return undefined
    const resolved = await controller.resolveAgent(record.targetSessionId)
    if (!('agent' in resolved) || !resolved.agent) return undefined
    const events = agentEvents(resolved.agent)
    const text = joinAnswerPieces(collectAnswer(events, deliveryWatermark(events, fromMs)).pieces).trim()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

/**
 * One labelled provisional-body block (display only), truncated with a note.
 * @param text - the body collected so far.
 * @returns a two-part block, or undefined when there is no body.
 */
export function provisionalBodySection(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  const body = trimmed.slice(0, PROVISIONAL_BODY_LIMIT)
  const cut = trimmed.length > PROVISIONAL_BODY_LIMIT ? '\n…（正文过长，仅显示前 2000 字）' : ''
  return `（尚未落定：目标可能仍在继续，下面是目前已收到的正文）\n${body}${cut}`
}

/** Structured view of a target's answer; every field is optional. */
export interface AskReply {
  readonly conclusion?: string
  readonly basis?: string
  readonly uncertainty?: string
}

/** One 「结论：…」-style line, tolerating markdown bullets and bold markers. */
const REPLY_FIELD = /^[\s>*#`-]*(结论|依据|不确定)[*\s]*[:：]\s*(.*)$/u

/** Best-effort parse of the reply convention; undefined when the text ignores it. */
export function parseAskReply(answer: string): AskReply | undefined {
  const fields: { conclusion?: string; basis?: string; uncertainty?: string } = {}
  for (const line of answer.split(/\r?\n/u)) {
    const match = REPLY_FIELD.exec(line)
    if (match === null) continue
    const value = (match[2] ?? '').trim()
    if (value.length === 0) continue
    if (match[1] === '结论' && fields.conclusion === undefined) fields.conclusion = value
    else if (match[1] === '依据' && fields.basis === undefined) fields.basis = value
    else if (match[1] === '不确定' && fields.uncertainty === undefined) fields.uncertainty = value
  }
  return fields.conclusion === undefined && fields.basis === undefined && fields.uncertainty === undefined
    ? undefined
    : fields
}

/** How much of an answer can be trusted, mirroring the host's stop-reason split. */
export type AskStatus = 'ok' | 'partial' | 'failed'

/**
 * `ok` = the peer settled idle and named a conclusion; `partial` = a timeout, a
 * missing conclusion, or prose that ignored the convention; `failed` = an error
 * or nothing said. An unfinished async ask is still `waiting`, never `failed`.
 */
export function askStatus(input: {
  readonly endedBecause: 'idle' | 'timeout' | 'error' | 'detached'
  readonly answer: string
}): AskStatus {
  if (input.endedBecause === 'error') return 'failed'
  if (input.answer.trim().length === 0) return 'failed'
  if (input.endedBecause !== 'idle') return 'partial'
  return 'ok'
}

/** Highest event seq present, or -1 for an empty log (the session-cursor convention). */
export function logWatermark(events: readonly CrossSessionLogEvent[]): number {
  let highest = -1
  for (const event of events) {
    if (typeof event.seq === 'number' && event.seq > highest) highest = event.seq
  }
  return highest
}

/** Human-readable text the main model reads for one settled ask_session call. */
export function renderAskResult(value: {
  readonly answer: string
  readonly note: string
  readonly reply?: AskReply
  readonly targetName?: string
  readonly askId?: string
  readonly status?: AskStatus
}): ContentBlock[] {
  const reply = value.reply
  const structured =
    reply === undefined
      ? ''
      : [
          reply.conclusion === undefined ? '' : `结论：${reply.conclusion}`,
          reply.basis === undefined ? '' : `依据：${reply.basis}`,
          reply.uncertainty === undefined ? '' : `不确定：${reply.uncertainty}`,
        ]
          .filter((line) => line.length > 0)
          .join('\n')
  const body =
    structured.length > 0
      ? structured
      : value.answer.trim().length > 0
        ? value.answer
        : value.status === 'partial'
          ? '（等待上限已到，对方还没有给出正文；问题已送达，后台仍在等对方完成。）'
        : value.status === undefined && value.askId !== undefined
          ? '（已异步投递，结果稍后用 ask_result 读取。）'
          : '（该区间内对方没有产出正文。）'
  const who = [
    value.targetName === undefined ? '' : `来自「${value.targetName}」`,
    value.askId === undefined || value.askId.length === 0 ? '' : `askId=${value.askId}`,
    value.status === undefined ? '' : `状态 ${value.status}`,
  ]
    .filter((part) => part.length > 0)
    .join(' · ')
  const header = who.length > 0 ? `【${who}】\n` : ''
  return [{ type: 'text', text: `${header}${body}\n\n${value.note}` }]
}

/**
 * The Host hard-excludes subagent sessions with `session/agent-busy` and the
 * reason "use subagent delivery for this child session"; recognise it so the
 * caller gets the actionable `subagent-target` code instead of `delivery-failed`.
 */
export function isSubagentDeliveryRejection(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const shape = error as { readonly code?: unknown; readonly details?: unknown; readonly message?: unknown }
  const reason =
    shape.details !== null && typeof shape.details === 'object'
      ? (shape.details as { readonly reason?: unknown }).reason
      : undefined
  const haystack = `${typeof reason === 'string' ? reason : ''} ${typeof shape.message === 'string' ? shape.message : ''}`
  return haystack.includes('subagent delivery') || haystack.includes('owned by subagent routing')
}

// ---------------------------------------------------------------------------
// Side effects: the only part that touches host services
// ---------------------------------------------------------------------------

/** One unsettled wait per session: at most one ask_session may be in flight. */
const pendingWaits = new Set<TargetSessionId>()

/** Directory holding detached (async) ask results. */
export function askStoreRoot(): string {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return askStoreDir(join(dshHome, 'storages', 'advisor-group'))
}

/** Longest question text kept in one diagnostics line. */
const JEV_LOG_QUESTION_MAX = 300
/** Longest candidate title kept in one diagnostics line. */
const JEV_LOG_TITLE_MAX = 80

/** Clamp a diagnostic string; non-strings read as ''. */
function clipLogText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : ''
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Append ONE JSON line describing a Jev decision attempt to
 * `<askStoreRoot()>/routing-jev.log`.
 *
 * Diagnostics only: the directory is created on demand, `question` is clamped
 * to 300 characters and each candidate title to 80, and EVERY failure is
 * ignored so a log write can never disturb the routing path. Nothing reads the
 * file back; humans (and the settings diagnostics) do.
 * @param entry - the attempt: kind, question, whether Jev was called/configured,
 *   the resulting decision, and (when known) the pick and its confidence.
 */
export function logJevDecision(entry: JevDecisionLogEntry): void {
  try {
    const line = JSON.stringify({
      at: typeof entry.at === 'string' && entry.at.length > 0 ? entry.at : new Date().toISOString(),
      kind: entry.kind === 'ask' ? 'ask' : 'route',
      question: clipLogText(entry.question, JEV_LOG_QUESTION_MAX),
      called: entry.called === true,
      configured: entry.configured === true,
      decision: entry.decision,
      ...(typeof entry.pickedId === 'string' && entry.pickedId.length > 0 ? { pickedId: entry.pickedId } : {}),
      ...(typeof entry.pickedTitle === 'string' && entry.pickedTitle.length > 0
        ? { pickedTitle: clipLogText(entry.pickedTitle, JEV_LOG_TITLE_MAX) }
        : {}),
      ...(typeof entry.confidence === 'number' && Number.isFinite(entry.confidence)
        ? { confidence: entry.confidence }
        : {}),
      ...(Array.isArray(entry.candidates)
        ? {
            candidates: entry.candidates.map((candidate) => ({
              id: clipLogText(candidate?.id, JEV_LOG_TITLE_MAX),
              title: clipLogText(candidate?.title, JEV_LOG_TITLE_MAX),
            })),
          }
        : {}),
      ...(typeof entry.error === 'string' && entry.error.length > 0 ? { error: entry.error } : {}),
    })
    const dir = askStoreRoot()
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'routing-jev.log'), `${line}\n`, 'utf8')
  } catch {
    // Diagnostics must never affect behaviour: a failed write is silent.
  }
}

/** Background loops started by `detach: true`; cancelled when the plugin unloads. */
const detachedControllers = new Set<AbortController>()

/**
 * Track one background AbortController so plugin dispose ({@link
 * cancelDetachedAsks}) aborts it. Returns a disposer that stops tracking it.
 * The batch fan-out uses it so every in-flight target is cancelled on unload.
 */
export function trackBackgroundController(controller: AbortController): () => void {
  detachedControllers.add(controller)
  return () => {
    detachedControllers.delete(controller)
  }
}

/** Cancel every detached wait (plugin dispose). Safe to call repeatedly. */
export function cancelDetachedAsks(): void {
  for (const controller of detachedControllers) controller.abort()
  detachedControllers.clear()
}

/** Test seam: drop every tracked wait. */
export function resetPendingWaits(): void {
  pendingWaits.clear()
}

/** Whether this session already has an unsettled ask_session wait. */
export function isWaiting(sessionId: TargetSessionId): boolean {
  return pendingWaits.has(sessionId)
}

let askCounter = 0

/** Process-unique ask id (the receiver side may dedupe on it). */
export function nextAskId(): string {
  askCounter += 1
  return `ask-${Date.now().toString(36)}-${askCounter}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Lazy host-service access: never a hard `inject` (older hosts lack this service).
 *
 * A bare `ctx.sessionController` read is gated by the plugin's `inject` list and
 * throws `cannot get property "sessionController" without inject` when the key is
 * not declared — so the property read itself must not be used. `ctx.get(name)` is
 * Cordis's documented read "without the inject requirement": it returns the service
 * or `undefined` when (not yet) provided.
 */
export function getSessionController(ctx: unknown): CrossSessionController | undefined {
  if (ctx === null || ctx === undefined) return undefined
  try {
    const context = ctx as {
      get?: (name: string, strict?: boolean) => unknown
      readonly sessionController?: unknown
    }
    const controller =
      typeof context.get === 'function'
        ? context.get.call(ctx, 'sessionController')
        : context.sessionController
    if (controller === null || typeof controller !== 'object') return undefined
    const candidate = controller as Partial<CrossSessionController>
    if (typeof candidate.list !== 'function' || typeof candidate.resolveAgent !== 'function') return undefined
    return candidate as CrossSessionController
  } catch {
    return undefined
  }
}

/** Read a live Agent's own log through a defensive view (the log API is read-only here). */
function agentEvents(agent: CrossSessionAgent): readonly CrossSessionLogEvent[] {
  try {
    return agent.session?.snapshotEvents() ?? []
  } catch {
    return []
  }
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

/** Delivery receipt: what the target looked like the moment we handed the question over. */
export interface CrossSessionDeliveryReceipt {
  readonly delivered: CrossSessionDelivery
  readonly note: string
  readonly fromSeq: number
  readonly fromMs: number
  readonly targetWasRunning: boolean
}

/**
 * Hand the question to the target session.
 *
 * Preferred path: `resolveAgent` + `agent.followup(...)`, which preserves our
 * own source kind. Fallback: `sessionController.prompt(...)`, which the Host
 * stamps as a user prompt — the envelope still names us, and the caller is told
 * in `note` that this identity-dishonest path was used.
 */
export async function deliverAsk(
  controller: CrossSessionController,
  signal: AbortSignal,
  input: {
    readonly target: CrossSessionTarget
    readonly question: string
    readonly context?: string
    readonly source: SessionAskMessageSource
    readonly targetWasRunning: boolean
  },
): Promise<{ readonly ok: true; readonly receipt: CrossSessionDeliveryReceipt } | { readonly ok: false; readonly code: CrossSessionErrorCode; readonly message: string }> {
  const envelope = buildAskEnvelope(input.source.senderName, input.question, input.context, input.source.askId)
  try {
    const resolved = await controller.resolveAgent(input.target.sessionId)
    if ('agent' in resolved && resolved.agent) {
      const agent = resolved.agent
      agent.followup(buildAskMessage(envelope, input.source))
      // The answer floor is read AFTER delivery: on a cold target the resume
      // already appended events, and anything appended before our handover must
      // never be reportable as a reply to this question.
      return {
        ok: true,
        receipt: {
          delivered: 'native',
          note: '本次投递走了首选通道（自定义来源），对方模型能看到这条消息来自另一个会话。',
          fromSeq: logWatermark(agentEvents(agent)),
          fromMs: Date.now(),
          targetWasRunning: input.targetWasRunning,
        },
      }
    }
    const reason = 'error' in resolved ? resolved.error : undefined
    if (isSubagentDeliveryRejection(reason)) {
      return {
        ok: false,
        code: 'subagent-target',
        message: `目标会话 ${input.target.sessionId} 属于子代理（subagent）会话，跨会话投递被宿主硬性排除。请改用子代理通道（subagent / send_message）。`,
      }
    }
    const detail = describeHostError(reason)
    return deliverViaPrompt(controller, signal, envelope, input, `首选通道不可用（${detail}）`)
  } catch (error) {
    if (signal.aborted) throw error
    if (isSubagentDeliveryRejection(error)) {
      return {
        ok: false,
        code: 'subagent-target',
        message: `目标会话 ${input.target.sessionId} 属于子代理（subagent）会话，跨会话投递被宿主硬性排除。请改用子代理通道（subagent / send_message）。`,
      }
    }
    if (isTargetNotFound(error)) {
      return {
        ok: false,
        code: 'target-not-found',
        message: `找不到会话 ${input.target.sessionId}（宿主报告 session/not-found）。`,
      }
    }
    return deliverViaPrompt(controller, signal, envelope, input, `首选通道报错（${describeHostError(error)}）`)
  }
}

async function deliverViaPrompt(
  controller: CrossSessionController,
  signal: AbortSignal,
  envelope: ContentBlock[],
  input: {
    readonly target: CrossSessionTarget
    readonly source: SessionAskMessageSource
    readonly targetWasRunning: boolean
  },
  why: string,
): Promise<{ readonly ok: true; readonly receipt: CrossSessionDeliveryReceipt } | { readonly ok: false; readonly code: CrossSessionErrorCode; readonly message: string }> {
  try {
    await controller.prompt(
      {
        requestId: input.source.askId,
        sessionId: input.target.sessionId,
        mode: 'queue',
        content: envelope,
      },
      signal,
    )
    // Watermark as late as possible: `prompt` resumes the target, so its log may
    // gain events before we can read it, and this cut must stay after delivery.
    const floor = await watermarkViaResolve(controller, input.target.sessionId)
    return {
      ok: true,
      receipt: {
        delivered: 'fallback',
        note: `本次投递走了降级通道（宿主的 prompt 接口），宿主把来源写死成「用户输入」，对方模型会以为这是用户打的字；身份只能靠正文里的信封说明。原因：${why}`,
        fromSeq: floor,
        fromMs: Date.now(),
        targetWasRunning: input.targetWasRunning,
      },
    }
  } catch (error) {
    if (signal.aborted) throw error
    if (isSubagentDeliveryRejection(error)) {
      return {
        ok: false,
        code: 'subagent-target',
        message: `目标会话 ${input.target.sessionId} 属于子代理（subagent）会话，跨会话投递被宿主硬性排除。请改用子代理通道（subagent / send_message）。`,
      }
    }
    if (isTargetNotFound(error)) {
      return {
        ok: false,
        code: 'target-not-found',
        message: `找不到会话 ${input.target.sessionId}（宿主报告 session/not-found）。`,
      }
    }
    return {
      ok: false,
      code: 'delivery-failed',
      message: `投递失败：首选通道与降级通道都未能把问题送进目标会话。${why} 降级通道报错：${describeHostError(error)}`,
    }
  }
}

// ---------------------------------------------------------------------------
// Answer copy-back (auto-delivery into the asking session)
// ---------------------------------------------------------------------------

/** One answer-copy message: source line plus the FULL answer (never truncated). */
export function buildAnswerBackText(targetName: string, askId: string, answer: string): string {
  return `【来自「${targetName}」 · askId=${askId}】\n${answer}`
}

/**
 * Copy-back text used when the ask already rendered a card in the asking
 * session: the full answer lives in that card and in the stored record, so the
 * chat message points at it instead of printing the same text a second time.
 */
export function buildAnswerBackNotice(targetName: string, askId: string): string {
  return `【来自「${targetName}」 · askId=${askId}】答复已就绪，并显示在跨会话卡片中。需要原文时调用 ask_result（askId=${askId}）。`
}

/** The merged batch copy-back: one message for every done answer. */
export function buildBatchAnswerBackText(
  entries: readonly { readonly targetName: string; readonly askId: string; readonly answer: string }[],
): string {
  if (entries.length === 1) {
    const only = entries[0]
    return buildAnswerBackText(only.targetName, only.askId, only.answer)
  }
  const blocks = entries.map((entry) => buildAnswerBackText(entry.targetName, entry.askId, entry.answer))
  return [`【批量回送 · 共 ${entries.length} 条】`, ...blocks].join('\n\n')
}

/** Outcome of one copy-back attempt; a failure never throws. */
export interface AnswerBackOutcome {
  readonly ok: boolean
  readonly error?: string
}

/**
 * Copy one settled answer back into the asking session. Reuses the same two
 * delivery paths as a question (native `followup`, then the host `prompt` queue
 * when the agent is not resolvable), so a busy asker simply receives it through
 * the host's inbox. Every failure is returned, never thrown.
 */
export async function deliverAnswerBack(
  controller: CrossSessionController,
  input: {
    readonly askerSessionId: string
    readonly targetSessionId: string
    readonly targetName: string
    readonly askId: string
  },
  text: string,
  signal: AbortSignal,
): Promise<AnswerBackOutcome> {
  const content: ContentBlock[] = [{ type: 'text', text }]
  const source: SessionAskMessageSource = {
    kind: 'session-ask',
    form: 'relay',
    askId: `${input.askId}-answer`,
    senderSessionId: input.targetSessionId,
    senderName: input.targetName,
    hop: 0,
  }
  try {
    const resolved = await controller.resolveAgent(input.askerSessionId)
    if ('agent' in resolved && resolved.agent) {
      resolved.agent.followup(buildAskMessage(content, source))
      return { ok: true }
    }
  } catch {
    // Fall through to the host prompt queue, exactly like a question delivery.
  }
  try {
    await controller.prompt(
      {
        requestId: `${input.askId}-answer`,
        sessionId: input.askerSessionId,
        mode: 'queue',
        content,
      },
      signal,
    )
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describeHostError(error) }
  }
}

async function watermarkViaResolve(controller: CrossSessionController, sessionId: string): Promise<number> {
  try {
    const resolved = await controller.resolveAgent(sessionId)
    if ('agent' in resolved && resolved.agent) return logWatermark(agentEvents(resolved.agent))
  } catch {
    // Best effort only: without a watermark the timestamp filter still applies.
  }
  return -1
}

function isTargetNotFound(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  return (error as { readonly code?: unknown }).code === 'session/not-found'
}

function describeHostError(error: unknown): string {
  if (error === null || error === undefined) return '未提供原因'
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const shape = error as { readonly code?: unknown; readonly message?: unknown }
    const code = typeof shape.code === 'string' ? shape.code : ''
    const message = typeof shape.message === 'string' ? shape.message : ''
    if (code.length > 0 || message.length > 0) return `${code}${code && message ? ' ' : ''}${message}`
    try {
      return JSON.stringify(error)
    } catch {
      return '宿主返回了无法序列化的错误'
    }
  }
  return String(error)
}

/** Result of the idle wait: why it ended and how the target looked at each poll. */
export interface CrossSessionWaitOutcome {
  readonly endedBecause: CrossSessionEndReason
  readonly lastRunning: boolean
  readonly note: string
}

/**
 * Wait for the target session's next whole-session idle after delivery.
 * Never cancels the target turn — a timeout stops only this session's waiting.
 */
export async function waitForTargetIdle(
  controller: CrossSessionController,
  signal: AbortSignal,
  input: {
    readonly sessionId: TargetSessionId
    readonly targetWasRunning: boolean
    readonly waitMs: number
    readonly log: (message: string) => void
    /** Delivery floor: new events past it prove the delivered turn already ran. */
    readonly fromSeq?: number
  },
): Promise<CrossSessionWaitOutcome> {
  const startedAt = Date.now()
  let targetRunning = input.targetWasRunning
  let observedBusy = input.targetWasRunning
  const watermark = async (): Promise<number | undefined> => {
    try {
      const resolved = await controller.resolveAgent(input.sessionId)
      if (!('agent' in resolved) || !resolved.agent) return undefined
      return logWatermark(agentEvents(resolved.agent))
    } catch {
      return undefined
    }
  }
  while (true) {
    if (signal.aborted) {
      return { endedBecause: 'error', lastRunning: targetRunning, note: '本次调用被取消，等待中止；没有取消对方的回合，对方可能仍在作答。' }
    }
    const elapsed = Date.now() - startedAt
    if (elapsed >= input.waitMs) {
      return {
        endedBecause: 'timeout',
        lastRunning: targetRunning,
        note: `等待达到上限（${input.waitMs}ms），已返回当前区间内收集到的内容；没有取消对方的回合，对方可能仍在作答。`,
      }
    }
    await sleep(Math.min(ASK_POLL_INTERVAL_MS, Math.max(0, input.waitMs - elapsed)), signal)
    let row: CrossSessionSummary | undefined
    try {
      const listed = await controller.list({}, signal)
      row = listed.items.find((item) => item.sessionId === input.sessionId)
    } catch (error) {
      if (signal.aborted) {
        return { endedBecause: 'error', lastRunning: targetRunning, note: '本次调用被取消，等待中止；没有取消对方的回合。' }
      }
      return {
        endedBecause: 'error',
        lastRunning: targetRunning,
        note: `等待期间读取会话列表失败（${describeHostError(error)}），已返回当前区间内收集到的内容。`,
      }
    }
    if (!row) continue
    if (row.running) {
      observedBusy = true
      targetRunning = true
      continue
    }
    if (observedBusy) {
      return {
        endedBecause: 'idle',
        lastRunning: false,
        note: '等待结束于该会话整体空闲（idle）。',
      }
    }
    // A turn that starts and finishes between two polls never shows `running`, so
    // polling alone would spin until the timeout even though the answer is already
    // in the log. The durable log is the authority: new events past the delivery
    // floor mean the delivered turn has run, and the session is not busy now.
    if (input.fromSeq !== undefined) {
      const now = await watermark()
      if (now !== undefined && now > input.fromSeq) {
        return {
          endedBecause: 'idle',
          lastRunning: false,
          note: '等待结束：该会话已追加新内容且当前不忙（对方的回合发生在两次轮询之间，忙的状态未被采到）。',
        }
      }
    }
    input.log(`waiting for ${input.sessionId} to start the delivered turn`)
    targetRunning = false
  }
}

/** Read the target's log back and collect what it said inside the interval. */
export async function collectTargetAnswer(
  controller: CrossSessionController,
  sessionId: TargetSessionId,
  fromSeq: number,
): Promise<{ readonly pieces: string[]; readonly readError?: string }> {
  try {
    const resolved = await controller.resolveAgent(sessionId)
    if (!('agent' in resolved) || !resolved.agent) {
      return { pieces: [], readError: describeHostError('error' in resolved ? resolved.error : undefined) }
    }
    const collected = collectAnswer(agentEvents(resolved.agent), fromSeq)
    return { pieces: collected.pieces }
  } catch (error) {
    return { pieces: [], readError: describeHostError(error) }
  }
}

/** Inputs for the wait/collect half of one already-delivered ask. */
export interface AskCollectionInput {
  readonly target: CrossSessionTarget
  readonly waitMs: number
  /** ISO time of delivery (`interval.from`). */
  readonly from: string
  readonly targetWasRunning: boolean
  /** Delivery floor: only events past it count as the answer. */
  readonly fromSeq: number
  /** The delivery receipt note, kept in the interval explanation. */
  readonly deliveryNote: string
  readonly log: (message: string) => void
}

/** One delivered ask's collected outcome. */
export interface AskCollection {
  readonly interval: CrossSessionInterval
  /** Exactly what the target said inside the interval (recorded verbatim). */
  readonly rawAnswer: string
  readonly reply?: AskReply
  readonly status: 'ok' | 'partial' | 'failed'
  /** Interval explanation, for the caller/model. */
  readonly note: string
  /** Model-facing answer text (the collected text as-is). */
  readonly answer: string
}

/**
 * Wait for the target's next whole-session idle, then collect what it said in
 * the interval. Shared by `ask_session` and the `ask_sessions` fan-out, so the
 * wait/collect/classify semantics have exactly one implementation.
 *
 * All failure paths are already converted into outcome notes by
 * {@link waitForTargetIdle} / {@link collectTargetAnswer}; this helper only
 * throws if the caller's own abort mechanism throws.
 */
export async function collectDeliveredAsk(
  controller: CrossSessionController,
  signal: AbortSignal,
  input: AskCollectionInput,
): Promise<AskCollection> {
  const outcome = await waitForTargetIdle(controller, signal, {
    sessionId: input.target.sessionId,
    targetWasRunning: input.targetWasRunning,
    waitMs: input.waitMs,
    log: input.log,
    fromSeq: input.fromSeq,
  })
  const collected = await collectTargetAnswer(controller, input.target.sessionId, input.fromSeq)
  const rawAnswer = joinAnswerPieces(collected.pieces)
  const reply = parseAskReply(rawAnswer)
  const status = askStatus({ endedBecause: outcome.endedBecause, answer: rawAnswer })
  const to = outcome.endedBecause === 'idle' ? new Date().toISOString() : null
  const notes = [
    '区间语义：从投递回执到对方会话下一次整体空闲，这两个时刻之间对方产出的文字都算在内——这是「这个区间里对方说的话」，不是逐条对应的回答。',
    input.deliveryNote,
    outcome.note,
    input.targetWasRunning
      ? '投递时对方正在忙，问题已排队，会在它当前回合结束后进入新回合。'
      : '投递时对方不忙，宿主已唤醒它开一个新回合。',
    collected.readError === undefined ? '' : `读取对方会话日志时出错，answer 可能不完整：${collected.readError}`,
  ].filter((line) => line.length > 0)
  return {
    interval: { from: input.from, to, endedBecause: outcome.endedBecause },
    rawAnswer,
    ...(reply === undefined ? {} : { reply }),
    status,
    note: notes.join('\n'),
    answer: rawAnswer,
  }
}

let registryProbeLogged = false

/** Test seam: forget that the registry probe already logged this process. */
export function resetRegistryProbe(): void {
  registryProbeLogged = false
}

/** Print the registry probe at most once per process, for host-log diagnosis. */
function logRegistryProbe(found: boolean, workspaces: number, sessions: number): void {
  if (registryProbeLogged) return
  registryProbeLogged = true
  console.log(
    found
      ? `[dsh-advisor-group] workspaceRegistry: ok (${workspaces} 个工区, ${sessions} 个已登记会话)`
      : '[dsh-advisor-group] workspaceRegistry: unavailable — 已退回不过滤',
  )
}

/**
 * Resolve the host workspace registry from the plugin context. Cordis exposes a
 * service either as a plain property or through reflection (`ctx.reflect.get`,
 * which in non-strict mode returns undefined when the service is absent); a
 * plain `ctx.get` is accepted as the last resort. Every path is tried in order
 * and any throw falls through, so a host without the service simply yields
 * `undefined` (no filtering) instead of failing the caller.
 */
function workspaceRegistryService(ctx: unknown): Record<string, unknown> | undefined {
  const paths: Array<() => unknown> = [
    () => (ctx as { readonly workspaceRegistry?: unknown } | undefined)?.workspaceRegistry,
    () => {
      const reflect = (ctx as { readonly reflect?: { readonly get?: unknown } } | undefined)?.reflect
      const get = reflect?.get
      if (typeof get !== 'function') return undefined
      return (get as (name: string, strict?: boolean) => unknown).call(reflect, 'workspaceRegistry', false)
    },
    () => {
      const get = (ctx as { readonly get?: unknown } | undefined)?.get
      if (typeof get !== 'function') return undefined
      return (get as (name: string) => unknown).call(ctx, 'workspaceRegistry')
    },
  ]
  for (const resolve of paths) {
    try {
      const value = resolve()
      if (value !== null && typeof value === 'object') return value as Record<string, unknown>
    } catch {
      // Try the next resolution path.
    }
  }
  return undefined
}

/**
 * Archived session ids from the host workspace registry
 * (`workspaceRegistry.archivedSessionIds`, iterable). Used for the explicit
 * "this session is archived" refusal, and subtracted from the registered set.
 *
 * The registry is resolved through {@link workspaceRegistryService}; a missing
 * service (older host) or a throwing accessor yields an empty set: no
 * filtering, no error.
 */
export function archivedSessionIds(ctx: unknown): Set<string> {
  try {
    const registry = workspaceRegistryService(ctx)
    const ids = registry?.archivedSessionIds
    if (ids === null || ids === undefined) return new Set()
    if (typeof (ids as Iterable<unknown>)[Symbol.iterator] !== 'function') return new Set()
    return new Set([...(ids as Iterable<unknown>)].map((id) => String(id)))
  } catch {
    return new Set()
  }
}

/**
 * The session ids the host's sidebar shows: the union of every workspace's
 * `sessionIds` (`workspaceRegistry.list()`), minus the archived ones.
 *
 * This is the display universe: `sessionController.list()` also returns
 * sessions that no workspace registers (e.g. sessions the user moved out of
 * every workspace), and the sidebar hides those. Callers filter with this set.
 *
 * The registry itself is resolved through {@link workspaceRegistryService}
 * (plain property, then `ctx.reflect.get(..., false)`, then `ctx.get`), so it
 * works on hosts that only expose the service through reflection.
 *
 * Returns `undefined` when the host has no workspace registry, its `list` is not
 * a function, `list()` does not return an array, or anything throws — callers
 * then skip the filter entirely (old-host behaviour), never fail. The outcome
 * is logged once per process for diagnosis.
 */
export function registeredSessionIds(ctx: unknown): Set<string> | undefined {
  try {
    const registry = workspaceRegistryService(ctx)
    if (registry === undefined) {
      logRegistryProbe(false, 0, 0)
      return undefined
    }
    const list = registry.list
    if (typeof list !== 'function') {
      logRegistryProbe(false, 0, 0)
      return undefined
    }
    const workspaces = (list as () => unknown).call(registry)
    if (!Array.isArray(workspaces)) {
      logRegistryProbe(false, 0, 0)
      return undefined
    }
    const ids = new Set<string>()
    let workspaceCount = 0
    for (const workspace of workspaces) {
      if (workspace === null || typeof workspace !== 'object') continue
      workspaceCount += 1
      const sessionIds = (workspace as { readonly sessionIds?: unknown }).sessionIds
      if (sessionIds === null || sessionIds === undefined) continue
      if (typeof (sessionIds as Iterable<unknown>)[Symbol.iterator] !== 'function') continue
      for (const id of sessionIds as Iterable<unknown>) ids.add(String(id))
    }
    for (const archived of archivedSessionIds(ctx)) ids.delete(archived)
    logRegistryProbe(true, workspaceCount, ids.size)
    return ids
  } catch {
    logRegistryProbe(false, 0, 0)
    return undefined
  }
}

/**
 * The listed sessions that may take part in an ask: `swarm.routingExclude`
 * matches are dropped, and so is every session the workspace registry does not
 * register. A `undefined` registered set means "no registry": no filtering.
 * Shared by `ask_session` and `ask_sessions`.
 */
export function allowedAskSessions(
  sessions: readonly CrossSessionSummary[],
  exclude: unknown,
  registered?: ReadonlySet<string>,
): CrossSessionSummary[] {
  const entries = exclusionEntries(exclude)
  return sessions.filter(
    (session) =>
      !summaryExcluded(entries, session) &&
      (registered === undefined || registered.has(session.sessionId)),
  )
}

/** Fixed guard values for one call; separated so tests can drive them directly. */
export interface AskSessionGuards {
  readonly currentSessionId: TargetSessionId
  readonly hop: number
}

/** Concrete reason one ask is refused before delivery. */
export interface AskSessionRejection {
  readonly code: CrossSessionErrorCode
  readonly message: string
  readonly candidates?: readonly CrossSessionCandidate[]
}

/**
 * Every pre-delivery guard, in one place. Pure: takes plain facts, returns a
 * rejection or nothing. Order matters — identity before ownership, ownership
 * before budget, budget before hop.
 * @returns the rejection, or undefined when the ask may proceed.
 */
export function checkAskGuards(input: {
  readonly guards: AskSessionGuards
  readonly match: TargetMatch
  readonly sessions: readonly CrossSessionSummary[]
  readonly question: string
  readonly context?: string
  readonly target?: CrossSessionTarget
}): AskSessionRejection | undefined {
  const { guards, match } = input
  if (match.kind === 'missing') {
    // A miss is the moment the caller is tempted to dig session ids out of log
    // directories: hand over the recent sessions instead, titled as the user
    // sees them, so the choice can go back to the user. Display only: the pool
    // is ordered (running first, then most recent) and the block caps itself.
    const pool = recentCandidates(input.sessions)
    const block = renderCandidateBlock(pool, { sameTitle: false })
    return {
      code: 'target-not-found',
      message: `没有找到匹配的会话。下面列出最近的会话，请把候选交给用户挑选（标题或 sessionId 都可以）；不要再去翻会话日志或目录找 id。${block.length > 0 ? `\n${block}` : ''}`,
      candidates: pool.slice(0, NOT_FOUND_CANDIDATE_LIMIT),
    }
  }
  if (match.kind === 'ambiguous') {
    const total = Math.max(match.candidates.length, match.total ?? match.candidates.length)
    const block = renderCandidateBlock(match.candidates, { total })
    return {
      code: 'target-ambiguous',
      message: `有 ${total} 个会话都叫这个名字，不能猜。请把候选交给用户挑选（用 sessionId 指定即可精确命中）。${block.length > 0 ? `\n${block}` : ''}`,
      candidates: match.candidates,
    }
  }
  const target = input.target ?? match.target
  if (target.sessionId === guards.currentSessionId) {
    return { code: 'self-target', message: '目标是当前会话自己，拒绝自问自答。' }
  }
  const row = input.sessions.find((session) => session.sessionId === target.sessionId)
  if (row?.origin === 'subagent') {
    return {
      code: 'subagent-target',
      message: '目标会话是子代理（subagent）会话，跨会话投递被宿主硬性排除。请改用子代理通道（subagent / send_message）。',
    }
  }
  const bytes = askContentBytes(input.question, input.context)
  if (bytes > ASK_CONTENT_MAX_BYTES) {
    return {
      code: 'content-too-large',
      message: `问题加背景共 ${bytes} 字节，超过上限 ${ASK_CONTENT_MAX_BYTES} 字节。请缩短问题，或把背景留在自己的会话里分次提问。`,
    }
  }
  if (guards.hop > ASK_HOP_LIMIT) {
    return {
      code: 'hop-limit',
      message: `本次提问会形成第 ${guards.hop} 跳转发（上限 ${ASK_HOP_LIMIT + 1} 跳：0→${ASK_HOP_LIMIT}）。会话链式互问会绕成环，已拒绝；请由用户直接指定目标会话，或让当前会话自己作答。`,
    }
  }
  return undefined
}

/** Validated, side-effect-free plan for one ask_session call. */
export interface AskSessionPlan {
  readonly target: CrossSessionTarget
  readonly senderName: string
  readonly hop: number
  readonly question: string
  readonly context?: string
}

/** Normalise and validate the model-supplied wait budget. */
export function normalizeWaitMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ASK_WAIT_DEFAULT_MS
  return Math.min(Math.floor(value), ASK_WAIT_MAX_MS)
}

/**
 * Full v0 orchestration: guard, deliver, wait for the target's next idle, then
 * return what the target said inside the interval.
 *
 * @param ctx - plugin context carrying `sessionController` on newer hosts.
 * @param signal - the tool call's cancellation.
 * @param input - the validated tool arguments plus the caller's session facts.
 * @returns the tool value, in the shape `ask_session` declares.
 */
/**
 * Card hook payload: delivery was accepted — the UI opens the cross-session
 * ask card in its waiting state. Callbacks are UI-only side effects: they
 * must not throw (a failure must never break the ask itself).
 */
export interface AskCardDelivery {
  readonly askId: string
  readonly question: string
  readonly context?: string
  readonly senderName: string
  readonly targetName: string
}

/**
 * Card hook payload: the wait settled (answer collected, timeout, or an
 * interruption after delivery) — the UI closes the card with answer + note.
 */
export interface AskCardSettle {
  readonly askId: string
  readonly question: string
  readonly targetName: string
  readonly answer: string
  readonly note: string
}

export async function askSession(
  ctx: unknown,
  signal: AbortSignal,
  input: {
    readonly currentSessionId: TargetSessionId
    readonly senderName: string
    readonly currentEvents: readonly CrossSessionLogEvent[]
    readonly target?: string
    readonly question: string
    readonly context?: string
    readonly waitMs?: number
    /** Deliver now, collect in the background, return an askId immediately. */
    readonly detach?: boolean
    readonly log?: (message: string) => void
    /** UI hook: delivery accepted → open the ask card. Must not throw. */
    readonly onDelivered?: (info: AskCardDelivery) => void
    /** UI hook: wait settled → close the ask card. Must not throw. */
    readonly onSettled?: (info: AskCardSettle) => void
    /** `swarm.routingExclude`: these sessions are invisible to matching/candidates. */
    readonly exclude?: readonly string[]
    /** `swarm.deliverBack`: copy a done answer back to the asker (default on). */
    readonly deliverBack?: boolean
  },
): Promise<Record<string, unknown>> {
  const controller = getSessionController(ctx)
  if (!controller) {
    return {
      ok: false,
      error: 'service-missing',
      message: '此功能需要较新的 DSH 宿主：当前宿主没有提供 sessionController 服务，无法向其他会话投递问题。',
    }
  }

  const waitMs = normalizeWaitMs(input.waitMs)
  if (typeof input.waitMs === 'number' && input.waitMs > ASK_WAIT_MAX_MS) {
    (input.log ?? (() => {}))(`ask_session waitMs 超出上限，已按 ${waitMs}ms 处理`)
  }
  if (isWaiting(input.currentSessionId)) {
    return toToolError({
      code: 'already-waiting',
      message: '当前会话已经在等另一个会话的答复（同一时刻只允许等一个），请等这次返回后再发起新的提问。',
    })
  }
  // Latch BEFORE the first await: two tool calls dispatched in the same step
  // would otherwise both pass the check above and both start waiting.
  pendingWaits.add(input.currentSessionId)
  try {
    const sessions: CrossSessionSummary[] = []
    // Only these are offered as candidates or delivered to; excluded, archived
    // and unregistered sessions are as-if absent, except that naming one
    // explicitly gets its own refusal.
    const allowed: CrossSessionSummary[] = []
    const entries = exclusionEntries(input.exclude)
    const archived = archivedSessionIds(ctx)
    // undefined = this host has no workspace registry → no registration filter.
    const registered = registeredSessionIds(ctx)
    let match: TargetMatch = { kind: 'missing' }
    try {
      const listed = await controller.list({}, signal)
      sessions.push(...listed.items)
      for (const session of sessions) {
        if (summaryExcluded(entries, session)) continue
        if (registered !== undefined && !registered.has(session.sessionId)) continue
        allowed.push(session)
      }
      const targetText = (input.target ?? '').trim()
      match = matchTargetSession(allowed, targetText)
      if (match.kind === 'missing' && targetText.length > 0) {
        const full = matchTargetSession(sessions, targetText)
        if (full.kind === 'unique') {
          // An archived session is refused explicitly: the host's archived-session
          // gate would reject the delivery anyway, and the user must unarchive it.
          if (archived.has(full.target.sessionId)) {
            return toToolError({ code: 'session-archived', message: ARCHIVED_SESSION_MESSAGE })
          }
          // A session no workspace registers is hidden from the sidebar; the
          // user must find it through a workspace before it can be woken.
          if (registered !== undefined && !registered.has(full.target.sessionId)) {
            return toToolError({ code: 'session-unregistered', message: UNREGISTERED_SESSION_MESSAGE })
          }
        }
        // A reference that matches nothing usable but DOES name an excluded
        // session is refused here, before any delivery path is touched.
        const hitExcluded =
          full.kind === 'unique'
            ? sessions.some((session) => session.sessionId === full.target.sessionId && summaryExcluded(entries, session))
            : full.kind === 'ambiguous' &&
              full.candidates.some(
                (candidate) => !allowed.some((session) => session.sessionId === candidate.sessionId),
              )
        if (hitExcluded) {
          return toToolError({
            code: 'swarm-excluded',
            message: '这个会话被设置为不参与蜂群（设置 → 插件 → 顾问群 → 全局蜂群 → 不参与路由的会话）。',
          })
        }
      }
    } catch (error) {
      return {
        ok: false,
        error: 'service-missing',
        message: `读取会话列表失败：${describeHostError(error)}`,
      }
    }
    return await runAsk(ctx, controller, signal, input, {
      sessions: allowed,
      match,
      log: input.log ?? (() => {}),
    })
  } finally {
    pendingWaits.delete(input.currentSessionId)
  }
}

/**
 * The ask itself, after the target list has been read and the wait latch is
 * held by the caller.
 */
async function runAsk(
  ctx: unknown,
  controller: CrossSessionController,
  signal: AbortSignal,
  input: {
    readonly currentSessionId: TargetSessionId
    readonly senderName: string
    readonly currentEvents: readonly CrossSessionLogEvent[]
    readonly question: string
    readonly context?: string
    readonly waitMs?: number
    /** Deliver now, collect in the background, return an askId immediately. */
    readonly detach?: boolean
    /** `swarm.deliverBack`: copy the settled answer back into the asking session. */
    readonly deliverBack?: boolean
    readonly onDelivered?: (info: AskCardDelivery) => void
    readonly onSettled?: (info: AskCardSettle) => void
  },
  listed: {
    readonly sessions: readonly CrossSessionSummary[]
    readonly match: TargetMatch
    readonly log: (message: string) => void
  },
): Promise<Record<string, unknown>> {
  const waitMs = normalizeWaitMs(input.waitMs)
  const hop = nextAskHop(input.currentEvents)
  const rejectionBase = checkAskGuards({
    guards: { currentSessionId: input.currentSessionId, hop },
    match: listed.match,
    sessions: listed.sessions,
    question: input.question,
    context: input.context,
  })
  if (rejectionBase) return toToolError(rejectionBase)

  const target = listed.match.kind === 'unique' ? listed.match.target : { sessionId: '', name: '' }
  const targetRow = listed.sessions.find((session) => session.sessionId === target.sessionId)
  const askId = nextAskId()
  // Call-chain trace: when this turn is answering an inbound ask, the outgoing
  // ask records it as its parent. Read from the inbound message source only
  // (never from text); undefined for a normal user-initiated ask.
  const parentAskId = inboundAskId(input.currentEvents)
  const source: SessionAskMessageSource = {
    kind: 'session-ask',
    form: 'relay',
    askId,
    senderSessionId: input.currentSessionId,
    senderName: input.senderName,
    hop,
  }

  const from = new Date().toISOString()
  const delivery = await deliverAsk(controller, signal, {
    target,
    question: input.question,
    context: input.context,
    source,
    targetWasRunning: targetRow?.running === true,
  })
  if (!delivery.ok) {
    return { ok: false, error: delivery.code, message: delivery.message }
  }
  // Delivery accepted: the card opens NOW so the user sees the waiting state
  // for the whole wait window (up to waitMs), not only after it settles.
  input.onDelivered?.({
    askId,
    question: input.question,
    ...(input.context === undefined ? {} : { context: input.context }),
    senderName: input.senderName,
    targetName: target.name,
  })
  const createdAt = Date.now()
  // Continue an already-delivered ask without blocking the caller. Detached
  // asks use this immediately; a synchronous ask that hits its wait ceiling
  // also hands off here, so the answer is still collected and copied back
  // instead of becoming unreachable and tempting the model to ask again.
  const trackInBackground = (): void => {
    const storeDir = askStoreRoot()
    const record: AskRecord = {
      askId,
      sessionId: input.currentSessionId,
      targetSessionId: target.sessionId,
      targetName: target.name,
      question: input.question,
      state: 'waiting',
      createdAt,
      from,
      bootId: ASK_BOOT_ID,
      fromSeq: delivery.receipt.fromSeq,
      ...(parentAskId === undefined ? {} : { parentAskId }),
    }
    try {
      writeAskRecord(storeDir, record)
    } catch (error) {
      console.warn('[dsh-advisor-group] 异步结果落盘失败（投递仍已发出）：', error)
    }
    const background = new AbortController()
    detachedControllers.add(background)
    void (async () => {
      let settled: Partial<AskRecord> = {}
      try {
        const outcome = await waitForTargetIdle(controller, background.signal, {
          sessionId: target.sessionId,
          targetWasRunning: delivery.receipt.targetWasRunning,
          waitMs,
          log: listed.log,
          fromSeq: delivery.receipt.fromSeq,
        })
        const collected = await collectTargetAnswer(controller, target.sessionId, delivery.receipt.fromSeq)
        const rawAnswer = joinAnswerPieces(collected.pieces)
        const reply = parseAskReply(rawAnswer)
        settled = {
          state: outcome.endedBecause === 'idle' ? 'done' : outcome.endedBecause === 'timeout' ? 'timeout' : 'error',
          answer: rawAnswer,
          ...(reply === undefined ? {} : { reply }),
          status: askStatus({ endedBecause: outcome.endedBecause, answer: rawAnswer }),
          note: outcome.note,
        }
      } catch (error) {
        settled = { state: 'error', error: error instanceof Error ? error.message : String(error) }
      } finally {
        let finalRecord: AskRecord = { ...record, ...settled, settledAt: Date.now() }
        try {
          writeAskRecord(storeDir, finalRecord)
        } catch (error) {
          console.warn('[dsh-advisor-group] 异步结果落盘失败：', error)
        }
        // Close the cross-session card in detached mode too (2026-10-20): the
        // synchronous path always settled it, so a detached ask used to stay on
        // 「等待应答」 forever even after its answer had arrived.
        if (input.onSettled) {
          try {
            input.onSettled({
              askId,
              question: input.question,
              targetName: target.name,
              answer: finalRecord.answer ?? '',
              note:
                finalRecord.note
                ?? (finalRecord.error ? `等待/收集失败：${finalRecord.error}` : '等待结束。'),
            })
          } catch (error) {
            console.warn('[dsh-advisor-group] 跨会话卡片（结束）回调失败：', error)
          }
        }
        // Auto copy-back: `done` only (a midnight "timeout" notice is noise), and
        // it must never block the settle path — every failure just leaves a note.
        if (finalRecord.state === 'done' && input.deliverBack !== false) {
          const outcome = await deliverAnswerBack(
            controller,
            {
              askerSessionId: finalRecord.sessionId,
              targetSessionId: finalRecord.targetSessionId,
              targetName: finalRecord.targetName,
              askId: finalRecord.askId,
            },
            // With a card the answer is already rendered there; keep the chat
            // message to a pointer so the same text is never shown twice.
            input.onSettled
              ? buildAnswerBackNotice(finalRecord.targetName, finalRecord.askId)
              : buildAnswerBackText(finalRecord.targetName, finalRecord.askId, finalRecord.answer ?? ''),
            background.signal,
          )
          finalRecord = outcome.ok
            ? { ...finalRecord, deliveredBack: true }
            : {
                ...finalRecord,
                deliverBackNote: `自动回送失败：${outcome.error ?? 'unknown'}（答案仍在记录里，可用 ask_result 取回）`,
              }
          try {
            writeAskRecord(storeDir, finalRecord)
          } catch (error) {
            console.warn('[dsh-advisor-group] 回送状态落盘失败：', error)
          }
        }
        detachedControllers.delete(background)
      }
    })()
  }
  // Async mode: hand the waiting to a background loop and return the receipt
  // now, so a slow peer never blocks the caller's turn. The loop writes the
  // settled record for `ask_result` to read in a later turn.
  if (input.detach === true) {
    trackInBackground()
    return {
      ok: true,
      detached: true,
      target: { sessionId: target.sessionId, name: target.name },
      delivered: delivery.receipt.delivered,
      askId,
      interval: { from, to: null, endedBecause: 'detached' },
      answer: '',
      note: `已投递（异步）：问题已交给「${target.name}」，本次调用不等待答复。稍后用 ask_result（askId=${askId}）读取结果。`,
    }
  }
  // The whole wait/collect chain below is internally guarded (sleep resolves
  // on abort, list/watermark/collect convert failures into outcome notes), so
  // every path — idle, timeout, cancelled, host error — falls through to the
  // settle call; the card can never be left open by a throwing wait.
  const collected = await collectDeliveredAsk(controller, signal, {
    target,
    waitMs,
    from,
    targetWasRunning: delivery.receipt.targetWasRunning,
    fromSeq: delivery.receipt.fromSeq,
    deliveryNote: delivery.receipt.note,
    log: listed.log,
  })
  if (collected.interval.endedBecause === 'timeout') {
    trackInBackground()
    return {
      ok: true,
      target: { sessionId: target.sessionId, name: target.name },
      delivered: delivery.receipt.delivered,
      askId,
      interval: collected.interval,
      answer: collected.answer,
      ...(collected.reply === undefined ? {} : { reply: collected.reply }),
      // Still in flight: reporting "failed" because the first window collected
      // no prose would wrongly invite the caller to send the same question again.
      status: 'partial',
      note: [
        collected.note,
        `等待上限已到，但问题已经送达，并转入后台继续等待（最多再等 ${waitMs}ms）。请勿重复投递同一问题；稍后用 ask_result（askId=${askId}）读取，对方完成作答时会自动回送。`,
      ].join('\n'),
    }
  }
  // Settle the card BEFORE returning so the closed state is in the log by
  // the time the tool result reaches the model.
  input.onSettled?.({
    askId,
    question: input.question,
    targetName: target.name,
    answer: collected.rawAnswer,
    note: collected.note,
  })
  return {
    ok: true,
    target: { sessionId: target.sessionId, name: target.name },
    delivered: delivery.receipt.delivered,
    askId,
    interval: collected.interval,
    answer: collected.answer,
    ...(collected.reply === undefined ? {} : { reply: collected.reply }),
    status: collected.status,
    note: collected.note,
  }
}

function toToolError(rejection: AskSessionRejection): Record<string, unknown> {
  return {
    ok: false,
    error: rejection.code,
    message: rejection.message,
    ...(rejection.candidates ? { candidates: rejection.candidates } : {}),
  }
}
