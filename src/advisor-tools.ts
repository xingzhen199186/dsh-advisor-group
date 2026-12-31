import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { withTimeout } from './providers/timeout'

/** Minimal structural view of the agent (only needed for scope routing). */
export type AdvisorAgent = { session?: unknown; id?: string }

/**
 * Advisor tool calling (2026-09-05): the models in the advisor group may call
 * the tools visible to the CURRENT DSH session (read/grep/glob/web search…)
 * before answering, through the official `ctx.tools` seam — the same scoped
 * registry, guard pipeline and pre/post policies the agent loop uses.
 *
 * Two channel constraints:
 *  - `ctx.llm` does not expose tool-calling, so tool use
 *    requires the DIRECT-http channel (OpenAI-compatible / Anthropic).
 *  - `discussion.advisorTools` = 'readonly' (default, read-only whitelist) |
 *    'all' (every session-visible tool, incl. writable ones) | 'off'.
 */

export type AdvisorToolsMode = 'readonly' | 'all' | 'off'

/** Tool lookup surface: current root registries expose getAll(), older hosts exposed schemas(). */
interface AdvisorToolRegistryView {
  getAll?: (scope?: unknown) => readonly unknown[]
  schemas?: (scope?: unknown) => readonly unknown[]
}

/** Raw tool-call / DSML markup that some providers echo as plain text instead
 *  of a structured tool call. Observed shapes (deepseek-v4-pro, anthropic
 *  channel):
 *   - plain `<tool_calls>…</tool_calls>` (line-start block)
 *   - piped `<｜｜tool_calls>\n<｜｜DSML｜…` without a closing tag (U+FF5C)
 *   - MID-LINE occurrence: `证据。<tool_calls><invoke name="bash">…` — the
 *     marker is glued to prose, so line-start anchoring alone is NOT enough. */
const RAW_TOOL_CALL_BLOCK = /<(?:[｜|]{1,2})?(?:tool_calls|DSML)[\s\S]*?<\/(?:[｜|]{1,2})?(?:tool_calls|DSML)\s*>/g
/** Unclosed tail: cut from the first marker that is actually a STRUCTURED
 *  block (followed by `<invoke`/`<parameter`/`<｜｜DSML` within the next ~60
 *  chars). An isolated prose/code mention like `` `<tool_calls>` `` is never
 *  followed by those children, so it stays untouched. */
const RAW_TOOL_CALL_TAIL =
  /<(?:[｜|]{1,2})?(?:tool_calls|DSML)[\s\S]{0,60}?(?:<invoke|<parameter|<[｜|]{1,2}DSML)[\s\S]*$/g

/** Placeholder when the advisor's content was ONLY the leaked tool XML. */
export const ADVISOR_EMPTY_BODY_NOTICE =
  '（顾问未生成正文：输出仅为工具调用描述，请参考其思维链与工具调用记录。）'

/**
 * Strip raw `<tool_calls>` / piped `<｜｜tool_calls>` / `<｜｜DSML｜` markup from
 * an advisor's final content (line-start OR mid-line, closed or unclosed).
 * Returns the cleaned text; when the content was only leaked tool markup, a
 * short notice replaces it so the bubble is never empty/raw (the thinking
 * panel and tool rows still carry the real substance).
 */
export function sanitizeAdvisorContent(content: string): string {
  if (!content.trim()) return content
  const cleaned = content
    .replace(RAW_TOOL_CALL_BLOCK, '')
    .replace(RAW_TOOL_CALL_TAIL, '')
    .trim()
  return cleaned || ADVISOR_EMPTY_BODY_NOTICE
}

/** Conservative read-only whitelist for the default advisor tool scope. */
const READONLY_TOOL_NAMES = new Set<string>([
  'read',
  'grep',
  'glob',
  'web_search',
  'web_fetch',
  'scan_discover',
  'list_imported_sessions',
])

/** PTC roots expose only the program entry; ordinary tools live inside its programs. */
const PTC_ROOT_ENTRY = 'run_code'

/** Shown once per consultation when an advisor cannot use tools because the root is PTC. */
export const PTC_ADVISOR_TOOLS_NOTICE =
  '当前会话使用智能体模式（PTC）：宿主只向模型开放程序入口 run_code，无法套用顾问的只读工具白名单，因此本次顾问不会使用工具，只会直接回答。需要顾问读文件、搜索或执行其他工具时，请把会话模式切回传统（原生工具）模式。'

/** Model-facing tool schema (the allowlisted projection of ToolSchema). */
export interface AdvisorToolSchema {
  name: string
  description?: string
  parameters?: unknown
}

