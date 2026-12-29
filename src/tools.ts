import { defineTool } from '@deepseek-ai/dsh-tools'
import { advisorsMissingModel } from './model-validation'
import { appendShadowSample, type ShadowSample } from './shadow'
import { classifyRequest } from './classifier'
import { classifyWithJev, jevConfigured, routeWithJev, type JevClassificationResult } from './providers/jev'
import type { AdvisorGroupService } from './service'
import { appendAdvisorStart, appendAskAnswer, appendAskStart } from './session-log'
import {
  askSession,
  logJevDecision,
  probeWaitingBody,
  provisionalBodySection,
  registeredSessionIds,
  sessionDisplayName,
  ASK_WAIT_DEFAULT_MS,
  ASK_WAIT_MAX_MS,
  getSessionController,
  askStoreRoot,
  renderAskResult,
  type AskCardDelivery,
  type AskCardSettle,
  type AskReply,
  type CrossSessionController,
  type CrossSessionLogEvent,
  type CrossSessionSummary,
} from './cross-session'
import {
  isSessionExcluded,
  loadAliases,
  routeSessionsWithEngine,
  type ExcludableSession,
  type JevRouter,
  type RouteCandidate,
} from './session-router'
import type { ConsultSession, ConsultSummary } from './types'
import type { Config } from './config'
import { findCorpsSession, loadCorpsCards } from './corps'
import { buildSessionRoster, renderRoster, shortSessionName, withSessionLogSizes, type RosterRow, type RosterSource } from './session-roster'
import { listAskRecords, pruneAskRecords, readAskRecord, reconcileStaleAsk, writeAskRecord, type AskRecord } from './ask-store'
import { askSessions } from './multi-ask'
import type { Session } from '@deepseek-ai/dsh-session'