const MAX_TOOL_ROUNDS = 4
const TOOL_EXEC_TIMEOUT_MS = 30_000
const TOOL_RESULT_MAX_CHARS = 8_000

/** One model-requested tool call. */
export interface AdvisorToolCall {
  id: string
  name: string
  /** Raw argument JSON string as streamed by the model. */
  argumentsJson: string
}

export interface StreamOnceResult {
  content: string
  thinking: string
  toolCalls: AdvisorToolCall[]
  truncated?: { reason: 'timeout' | 'network'; atMs: number }
}

/** Raw entries of the root registry selected for this Agent (or an older schemas() host). */
function rawAdvisorToolEntries(
  ctx: Context,
  agent: AdvisorAgent | undefined,
): readonly unknown[] {
  const tools = (ctx as unknown as { tools?: AdvisorToolRegistryView }).tools
  // DSH 0.3+ root registries removed schemas(); getAll() lists the entries the
  // selected root exposes to this Agent. Keep schemas() for older hosts.
  const raw =
    typeof tools?.getAll === 'function'
      ? tools.getAll(agent)
      : typeof tools?.schemas === 'function'
        ? tools.schemas(agent)
        : []
  return Array.isArray(raw) ? raw : []
}

function isPtcRoot(entries: readonly unknown[]): boolean {
  return (
    entries.length === 1 &&
    typeof entries[0] === 'object' &&
    entries[0] !== null &&
    (entries[0] as { readonly name?: unknown }).name === PTC_ROOT_ENTRY
  )
}

/**
 * Explicit user-visible notice when the Agent's root is PTC's single `run_code`
 * program entry. `run_code` can reach writable bindings inside the program, so
 * it cannot stand in for the advisor's ordinary read-only tools.
 */
export function advisorToolsPtcNotice(
  ctx: Context,
  agent: AdvisorAgent | undefined,
  mode: AdvisorToolsMode,
): string | undefined {
  if (mode === 'off') return undefined
  return isPtcRoot(rawAdvisorToolEntries(ctx, agent)) ? PTC_ADVISOR_TOOLS_NOTICE : undefined
}

/**
 * Resolve the advisor-visible tool schemas. `agent` (when provided) makes the
 * registry resolve the scoped view — exactly the tools that session's Agent
 * loop serves, honouring presets and restrict() filters.
 */
export function resolveAdvisorToolSchemas(
  ctx: Context,
  agent: AdvisorAgent | undefined,
  mode: AdvisorToolsMode,
): AdvisorToolSchema[] {
  if (mode === 'off') return []
  const schemas = rawAdvisorToolEntries(ctx, agent)
  // PTC's only entry is a program, not one of the ordinary tools the advisor
  // calls by name. Do not advertise it as tool calling; surface a clear notice.
  if (isPtcRoot(schemas)) return []
  let list: readonly unknown[] = schemas
  if (mode === 'readonly') {
    list = schemas.filter(
      (schema) =>
        typeof schema === 'object' &&
        schema !== null &&
        READONLY_TOOL_NAMES.has((schema as { name?: unknown }).name as never),
    )
  }
  return (list as AdvisorToolSchema[]).map((schema) => {
    const { name, description, parameters } = schema as {
      name: string
      description?: string
      parameters?: unknown
    }
    return {
      name,
      ...(typeof description === 'string' ? { description } : {}),
      ...(parameters === undefined ? {} : { parameters }),
    }
  })
}