export function registerAdvisorTools(
  service: AdvisorGroupService,
  ctx?: unknown,
): Array<ReturnType<typeof defineTool>> {
  const askAdvisors = defineTool({
    name: 'ask_advisors',
    description:
      'Consult configured expert advisor models when the question is professional, long-tail world knowledge, high-risk, or the main model is uncertain. ALWAYS provide context with (a) a brief overview of the current project and (b) concrete details of the problem, including what has been tried and what went wrong. Also call immediately when the user @顾问群 or repeats the same question three times without resolution. Do NOT use for simple facts that web search can answer. Starting a new consultation runs the auto-deepen pipeline: up to maxRounds rounds of [driver deep-question → advisor A → advisor B (sees A) → advisor C (sees A+B) → …], closed by a driver-generated conclusion.',
    parameters: {
      question: { type: 'string', description: 'The question to ask the advisors. Required when starting a new consultation.' },
      context: { type: 'string', description: 'Required background: (a) current project overview (domain/goal/stack/constraints) and (b) problem details (steps tried, expected vs actual, errors). Write "该项背景未知" for anything unknown; never leave it empty.' },
      sessionId: { type: 'string', description: 'Existing consultation session id to continue.' },
      followUp: { type: 'string', description: 'Follow-up question to send to the advisors in an existing session.' },
      advisorIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional advisor ids to include; defaults to all configured advisors (capped by maxAdvisorsPerCall).',
      },
      confidence: {
        type: 'number',
        // NOTE: dsh-tools value schema DSL does not support minimum/maximum
        // (author keys limited to type/enum/const + annotations). Range is
        // enforced in execute() below.
        description: 'Optional self-assessed confidence 0-1. Values below the configured threshold escalate even without domain keywords.',
      },
      questionEn: {
        type: 'string',
        description:
          'Optional self-contained English gist of the question plus key background. Used as the Jev pre-classification input only when the「Jev 英文判定」setting is enabled; the displayed question, session records, and duplicate detection always keep using question/context in Chinese. Omit it otherwise.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          advice: { type: 'string', required: true },
          skipped: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.advice }],
    },
    async execute(args, exec) {
      const cfg = service.getConfig()
      if (args.confidence !== undefined && (args.confidence < 0 || args.confidence > 1)) {
        return {
          sessionId: '',
          advice: 'confidence 参数必须在 0-1 之间。',
          skipped: true,
          reason: 'invalid-confidence',
        }
      }
      if (!service.isEnabled()) {
        return {
          sessionId: '',
          advice: '顾问群插件已禁用。请先调用 toggle_advisor_group 启用。',
          skipped: true,
          reason: 'disabled',
        }
      }

      if (cfg.advisors.length === 0) {
        return {
          sessionId: '',
          advice: '顾问群尚未配置任何顾问。请先到 设置 → 插件 → 顾问群 添加顾问。',
          skipped: true,
          reason: 'no-advisors',
        }
      }

      const withoutModel = advisorsMissingModel(cfg)
      if (withoutModel.length > 0) {
        return {
          sessionId: '',
          advice: `顾问群中有 ${withoutModel.length} 位顾问未配置模型（${withoutModel
            .map((a) => a.name)
            .join('、')}）。请先到 设置 → 插件 → 顾问群 补全模型后再发起，避免整轮调用失败。`,
          skipped: true,
          reason: 'advisor-model-missing',
        }
      }

      const sessionLog = exec.agent?.session
      const questionText = typeof args.question === 'string' ? args.question : ''
      const contextText = typeof args.context === 'string' ? args.context : ''
      const mentionedAdvisorGroup = /@顾问群|@顧問群/.test(`${questionText}\n${contextText}`)
      const repeatPressure = service.getRepeatPressure(sessionLog?.id)
      const repeatCount = repeatPressure?.count ?? 0
      const forcedByRepeat = repeatCount >= 3
      // Measurement (2026-09-29, advisor-review ruling): one shadow sample per
      // routing decision, written where the branch resolves so `launched` states
      // the real outcome instead of copying `shouldEscalate`. Forced runs
      // (@ mention / repeat escalation) get a bypass sample, because a repeat
      // escalation is direct evidence that earlier turns should have called.
      let shadow: Omit<ShadowSample, 'launched'> | undefined
      let shadowWritten = false
      const recordShadow = (launched: boolean) => {
        if (!shadow || shadowWritten) return
        shadowWritten = true
        appendShadowSample({ ...shadow, launched })
      }

      // Continue an existing interactive consultation with a follow-up question.
      if (args.sessionId) {
        if (!args.followUp) {
          return {
            sessionId: args.sessionId,
            advice: '继续追问需要提供 followUp 参数。',
            skipped: true,
            reason: 'missing-follow-up',
          }
        }
        const session = service.getSession(args.sessionId)
        if (!session) {
          return {
            sessionId: args.sessionId,
            advice: '顾问群会话不存在或已过期，请重新发起 ask_advisors。',
            skipped: true,
            reason: 'session-not-found',
          }
        }
        if (service.isSessionRunning(session.id)) {
          return {
            sessionId: session.id,
            advice: '该顾问群会话正在运行中，请等本轮结束后再追问。',
            skipped: true,
            reason: 'session-running',
          }
        }
        if (service.hasReachedMaxRounds(session)) {
          return {
            sessionId: session.id,
            advice: '本轮已是顾问群讨论的最后一轮，请综合现有顾问意见给出最终答复，不要再追问。',
            skipped: true,
            reason: 'max-rounds-reached',
          }
        }
        service.appendFollowUp(session.id, args.followUp, sessionLog)
        const summary = await service.runOneRoundAndSummarize(session, exec.signal, sessionLog, exec.agent)
        const canContinue = !service.hasReachedMaxRounds(session)
        return {
          sessionId: session.id,
          advice:
            formatConversation(session) +
            formatRiskNotes(summary) +
            (canContinue
              ? '\n\n（如需继续，可再次传入 sessionId 和 followUp 追问。）'
              : '\n\n（讨论轮数已达上限，请综合顾问意见给出最终答复。）'),
          skipped: false,
        }
      }

      if (!args.question) {
        return {
          sessionId: '',
          advice: '发起新讨论需要提供 question 参数。',
          skipped: true,
          reason: 'missing-question',
        }
      }

      if (cfg.trigger.requireClassifier && !mentionedAdvisorGroup && !forcedByRepeat) {
        let classification
        let jevResult: JevClassificationResult | undefined
        let jevError: string | undefined
        let jevLatencyMs: number | undefined
        const jev = cfg.trigger.jev
        if (jev?.enabled) {
          const jevStartedAt = Date.now()
          try {
            jevResult = await classifyWithJev(
              args.question,
              args.context,
              cfg.advisors,
              jev,
              exec.signal,
              typeof args.questionEn === 'string' ? args.questionEn : undefined,
            )
            classification = jevResult
          } catch (error) {
            if (exec.signal.aborted) throw error
            jevError = error instanceof Error ? error.message : String(error)
            console.warn(
              '[dsh-advisor-group] Jev 分类失败，回退到本地分类器：',
              sessionLog?.id ?? 'no-session',
              jevError,
            )
          } finally {
            jevLatencyMs = Date.now() - jevStartedAt
          }
        }
        classification ??= classifyRequest(
            args.question,
            args.context,
            cfg.advisors,
            args.confidence,
            cfg.trigger.confidenceThreshold,
          )
        // Shadow sample: every judged verdict, for threshold tuning. Fire-and-
        // forget; never influences behavior.
        shadow = {
          ts: Date.now(),
          question: args.question,
          ...(typeof args.confidence === 'number' ? { confidence: args.confidence } : {}),
          shouldEscalate: classification.shouldEscalate,
          reason: classification.reason,
          suggestWebSearch: classification.suggestWebSearch,
          // Jev succeeded only when its verdict survived; otherwise this line
          // documents the local classifier (and `jevError` says why).
          provider: jevResult ? 'jev' : 'local',
          ...(jevError === undefined ? {} : { jevError }),
          ...(jevLatencyMs === undefined ? {} : { jevLatencyMs }),
          ...(repeatCount > 0 ? { repeatCount } : {}),
          ...(jevResult?.rawAnswers ? { scores: jevResult.rawAnswers } : {}),
          ...(jevResult?.model ? { model: jevResult.model } : {}),
        }
        if (!classification.shouldEscalate) {
          recordShadow(false)
          if (classification.suggestWebSearch && cfg.trigger.allowWebFallback) {
            return {
              sessionId: '',
              advice: `前置分类器建议不启动顾问群：${classification.reason}`,
              skipped: true,
              reason: 'web-search-recommended',
            }
          }
          return {
            sessionId: '',
            advice: `前置分类器建议不启动顾问群：${classification.reason}`,
            skipped: true,
            reason: 'classifier-rejected',
          }
        }
      } else if (cfg.trigger.requireClassifier) {
        // The gate never judged this call: either the user typed @顾问群, or the
        // same question came back a third time. Record it — a repeat escalation
        // means the earlier turns should have called and did not.
        shadow = {
          ts: Date.now(),
          question: args.question,
          shouldEscalate: true,
          reason: mentionedAdvisorGroup
            ? '用户点名 @顾问群，跳过前置分类器。'
            : `同一问题已重复 ${repeatCount} 次，强制升级跳过前置分类器。`,
          suggestWebSearch: false,
          provider: 'bypass',
          bypass: mentionedAdvisorGroup ? 'mention' : 'repeat',
          repeatCount,
        }
      }

      if (args.advisorIds && args.advisorIds.length > 0) {
        const configuredIds = new Set(cfg.advisors.map((advisor) => advisor.id))
        const matched = args.advisorIds.filter((id) => configuredIds.has(id))
        if (matched.length === 0) {
          recordShadow(false)
          return {
            sessionId: '',
            advice: '未匹配到任何指定顾问，请检查 advisorIds 是否与设置中的顾问 id 一致。',
            skipped: true,
            reason: 'no-matching-advisors',
          }
        }
      }

      const costGuard = service.tryStartConsultation()
      if (!costGuard.ok) {
        recordShadow(false)
        return {
          sessionId: '',
          advice: costGuard.reason,
          skipped: true,
          reason: 'daily-limit-reached',
        }
      }

      const session = service.createSession(
        args.question,
        args.context,
        args.advisorIds,
        sessionLog ? sessionLog.header.cwd : undefined,
        sessionLog ? sessionLog.id : undefined,
      )
      if (sessionLog) appendAdvisorStart(sessionLog, session)
      recordShadow(true)
      // Auto-deepen pipeline (2026-09-05): one call runs the whole consultation
      // — up to maxRounds rounds of [driver deep-question → A → B(sees A) →
      // C(sees A+B) …], closed by a driver-generated conclusion.
      const summary = await service.runAutoPipeline(session, exec.signal, sessionLog, exec.agent)
      return {
        sessionId: session.id,
        advice:
          formatConversation(session) +
          (summary.conclusion ? `\n\n【综合结论】\n${summary.conclusion}` : '') +
          formatRiskNotes(summary) +
          (service.hasReachedMaxRounds(session)
            ? '\n\n（已达设置的最大讨论轮数，请参考上述顾问意见与综合结论给出最终答复。）'
            : ''),
        skipped: false,
      }
    },
  })

  const toggleAdvisorGroup = defineTool({
    name: 'toggle_advisor_group',
    description: 'Enable or disable the advisor group plugin at runtime. Omit enabled to toggle the current state.',
    parameters: {
      enabled: { type: 'boolean', description: 'Optional desired state.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `顾问群插件已${value.enabled ? '启用' : '禁用'}。` }],
    },
    async execute(args) {
      const next = typeof args.enabled === 'boolean' ? args.enabled : !service.isEnabled()
      const enabled = await service.toggleEnabled(next)
      return { enabled }
    },
  })

  const askSessionTool = defineTool({
    name: 'ask_session',
    description:
      'Ask another EXISTING ordinary session (another window/tab the user opened) a question, wake it, and return what that session said. Use ONLY when the user explicitly asks to ask another session/window (「去问另一个会话」「问一下那个窗口」). It wakes the target session and consumes its quota. The returned text is NOT a one-to-one reply: it is everything the target said between the delivery receipt and its next whole-session idle, so never present it as "the answer to my message". When the target title is ambiguous you MUST return the candidates and let the user choose — never guess. Never use it for subagent sessions or for yourself.',
    parameters: {
      target: {
        type: 'string',
        description:
          'The target session, named the way the user names it: its exact title as shown in the session list (the session name in the sidebar), a natural partial name, a full sessionId, or an exact advisor-corps role name (see list_sessions). A title or the workspace/directory name is usually enough (「极简遥控器」 matches sessions under I:\\极简遥控器\\…). An exact role name resolves to the session it is assigned to and takes precedence over a same-named title. One unique match is used directly; several matches return the candidates (running / most recently active first) and a miss returns the recent sessions — both for the USER to choose: never guess, and do NOT search session logs or directories for session ids.',
        // Optional on purpose: omit it (with routing enabled) to get candidates.
      },
      question: {
        type: 'string',
        description: 'The question to hand over. It is permanently recorded in the target session log, so write it self-contained.',
        required: true,
      },
      context: {
        type: 'string',
        description:
          'Optional background the target needs. Default: none. Anything sent here stays in the target session log forever, so send only what is necessary.',
      },
      questionEn: {
        type: 'string',
        description:
          'Optional one-line English gloss of the question. Sent to the Jev routing engine as extra context when 「路由方式」 is Jev; the question, the candidates and every session record keep the original language.',
      },
      waitMs: {
        type: 'number',
        description: `How long to wait for the target to finish, in milliseconds (default ${ASK_WAIT_DEFAULT_MS}, max ${ASK_WAIT_MAX_MS}). On timeout the already-collected text is returned and the target is NOT interrupted. The delivered ask then continues in the background for another wait window: it is readable with ask_result and a completed answer is copied back, so do NOT send the same question again.`,
      },
      detach: {
        type: 'boolean',
        description:
          'Deliver without waiting: return immediately with an askId, then read the answer later with ask_result. Use it when the other session may take minutes, so this turn is not blocked. When detach is omitted, passing waitMs means wait; pass only one of them.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          target: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessionId: { type: 'string', required: true },
              name: { type: 'string', required: true },
            },
          },
          delivered: { type: 'string', enum: ['native', 'fallback'] },
          detached: { type: 'boolean' },
          askId: { type: 'string' },
          interval: {
            type: 'object',
            additionalProperties: false,
            properties: {
              from: { type: 'string', required: true },
              // The enforced schema subset has one scalar `type` per node, so a
              // nullable ISO time is expressed as string-or-null.
              to: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              endedBecause: { type: 'string', enum: ['idle', 'timeout', 'error', 'detached'], required: true },
            },
            required: true,
          },
          answer: { type: 'string', required: true },
          status: { type: 'string', enum: ['ok', 'partial', 'failed'] },
          reply: {
            type: 'object',
            additionalProperties: false,
            properties: {
              conclusion: { type: 'string' },
              basis: { type: 'string' },
              uncertainty: { type: 'string' },
            },
          },
          note: { type: 'string', required: true },
          error: { type: 'string' },
          message: { type: 'string' },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                hint: { type: 'string', required: true },
                /** Display-only fields that tell identical titles apart. */
                cwd: { type: 'string' },
                age: { type: 'string' },
              },
            },
          },
          routeCandidates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                score: { type: 'number', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) =>
        value.ok === true
          ? renderAskResult({
              answer: String(value.answer ?? ''),
              note: String(value.note ?? ''),
              targetName: String((value.target as { readonly name?: unknown } | undefined)?.name ?? ''),
              askId: String(value.askId ?? ''),
              ...(value.status === 'ok' || value.status === 'partial' || value.status === 'failed'
                ? { status: value.status }
                : {}),
              ...(value.reply === null || typeof value.reply !== 'object'
                ? {}
                : { reply: value.reply as AskReply }),
            })
          : [
              {
                type: 'text',
                // The refusal message already carries the candidate block
                // (name · sessionId · cwd · 多久前, capped + summarized).
                text: `【ask_session 未完成：${String(value.error ?? 'unknown')}】\n${String(value.message ?? '')}${renderRouteCandidates(value.routeCandidates)}`,
              },
            ],
    },
    async execute(args, exec) {
      const swarm = service.getConfig().swarm
      if (swarm.enabled === false) {
        return {
          ok: false,
          error: 'swarm-disabled',
          message: SWARM_DISABLED_MESSAGE,
          answer: '',
          note: '',
          interval: errorInterval(),
        }
      }

      // Sessions the user excluded from the swarm: never candidates, never
      // delivered to; naming one explicitly gets its own refusal.
      const hidden = exclusionEntries(swarm)

      const controller = getSessionController(ctx)
      if (!controller) {
        return {
          ok: false,
          error: 'service-missing',
          message:
            '此功能需要较新的 DSH 宿主：当前宿主没有提供 sessionController 服务，无法向其他会话投递问题。',
          answer: '',
          note: '',
          interval: errorInterval(),
        }
      }

      const session = exec.agent?.session ?? getCurrentSessionFrom(exec)
      const sessionId = session?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return {
          ok: false,
          error: 'service-missing',
          message: '无法确定当前会话的身份（工具执行上下文没有暴露会话），已拒绝投递。',
          answer: '',
          note: '',
          interval: errorInterval(),
        }
      }

      const question = typeof args.question === 'string' ? args.question : ''
      const context = typeof args.context === 'string' ? args.context : undefined

      let senderName = '未命名会话'
      let listedItems: readonly CrossSessionSummary[] = []
      try {
        const listed = await controller.list({}, exec.signal)
        listedItems = listed.items
        const own = listed.items.find((item) => item.sessionId === sessionId)
        if (own) senderName = sessionDisplayName(own)
      } catch {
        // Naming is cosmetic: a failed list must not block the ask.
      }

      // Keyword routing: a question with no named session gets candidates for
      // the user to pick instead of a blind delivery. Pure text scoring, no
      // model call, and this branch NEVER delivers. A candidate list is never
      // auto-picked: choosing the session stays the user's act.
      const targetText = typeof args.target === 'string' ? args.target.trim() : ''
      // Advisor corps: an exact role name resolves to that session id before the
      // ordinary title/cwd/id matcher runs. A card name that does not resolve
      // falls through unchanged, so every previous spelling keeps working.
      const corpsTarget = targetText.length > 0 ? findCorpsSession(loadCorpsCards(), targetText) : undefined
      if (targetText.length === 0 && swarm.routingEnabled !== false) {
        // Sessions no workspace registers (and swarm-excluded ones) are dropped
        // before recall, so they can never be a candidate and any alias pointing
        // at one is dropped with the roster.
        const registered = registeredSessionIds(ctx)
        const roster = visibleRosterSessions(listedItems, swarm.rosterIncludeSubagents).filter(
          (row) =>
            (registered === undefined || registered.has(row.sessionId)) &&
            !isSessionExcluded(hidden, { sessionId: row.sessionId, names: [sessionDisplayName(row)] }),
        )
        // Local scoring always runs (recall + safety net); the selected engine
        // may re-rank it. Every Jev failure falls back to this local order.
        const routeCandidates = await routeSessionsWithEngine(withSessionLogSizes(roster), question, {
          topN: swarm.routingTopN,
          aliases: knownRoutingAliases(routingAliasFile(), roster),
          currentSessionId: sessionId,
          engine: swarm.routingEngine === 'jev' ? 'jev' : 'local',
          exclude: hidden,
          questionEn: typeof args.questionEn === 'string' ? args.questionEn : undefined,
          jev: routingJevRouter(service.getConfig().trigger.jev, exec.signal),
          log: logJevDecision,
        })
        if (routeCandidates.length > 0) {
          return {
            ok: false,
            error: 'target-unspecified',
            message:
              '没有指定会话。下面按问题匹配出的候选，请让用户挑一个（或直接点名会话）再投递。',
            answer: '',
            note: '',
            interval: errorInterval(),
            routeCandidates: markRecentAsks(routeCandidates, sessionId),
          }
        }
      }

      // Cross-session card: append start/end events to this session's log so
      // the client assembles the chat-group card exactly like the advisor
      // flow. Card writes are cosmetic — never let them break the ask.
      const cardLog = session
      const onDelivered = (info: AskCardDelivery): void => {
        if (!cardLog) return
        try {
          appendAskStart(cardLog, info)
        } catch (error) {
          console.warn('[dsh-advisor-group] 跨会话卡片（开始）写入失败：', error)
        }
      }
      const onSettled = (info: AskCardSettle): void => {
        if (!cardLog) return
        try {
          appendAskAnswer(cardLog, info)
        } catch (error) {
          console.warn('[dsh-advisor-group] 跨会话卡片（结束）写入失败：', error)
        }
      }

      const answerMode = resolveAskDefaults(args, swarm)
      const value = (await askSession(ctx, exec.signal, {
        onDelivered,
        onSettled,
        currentSessionId: sessionId,
        senderName,
        currentEvents: readCurrentEvents(session),
        target: corpsTarget ?? targetText,
        question,
        context,
        waitMs: answerMode.waitMs,
        detach: answerMode.detach,
        exclude: hidden,
        deliverBack: swarm.deliverBack !== false,
        log: (message) => console.log(`[dsh-advisor-group] ask_session: ${message}`),
      })) as Record<string, unknown>

      if (value.ok !== true) {
        return {
          ok: false,
          error: String(value.error ?? 'delivery-failed'),
          message: String(value.message ?? ''),
          ...(Array.isArray(value.candidates) ? { candidates: value.candidates } : {}),
          answer: '',
          note: '',
          interval: errorInterval(),
        }
      }
      return {
        ok: true,
        target: value.target as { sessionId: string; name: string },
        delivered: value.delivered as 'native' | 'fallback',
        askId: String(value.askId ?? ''),
        interval: value.interval as {
          from: string
          to: string | null
          endedBecause: 'idle' | 'timeout' | 'error' | 'detached'
        },
        answer: String(value.answer ?? ''),
        ...(value.status === 'ok' || value.status === 'partial' || value.status === 'failed'
          ? { status: value.status as 'ok' | 'partial' | 'failed' }
          : {}),
        ...(value.detached === true ? { detached: true } : {}),
        ...(value.reply === null || typeof value.reply !== 'object'
          ? {}
          : { reply: value.reply as AskReply }),
        note: String(value.note ?? ''),
      }
    },
  })

  /**
   * Batch fan-out: one question to 1–8 sessions in one call. Each target gets
   * its own askId and AskRecord (ask_result keeps working); unnamed, ambiguous,
   * excluded or guard-rejected targets are skipped with a reason, never guessed.
   */
  const askSessionsTool = defineTool({
    name: 'ask_sessions',
    description:
      'Ask ONE question to 1–8 existing sessions in a single call and collect the results. targets uses the same spelling as ask_session (exact sessionId, exact title, or a natural partial name). mode "all" (default) waits until every target settles or its own ceiling passes; mode "any" returns as soon as the first target settles while the others keep running in the background (their ask_result records still settle). There is NO routing here: an unnamed or ambiguous target is skipped with a reason instead of being guessed. Every delivered target gets its own askId; read a later result with ask_result.',
    parameters: {
      targets: {
        type: 'array',
        items: { type: 'string' },
        description:
          'The sessions to ask, 1–8 entries, same spelling as ask_session (exact id, exact title, exact advisor-corps role name, or a natural partial name). Duplicates collapse into one; unresolvable or excluded targets are skipped with a reason.',
        required: true,
      },
      question: {
        type: 'string',
        description:
          'The question to hand to every target. It is permanently recorded in each target session log, so write it self-contained.',
        required: true,
      },
      context: {
        type: 'string',
        description:
          'Optional background every target needs. Default: none. Anything sent here stays in every target session log forever, so send only what is necessary.',
      },
      mode: {
        type: 'string',
        enum: ['all', 'any'],
        description:
          'all (default): wait for every target. any: return at the first settled target; the rest keep running in the background.',
      },
      waitMs: {
        type: 'number',
        description: `Per-target wait ceiling in milliseconds (default ${ASK_WAIT_DEFAULT_MS}, max ${ASK_WAIT_MAX_MS}). A ceiling stops only this call's wait; the target turn is never cancelled.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          count: { type: 'number', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                askId: { type: 'string', required: true },
                state: { type: 'string', enum: ['done', 'timeout', 'error'], required: true },
                answer: { type: 'string', required: true },
                status: { type: 'string', enum: ['ok', 'partial', 'failed'] },
                note: { type: 'string' },
                error: { type: 'string' },
              },
            },
          },
          skipped: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                target: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const results = Array.isArray(value.results) ? (value.results as Array<Record<string, unknown>>) : []
        const skipped = Array.isArray(value.skipped) ? (value.skipped as Array<Record<string, unknown>>) : []
        const stateLabel: Record<string, string> = { done: '已完成', timeout: '超时', error: '出错' }
        const blocks = results.map((row) => {
          const head = `- ${String(row.name ?? '')} · ${stateLabel[String(row.state ?? '')] ?? String(row.state ?? '')}`
          const answer = String(row.answer ?? '').trim()
          const note = String(row.note ?? '').trim()
          const error = String(row.error ?? '').trim()
          const body = answer.length > 0 ? answer : error.length > 0 ? `错误：${error}` : note
          return `${head}\n  ${body}`.trimEnd()
        })
        if (skipped.length > 0) {
          blocks.push(
            '跳过：',
            ...skipped.map((row) => {
              // Skip reasons may carry the multi-line candidate block; indent
              // continuation lines so each skip stays one readable entry.
              const reason = String(row.reason ?? '').split('\n').join('\n  ')
              return `- ${String(row.target ?? '')}：${reason}`
            }),
          )
        }
        return [{ type: 'text', text: blocks.length > 0 ? blocks.join('\n') : '没有投递任何会话。' }]
      },
    },
    async execute(args, exec) {
      const swarm = service.getConfig().swarm
      const session = exec.agent?.session ?? getCurrentSessionFrom(exec)
      const sessionId = session?.id
      const corpsCards = loadCorpsCards()
      return await askSessions(ctx, exec.signal, {
        currentSessionId: typeof sessionId === 'string' ? sessionId : '',
        currentEvents: readCurrentEvents(session),
        targets: Array.isArray(args.targets)
          ? args.targets.map((target) => {
              const text = typeof target === 'string' ? target : ''
              return findCorpsSession(corpsCards, text) ?? text
            })
          : [],
        question: typeof args.question === 'string' ? args.question : '',
        context: typeof args.context === 'string' ? args.context : undefined,
        mode: args.mode === 'any' ? 'any' : 'all',
        waitMs: typeof args.waitMs === 'number' ? args.waitMs : undefined,
        defaultWaitMs: swarm.defaultWaitMs,
        exclude: exclusionEntries(swarm),
        swarmEnabled: swarm.enabled !== false,
        deliverBack: swarm.deliverBack !== false,
        log: (message) => console.log(`[dsh-advisor-group] ask_sessions: ${message}`),
      })
    },
  })

  /**
   * Session roster: the read-only map the model needs before it can hand work
   * to a peer. Titles come from the host's `title` projection (the name the
   * session list shows), so no session-id hunting is required.
   */
  const listSessionsTool = defineTool({
    name: 'list_sessions',
    description:
      'List the sessions this host knows: the title shown in the session list, its sessionId, working directory, how long ago it was active, whether it is running, and its advisor-corps role name and duty when assigned. Use it when the user names a session but you are unsure which one they mean, when you want to address a member by role name, or after ask_session returns target-not-found / target-ambiguous — show the rows to the user instead of digging session ids out of log files. Read-only: it never wakes a session and costs no model call.',
    parameters: {
      query: {
        type: 'string',
        description:
          'Optional case-insensitive filter over the session title, its working directory, or its activity hint. Empty lists the most recent sessions (running first).',
      },
      limit: {
        type: 'number',
        description: 'Maximum rows (default 30, clamped to 1–50).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          count: { type: 'number', required: true },
          sessions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                cwd: { type: 'string' },
                updatedAt: { type: 'number', required: true },
                running: { type: 'boolean', required: true },
                subagent: { type: 'boolean', required: true },
                hint: { type: 'string', required: true },
                // Diagnostic only: whether the row carried a real title. It is
                // deliberately absent from the rendered text.
                hasTitle: { type: 'boolean', required: true },
                // Advisor-corps identity, when this session has a card.
                roleName: { type: 'string' },
                duty: { type: 'string' },
                // Accumulated-context proxy (log bytes), when the host layout
                // let it be read; absent otherwise.
                sizeHint: { type: 'number' },
              },
            },
          },
          error: { type: 'string' },
          message: { type: 'string' },
          // Present only when a degradation changed what the list means.
          note: { type: 'string' },
        },
      },
      render: (args, value) =>
        value.ok === true
          ? [
              {
                type: 'text',
                text:
                  renderRoster(value.sessions as RosterRow[], {
                    filtered: String(args.query ?? '').trim().length > 0,
                  }) +
                  (typeof value.note === 'string' && value.note.length > 0 ? `\n\n${value.note}` : ''),
              },
            ]
          : [
              {
                type: 'text',
                text: `【list_sessions 失败：${String(value.error ?? 'unknown')}】\n${String(value.message ?? '')}`,
              },
            ],
    },
    async execute(args, exec) {
      const swarm = service.getConfig().swarm
      if (swarm.enabled === false) {
        return {
          ok: false,
          count: 0,
          sessions: [],
          error: 'swarm-disabled',
          message: SWARM_DISABLED_MESSAGE,
        }
      }
      const controller = getSessionController(ctx)
      if (controller === undefined) {
        return {
          ok: false,
          count: 0,
          sessions: [],
          error: 'service-missing',
          message: '宿主没有提供 sessionController，无法列出会话。',
        }
      }
      try {
        const listed = await controller.list({}, exec.signal)
        // The roster the model sees must match the routing pool: only sessions
        // some workspace registers (and not swarm-excluded) are shown.
        const registered = registeredSessionIds(ctx)
        const visible = listed.items.filter(
          (item) =>
            !isHiddenSession(swarm, item) &&
            (registered === undefined || registered.has(item.sessionId)),
        )
        const rows = buildSessionRoster(visible, {
          query: typeof args.query === 'string' ? args.query : '',
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          hideSubagents: swarm.rosterIncludeSubagents !== true,
        })
        // Same short display names the rendered text uses, so the structured
        // rows never show a full path twice for a title-less session.
        const corpsCards = loadCorpsCards()
        const sessions = rows.map((row) => {
          const card = corpsCards[row.sessionId]
          return {
            ...row,
            name: shortSessionName(row.name, row.cwd),
            ...(card === undefined ? {} : { roleName: card.name, duty: card.duty }),
          }
        })
        return {
          ok: true,
          count: sessions.length,
          sessions,
          // Degradation stays visible: without a registry the list cannot be
          // restricted to the sessions the sidebar shows.
          ...(registered === undefined
            ? { note: '当前宿主未提供工作区登记信息，名录未做「只显示侧栏可见会话」的过滤。' }
            : {}),
        }
      } catch (error) {
        return {
          ok: false,
          count: 0,
          sessions: [],
          error: 'list-failed',
          message: String(error instanceof Error ? error.message : error),
        }
      }
    },
  })

  /** Read back a detached ask (detach: true) — the async half of the pair. */
  const askResultTool = defineTool({
    name: 'ask_result',
    description:
      "Read the result of a detached ask_session (called with detach: true) or a synchronous ask whose wait hit its limit and continued in the background. Pass askId for one result, or omit it to list this session's recent asks. States: waiting (the peer is still working — this is NOT a failure and NOT a reason to ask again; the send was already durable), done (answer ready), timeout (the wait window ended; a partial answer may exist), error, interrupted (the host restarted while waiting, so the answer was never collected — check the target session or ask again). Read-only: it never wakes the target.",
    parameters: {
      askId: {
        type: 'string',
        description:
          'The askId returned by ask_session (detached, or timed out and still tracked). Omit it to list the recent asks this session started.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          count: { type: 'number', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                askId: { type: 'string', required: true },
                sessionId: { type: 'string' },
                targetSessionId: { type: 'string' },
                /** Inbound ask this one descends from (call-chain trace), when any. */
                parentAskId: { type: 'string' },
                from: { type: 'string' },
                status: { type: 'string', enum: ['ok', 'partial', 'failed'] },
                targetName: { type: 'string', required: true },
                question: { type: 'string', required: true },
                state: { type: 'string', required: true },
                createdAt: { type: 'number', required: true },
                settledAt: { type: 'number' },
                answer: { type: 'string' },
                reply: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    conclusion: { type: 'string' },
                    basis: { type: 'string' },
                    uncertainty: { type: 'string' },
                  },
                },
                note: { type: 'string' },
                error: { type: 'string' },
                /** Display only: body probed from a still-waiting target. */
                provisional: { type: 'string' },
                /** True when the settled answer was copied back automatically. */
                deliveredBack: { type: 'boolean' },
                /** Why the automatic copy-back did not happen, when it failed. */
                deliverBackNote: { type: 'string' },
              },
            },
          },
          error: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.ok !== true) {
          return [
            {
              type: 'text',
              text: `【ask_result 失败：${String(value.error ?? 'unknown')}】\n${String(value.message ?? '')}`,
            },
          ]
        }
        const rows = Array.isArray(value.results) ? (value.results as AskRecord[]) : []
        if (rows.length === 0) return [{ type: 'text', text: '没有找到异步提问的结果。' }]
        return [{ type: 'text', text: renderAskRecords(rows) }]
      },
    },
    async execute(args, exec) {
      const swarm = service.getConfig().swarm
      if (swarm.enabled === false) {
        return {
          ok: false,
          count: 0,
          results: [],
          error: 'swarm-disabled',
          message: SWARM_DISABLED_MESSAGE,
        }
      }
      const session = getCurrentSessionFrom(exec)
      const sessionId = typeof session?.id === 'string' ? session.id : ''
      try {
        const dir = askStoreRoot()
        // Expired detached results are housekeeping: clamp the configured TTL
        // to a sane 1–720 hours, and a prune failure must never break the read.
        const ttlHours = Math.min(720, Math.max(1, Math.floor(swarm.resultTtlHours)))
        try {
          pruneAskRecords(dir, ttlHours * 3_600_000)
        } catch {
          // Ignore: pruning is best-effort by design.
        }
        const askId = typeof args.askId === 'string' ? args.askId.trim() : ''
        const records =
          askId.length > 0
            ? [readAskRecord(dir, askId)].filter((row): row is AskRecord => row !== undefined)
            : listAskRecords(dir, sessionId.length > 0 ? { sessionId } : undefined).slice(0, 20)
        // A waiting record may already have body text on the target's side (the
        // user sees it in their window long before the target's turn ends).
        // Probe read-only and attach it for display; the record itself is not
        // touched and its state stays `waiting`.
        const results = await withProvisionalBodies(getSessionController(ctx), records)
        // bootId/fromSeq are store bookkeeping for restart reconciliation, not
        // part of the tool contract; the schema forbids undeclared properties.
        const visible = results.map((row) => {
          const { bootId: _bootId, fromSeq: _fromSeq, ...rest } = row
          return rest
        })
        return { ok: true, count: visible.length, results: visible }
      } catch (error) {
        return {
          ok: false,
          count: 0,
          results: [],
          error: 'store-failed',
          message: String(error instanceof Error ? error.message : error),
        }
      }
    },
  })

  return [askAdvisors, toggleAdvisorGroup, askSessionTool, askSessionsTool, listSessionsTool, askResultTool]
}

/** A record plus the read-only provisional body probed for display. */
export type AskRecordRow = AskRecord & { readonly provisional?: string }

/**
 * Attach the provisional body to still-waiting records (display only). Skips
 * the probe entirely when the host exposes no session controller, and a failed
 * probe leaves the record unchanged, so the old output survives.
 */
async function withProvisionalBodies(
  controller: CrossSessionController | undefined,
  records: readonly AskRecord[],
): Promise<AskRecordRow[]> {
  return Promise.all(
    records.map(async (row) => {
      // A wait opened by an earlier host process can never settle: its loop is
      // gone with that process. Mark it instead of showing 「等待中」 forever.
      const stale = reconcileStaleAsk(row)
      if (stale !== undefined) {
        try {
          writeAskRecord(askStoreRoot(), stale)
        } catch (error) {
          console.warn('[dsh-advisor-group] 中断记录落盘失败：', error)
        }
        return { ...stale }
      }
      if (row.state !== 'waiting' || controller === undefined) return { ...row }
      const text = await probeWaitingBody(controller, row)
      return text === undefined ? { ...row } : { ...row, provisional: text }
    }),
  )
}

/** One compact block per detached ask result, for the model to read. */
export function renderAskRecords(rows: readonly AskRecordRow[]): string {
  const stateLabel: Record<AskRecord['state'], string> = {
    waiting: '等待中',
    done: '已完成',
    timeout: '超时',
    error: '出错',
    interrupted: '已中断',
  }
  return rows
    .map((row) => {
      const head = `- [${stateLabel[row.state]}] ${row.targetName} · askId=${row.askId}${
        row.deliveredBack === true ? ' · 已自动回送' : ''
      }`
      const parent = row.parentAskId === undefined ? '' : `  （由 ${row.parentAskId} 转问）`
      const question = `  问题：${row.question.replace(/\s+/gu, ' ').slice(0, 120)}`
      const backNote =
        row.deliverBackNote === undefined ? '' : `  回送说明：${row.deliverBackNote.replace(/\s+/gu, ' ')}`
      const body =
        row.reply !== undefined
          ? [
              row.reply.conclusion === undefined ? '' : `  结论：${row.reply.conclusion}`,
              row.reply.basis === undefined ? '' : `  依据：${row.reply.basis}`,
              row.reply.uncertainty === undefined ? '' : `  不确定：${row.reply.uncertainty}`,
            ]
              .filter((line) => line.length > 0)
              .join('\n')
          : row.answer !== undefined && row.answer.length > 0
            ? `  ${row.answer.slice(0, 600)}`
            : row.error !== undefined
              ? `  错误：${row.error}`
              : ''
      const provisional =
        row.provisional === undefined ? '' : (provisionalBodySection(row.provisional) ?? '')
      const provisionalLines =
        provisional.length === 0 ? [] : provisional.split('\n').map((line) => `  ${line}`)
      const note =
        row.note === undefined || row.note.length === 0
          ? ''
          : `  说明：${row.note.replace(/\s+/gu, ' ')}`
      return [head, parent, question, body, note, backNote, ...provisionalLines]
        .filter((line) => line.length > 0)
        .join('\n')
    })
    .join('\n\n')
}

/**
 * Current session id from the tool execution context. `exec.agent.session` is
 * the Agent on whose behalf the call runs (same access `ask_advisors` uses for
 * `exec.agent?.session`); the fallback covers hosts that only expose a raw
 * session object on the execution input.
 */
function getCurrentSessionFrom(exec: unknown): Session | undefined {
  return (exec as { readonly session?: Session } | undefined)?.session
}

/** Read this session's own log for the inbound-source / hop guard; empty on failure. */
function readCurrentEvents(session: Session | undefined): readonly CrossSessionLogEvent[] {
  try {
    return (session?.snapshotEvents() as readonly CrossSessionLogEvent[] | undefined) ?? []
  } catch {
    return []
  }
}

/** Empty interval carried on every not-ok result (no reply window ever opened). */
function errorInterval(): { from: string; endedBecause: 'error' } {
  return { from: new Date().toISOString(), endedBecause: 'error' }
}

/** Refusal text shared by the three cross-session tools when the swarm switch is off. */
const SWARM_DISABLED_MESSAGE = '蜂群模式已在设置里关闭（设置 → 插件 → 顾问群 → 全局蜂群）。'

/**
 * Effective ask mode: an argument the caller passes always wins; an omitted
 * one falls back to the configured default (`defaultMode` / `defaultWaitMs`).
 */
export function resolveAskDefaults(
  args: { readonly waitMs?: number; readonly detach?: boolean },
  swarm: Pick<Config['swarm'], 'defaultMode' | 'defaultWaitMs'>,
): { waitMs: number; detach: boolean } {
  const waitMs = typeof args.waitMs === 'number' ? args.waitMs : swarm.defaultWaitMs
  // An explicit detach wins. Otherwise a wait ceiling means the caller wants to
  // wait: `defaultMode` only applies when BOTH are omitted (see
  // SwarmConfig.defaultMode). Treating waitMs as merely the detached timeout
  // made a caller that asked to wait seven minutes get an instant askId.
  if (typeof args.detach === 'boolean') return { waitMs, detach: args.detach }
  if (typeof args.waitMs === 'number') return { waitMs, detach: false }
  return { waitMs, detach: swarm.defaultMode === 'detach' }
}

/**
 * Roster visibility: subagent sessions are dropped unless the setting lists
 * them. Pure, so the filter is testable without a host session controller.
 */
export function visibleRosterSessions<T extends RosterSource>(
  sessions: readonly T[],
  includeSubagents: boolean,
): readonly T[] {
  return includeSubagents ? sessions : sessions.filter((session) => session.origin !== 'subagent')
}

/** The exclusion entries from settings; anything malformed is ignored. */
function exclusionEntries(swarm: Config['swarm']): readonly string[] {
  return Array.isArray(swarm.routingExclude)
    ? swarm.routingExclude.filter((entry): entry is string => typeof entry === 'string')
    : []
}

/** The exclusion matcher's view of one listed session (title or fallback name). */
function excludableOf(summary: CrossSessionSummary): ExcludableSession {
  return { sessionId: summary.sessionId, names: [sessionDisplayName(summary)] }
}

/** True when this listed session is hidden by `swarm.routingExclude`. */
function isHiddenSession(swarm: Config['swarm'], summary: CrossSessionSummary): boolean {
  return isSessionExcluded(exclusionEntries(swarm), excludableOf(summary))
}

/** Alias file location: beside the detached ask records, under the plugin store. */
export function routingAliasFile(): string {
  return `${askStoreRoot()}/aliases.json`
}

/**
 * Alias map restricted to sessions that still exist. A remembered phrasing that
 * points at a deleted session is dropped here — the router never decides that.
 */
export function knownRoutingAliases(
  file: string,
  sessions: readonly RosterSource[],
): Record<string, string> {
  const known = new Set(sessions.map((session) => session.sessionId))
  return Object.fromEntries(
    Object.entries(loadAliases(file)).filter(([, sessionId]) => known.has(sessionId)),
  )
}

/**
 * The Jev re-ranker for the routing engine, or undefined when Jev has no
 * usable credentials. `undefined` is meaningful: the router then behaves
 * exactly like the local engine and says so on the candidates, instead of
 * logging a failure on every routing pass.
 */
export function routingJevRouter(
  config: Config['trigger']['jev'],
  signal: AbortSignal | undefined,
): JevRouter | undefined {
  if (config === undefined || !jevConfigured(config)) return undefined
  const jev = config
  return async (input) => {
    const decision = await routeWithJev(
      input.question,
      input.questionEn,
      input.candidates.map((candidate) => ({
        id: candidate.sessionId,
        title: candidate.name,
        // The local reason carries the freshness/match scope in the session's
        // own language; it is never translated for Jev.
        scope: candidate.reason,
      })),
      jev,
      signal,
    )
    return {
      choice: decision.choice,
      ...(decision.confidence === undefined ? {} : { confidence: decision.confidence }),
    }
  }
}

/** Error-path render of the routing candidates: the user picks one, then names it. */
function renderRouteCandidates(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return ''
  const lines = value.map((item) => {
    const row = item as Partial<RouteCandidate>
    const name = typeof row.name === 'string' ? row.name : ''
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId : ''
    const reason = typeof row.reason === 'string' ? row.reason : ''
    const score = typeof row.score === 'number' ? `（${row.score} 分）` : ''
    return `- ${name} · ${sessionId} · ${reason}${score}`
  })
  return `\n按问题匹配出的候选：\n${lines.join('\n')}`
}

/** A repeat ask inside this window earns the 「刚问过」 hint. */
const RECENT_ASK_WINDOW_MS = 10 * 60_000

/**
 * Append 「刚问过」 to a candidate this asking session already asked in the last
 * ten minutes, so a repeat is visible before delivering. Best effort and
 * side-effect free: a missing or damaged ask store only means no hint.
 */
function markRecentAsks(
  candidates: readonly RouteCandidate[],
  sessionId: string,
  now = Date.now(),
): RouteCandidate[] {
  let recent: Set<string>
  try {
    recent = new Set(
      listAskRecords(askStoreRoot(), { sessionId })
        .filter((record) => now - record.createdAt <= RECENT_ASK_WINDOW_MS)
        .map((record) => record.targetSessionId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    )
  } catch {
    return [...candidates]
  }
  if (recent.size === 0) return [...candidates]
  return candidates.map((candidate) =>
    recent.has(candidate.sessionId) ? { ...candidate, reason: `${candidate.reason} · 刚问过` } : candidate,
  )
}

// Delivery-tension ruling (2026-09-26): risk notes must actually reach the main
// model — append the structured risk notes to BOTH assembly sites (new
// consultation and follow-up) whenever present. (The keyword-derived caution
// note was removed 2026-09-29; the remaining notes are fact-based: truncation
// and cancellation flags, see risk-notes.ts.)
function formatRiskNotes(summary: ConsultSummary): string {
  return summary.riskNotes.length > 0 ? `\n\n【风险提示】\n${summary.riskNotes.join('\n')}` : ''
}

function formatConversation(session: ConsultSession): string {
  const lines = [
    `顾问群对话（session: ${session.id}）`,
    '',
  ]

  for (const message of session.messages) {
    if (message.role === 'system') continue
    if (message.role === 'main') {
      lines.push(`主模型：${message.content}`)
    } else if (message.role === 'advisor') {
      const truncatedNote =
        message.truncated === undefined
          ? ''
          : `（顾问输出在流式过程中被截断：${message.truncated.reason === 'timeout' ? '超时' : '网络中断'}，正文可能不完整）\n`
      const toolNote =
        message.toolSteps && message.toolSteps.length > 0
          ? `${message.toolSteps
              .map((step) => (step.kind === 'call' ? `  ⛭ 调用 ${step.name} · ${step.text}` : `  ↳ ${step.text}`))
              .join('\n')}\n`
          : ''
      const body =
        message.content && message.content.trim()
          ? truncatedNote + toolNote + message.content
          : truncatedNote + toolNote + (message.thinking && message.thinking.trim()
            ? `（思维链）\n${message.thinking}`
            : '（顾问未返回正文）')
      lines.push(`【${message.advisorName ?? message.advisorId ?? '顾问'}】：${body}`)
    }
    lines.push('')
  }

  const stopNote =
    session.status === 'cancelled' && session.stopReason
      ? `（注意：本次咨询被中断（${STOP_REASON_TEXT[session.stopReason] ?? session.stopReason}）；可在对话卡片点击「▶ 继续聊天」从断点续跑。）`
      : ''
  lines.push(stopNote)
  lines.push('（以上是顾问模型与主模型的对话记录，主模型可直接基于其中内容继续思考或追问。）')
  return lines.join('\n')
}

const STOP_REASON_TEXT: Record<string, string> = {
  'user-stop': '用户主动停止',
  'exec-cancel': '宿主取消',
  'abort-error': '流异常中断',
  timeout: '顾问响应超时',
  network: '网络中断',
}