/** Human-readable one-line summary of a tool result (for the thinking panel). */
export function summarizeToolResult(result: ToolExecutionResult): string {
  let text = ''
  if (result.isError) {
    text = `（错误）${result.error?.message ?? 'unknown'}`
  } else {
    const blocks = result.content ?? []
    text = blocks
      .map((block) => (typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string' ? block.text : ''))
      .join('')
      .trim()
    if (!text && result.value !== undefined) {
      try {
        text = JSON.stringify(result.value)
      } catch {
        text = String(result.value)
      }
    }
  }
  return text.length > TOOL_RESULT_MAX_CHARS ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}…（已截断）` : text
}

/**
 * Render an error together with its `cause` chain. DSH wraps a failed tool
 * invocation in `ToolBatchExecutionError` ("Tool batch execution failed") and
 * keeps the actionable reason in `cause`; showing only the outer message makes
 * every advisor tool failure undiagnosable. Bounded so a card row stays short.
 */
export function describeToolExecutionError(error: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code
      const message = current.message || current.name || 'Error'
      const prefix = current.name && current.name !== 'Error' && current.name !== message ? `${current.name}: ` : ''
      const suffix = typeof code === 'string' && code.length > 0 ? ` [${code}]` : ''
      parts.push(`${prefix}${message}${suffix}`)
    } else {
      parts.push(String(current))
    }
    current = (current as { cause?: unknown }).cause
  }
  const text = parts
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ← ')
  return text.length > 600 ? `${text.slice(0, 600)}…` : text
}

interface AdvisorToolBatchResult {
  readonly results: readonly { readonly callId: string; readonly result: ToolExecutionResult }[]
}

interface AdvisorToolsExecuteService {
  execute?: (input: unknown) => Promise<ToolExecutionResult | AdvisorToolBatchResult>
  /** Present on the 0.3.0 root-registry API, whose execute() takes a batch. */
  setRoot?: unknown
  /** Present on the 0.2.2 executor-provider API, whose execute() takes a batch. */
  resolve?: unknown
  setExecutor?: unknown
}

function isAdvisorToolBatchResult(
  value: ToolExecutionResult | AdvisorToolBatchResult,
): value is AdvisorToolBatchResult {
  return Array.isArray((value as AdvisorToolBatchResult).results)
}

/**
 * Execute one tool via the official pipeline (scoped dispatch when `agent` is
 * provided). Returns the model-facing text; never throws.
 */
export async function executeAdvisorTool(
  ctx: Context,
  agent: AdvisorAgent | undefined,
  call: AdvisorToolCall,
  signal?: AbortSignal,
): Promise<string> {
  const tools = (ctx as unknown as { tools?: AdvisorToolsExecuteService }).tools
  if (!tools?.execute) {
    return '（顾问工具执行不可用：当前环境未提供工具执行服务）'
  }
  let args: unknown = {}
  try {
    args = call.argumentsJson ? JSON.parse(call.argumentsJson) : {}
  } catch {
    return '（工具参数不是合法 JSON）'
  }
  try {
    const executionSignal = withTimeout(TOOL_EXEC_TIMEOUT_MS, signal)
    // DSH 0.2.2 and 0.3.0 both take a batch (`calls`); the single-call shape
    // leaves `calls` undefined and every invocation fails in the scheduler
    // before reaching the tool. `setRoot` (0.3.0 root registries) and
    // `resolve`/`setExecutor` (0.2.2 executor providers) are the runtime
    // capability markers; 0.2.1 and older keep the legacy single-call path.
    const batchApi =
      typeof tools.setRoot === 'function' ||
      (typeof tools.resolve === 'function' && typeof tools.setExecutor === 'function')
    if (batchApi) {
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson }],
        ...(agent === undefined ? {} : { agent }),
        signal: executionSignal,
      })
      if (!isAdvisorToolBatchResult(batch)) {
        return '（工具执行失败：宿主批次接口返回了无法识别的结果）'
      }
      const settled = batch.results.find((item) => item.callId === call.id) ?? batch.results[0]
      if (!settled) return '（工具执行失败：宿主没有返回该次调用的结果）'
      return summarizeToolResult(settled.result)
    }
    const result = await tools.execute({
      callId: call.id as never,
      name: call.name,
      arguments: args,
      ...(agent === undefined ? {} : { agent }),
      signal: executionSignal,
    })
    if (isAdvisorToolBatchResult(result)) {
      return '（工具执行失败：旧版工具接口返回了意外的批次结果）'
    }
    return summarizeToolResult(result)
  } catch (error) {
    const detail = describeToolExecutionError(error)
    console.warn(
      `[dsh-advisor-group] 顾问工具执行失败（${call.name}，agent=${agent === undefined ? 'none' : 'provided'}）：${detail}`,
    )
    return `（工具执行失败：${detail}）`
  }
}

/** One tool step surfaced as its own row (agent-loop style). */
export interface AdvisorToolStepEvent {
  kind: 'call' | 'result'
  name: string
  text: string
}

/**
 * Drive the tool-calling loop: stream with `tools` → execute every
 * model-requested call (each step surfaced via `onToolStep` as its own row) →
 * feed a compact "already executed" block back → repeat until the model
 * answers (or MAX_TOOL_ROUNDS, then one final no-tools round to force a text
 * answer).
 */
export async function runAdvisorToolLoop(
  tools: AdvisorToolSchema[],
  streamOnce: (tools: AdvisorToolSchema[], extraContext: string) => Promise<StreamOnceResult>,
  executeTool: (call: AdvisorToolCall) => Promise<string>,
  onToolStep: (step: AdvisorToolStepEvent) => void,
): Promise<{ content: string; truncated: StreamOnceResult['truncated'] }> {
  let extraContext = ''
  let truncated: StreamOnceResult['truncated']
  // Idempotency guard (advisor audit 7th round, P0): the final forced round may
  // restore the SAME text tool calls the model already made in an earlier round;
  // executing them again would duplicate side effects (writes/messages). Cache
  // by name+argumentsJson for the WHOLE invocation: reuse the outcome, never
  // re-execute.
  const executedMemo = new Map<string, string>()
  const executeDeduped = async (call: AdvisorToolCall): Promise<{ outcome: string; reused: boolean }> => {
    const key = `${call.name}:${call.argumentsJson}`
    const cached = executedMemo.get(key)
    if (cached !== undefined) {
      console.warn(`[dsh-advisor-group] 同参工具调用去重（复用已执行结果）：${call.name}`)
      return { outcome: cached, reused: true }
    }
    const outcome = await executeTool(call)
    executedMemo.set(key, outcome)
    return { outcome, reused: false }
  }
  /** Result fed back to the model: capped so extraContext never balloons
   *  (display rows keep their own 240-char preview). */
  const capOutcome = (outcome: string): string => (outcome.length > 800 ? `${outcome.slice(0, 800)}…` : outcome)
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const result = await streamOnce(tools, extraContext)
    if (result.toolCalls.length === 0) {
      return { content: result.content, truncated: result.truncated }
    }
    truncated = result.truncated ?? truncated
    const executed: string[] = []
    for (const call of result.toolCalls) {
      const argsPreview = call.argumentsJson.length > 120 ? `${call.argumentsJson.slice(0, 120)}…` : call.argumentsJson
      onToolStep({ kind: 'call', name: call.name, text: argsPreview || '无参数' })
      // Audit trail for elevated scopes ('all' exposes writable/execution tools).
      if (!READONLY_TOOL_NAMES.has(call.name)) {
        console.warn(`[dsh-advisor-group] 顾问调用非只读工具（${call.name}）：`, argsPreview)
      }
      const { outcome, reused } = await executeDeduped(call)
      if (outcome.trim()) {
        const flat = outcome.replace(/\n+/g, ' ').trim()
        const preview = flat.length > 240 ? `${flat.slice(0, 240)}…` : flat
        onToolStep({ kind: 'result', name: call.name, text: `${reused ? '（复用已执行结果）' : ''}${preview}` })
      }
      executed.push(`- ${call.name}${call.argumentsJson ? ` 参数：${call.argumentsJson.slice(0, 200)}` : ''}\n结果：${capOutcome(outcome)}`)
    }
    extraContext = `${extraContext}\n\n【顾问已执行工具】\n${executed.join('\n\n')}`
  }
  // Max rounds reached: one final round WITHOUT tools to force a textual answer.
  const final = await streamOnce([], extraContext)
  if (final.toolCalls.length > 0) {
    // Standard agent-loop behavior: restored text tool calls (DeepSeek DSML /
    // deepseek-v4-pro echoes its requests as text) are still EXECUTED — feed
    // the results back and force ONE more no-tools round so the model can give
    // a real answer. Bounded: exactly one extra round, no recursion; same-arg
    // calls reuse the memoized outcome (no duplicate side effects).
    const executed: string[] = []
    for (const call of final.toolCalls) {
      const argsPreview = call.argumentsJson.length > 120 ? `${call.argumentsJson.slice(0, 120)}…` : call.argumentsJson
      onToolStep({ kind: 'call', name: call.name, text: argsPreview || '无参数' })
      if (!READONLY_TOOL_NAMES.has(call.name)) {
        console.warn(`[dsh-advisor-group] 顾问调用非只读工具（${call.name}）：`, argsPreview)
      }
      const { outcome, reused } = await executeDeduped(call)
      if (outcome.trim()) {
        const flat = outcome.replace(/\n+/g, ' ').trim()
        const preview = flat.length > 240 ? `${flat.slice(0, 240)}…` : flat
        onToolStep({ kind: 'result', name: call.name, text: `${reused ? '（复用已执行结果）' : ''}${preview}` })
      }
      executed.push(`- ${call.name}${call.argumentsJson ? ` 参数：${call.argumentsJson.slice(0, 200)}` : ''}\n结果：${capOutcome(outcome)}`)
    }
    const final2 = await streamOnce([], `${extraContext}\n\n【顾问已执行工具】\n${executed.join('\n\n')}`)
    return { content: final2.content, truncated: final2.truncated ?? final.truncated ?? truncated }
  }
  return { content: final.content, truncated: final.truncated ?? truncated }
}
