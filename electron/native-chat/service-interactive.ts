import { randomUUID } from 'node:crypto'
import { isRecord, isStringArray } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import { helperRef } from './service-stream-records'
import { buildNativeApproval, type NativeApproval, type NativeFileChange, type NativeWriteTarget } from './service-interactive-approval'
import type { NativeChatGuard } from './guard'
import type {
  ChatDomainEvent,
  ChatErrorCode,
  ChatInteractiveRequest,
  ChatInteractiveResponseInput,
  ChatInteractiveResponseResult,
  ChatQuestionPromptRequest,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import {
  NATIVE_CHAT_QUESTION_LIMITS,
  type NativeChatApprovalRequestedEvent, type NativeChatQuestionRequestedEvent, type NativeChatRespondQuestionInput,
} from './types'

type PromptEvent = NativeChatApprovalRequestedEvent | NativeChatQuestionRequestedEvent
type Response = UiResult<ChatInteractiveResponseResult, ChatErrorCode>
type QuestionAnswer = Extract<ChatInteractiveResponseInput, { kind: 'question' }>

export interface NativeChatPromptOptions {
  readonly lease: UiAccountLease
  readonly conversationId: string
  readonly turnId: string
  readonly projectPath?: string
  readonly guard: Pick<NativeChatGuard, 'respondApproval' | 'respondQuestion'>
  readonly isCurrent: () => boolean
  readonly isAccountCurrent?: () => boolean
  readonly now: () => string
  /** A card can also close on error or expiry. Only a matching tool reply confirms delivery. */
  readonly emit: (event: ChatDomainEvent, receipt?: 'confirmed') => void
  readonly onChange?: () => void
  readonly onUnrecognizedApproval?: (signature: string) => void
  /** Called once for every question that was on screen, with the answer that the tool has been given, if any. */
  readonly onQuestion?: (request: ChatQuestionPromptRequest, answer: QuestionAnswer | null, state?: 'expired') => void
  /** Nobody sits at this computer to look at what goes, so deleting files can only be refused. */
  readonly unattended?: boolean
  /** Only the home page has a card for a plan. */
  readonly plans?: boolean
  /** Called before the request opens. For callers inside the main process only. */
  readonly onWriteTargets?: (requestId: string, targets: readonly NativeWriteTarget[] | null, changes: readonly NativeFileChange[] | null) => void
}

export interface NativeChatPrompts {
  add(event: PromptEvent): void
  pending(): ChatInteractiveRequest | null
  /** The native action the card on screen is about. */
  awaiting(): string | undefined
  /** `reason` is told to the AI together with a denial. */
  respond(input: ChatInteractiveResponseInput, reason?: string): Promise<Response>
  close(reason?: 'completed'): void
}

interface Entry {
  readonly nativeId: string
  readonly nativeSessionId: string
  readonly turnId?: string
  readonly actionId?: string
  readonly request: ChatInteractiveRequest
  readonly questionIds: readonly string[]
  readonly unchanged?: NativeApproval['unchanged']
  readonly canDeny?: boolean
  changed?: 'file' | 'unverified'
  responding?: boolean
  answer?: QuestionAnswer
  recorded?: boolean
  completed?: boolean
}

const messages = {
  ACCOUNT_SWITCHED: '账号已切换，原来的请求已失效。',
  INVALID_INPUT: '请检查所选内容，并回答所有必答题。',
  INTERACTIVE_REQUEST_EXPIRED: '这项请求已失效或已经处理。',
  PERMISSION_MODE_UNSUPPORTED: '无法确认这次操作的完整范围或授权方式，请选择拒绝。',
  PROVIDER_RESPONSE_FAILED: '未能确认工具是否收到答复，请查看对话进展。',
}

function failed(code: keyof typeof messages, customerMessage = messages[code]): Response {
  return { ok: false, error: { code, customerMessage, retryable: false } }
}

function blockedApproval(current: Entry): Response {
  if (current.changed !== 'file') return failed('PERMISSION_MODE_UNSUPPORTED')
  const action = current.canDeny ? '拒绝' : '停止'
  return failed('PERMISSION_MODE_UNSUPPORTED', `文件刚刚有变化，这次没有写入。请点“${action}”，让 AI 重新读取文件后再修改。`)
}

function guardFailure(code: ChatErrorCode): Response {
  switch (code) {
    case 'ACCOUNT_SWITCHED':
    case 'INTERACTIVE_REQUEST_EXPIRED':
    case 'PERMISSION_MODE_UNSUPPORTED':
    case 'INVALID_INPUT':
      return failed(code)
    default:
      return failed('PROVIDER_RESPONSE_FAILED')
  }
}

// Told to the AI, not to the customer.
const refinePlan = '客户想继续完善计划，先不要执行。请停下来，等客户说明要改哪里。'

/** A plan that cannot be read in full is no plan to agree to. It stays an ordinary request, which can only be refused. */
function readPlan(event: NativeChatApprovalRequestedEvent): string | null {
  if (event.toolName !== 'ExitPlanMode' || event.server !== undefined || event.detailsTruncated || !isRecord(event.arguments)
    || !event.allowedDecisions.includes('allow-once') || !event.allowedDecisions.includes('deny')) return null
  const { plan } = event.arguments
  if (typeof plan !== 'string' || !plan.trim() || plan.length > 200_000) return null
  return redactSecretPatterns(plan).replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
}

function plainFields(value: unknown, fields: readonly string[]): boolean {
  if (!isRecord(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return false
  return Reflect.ownKeys(value).every(key => {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    return typeof key === 'string' && fields.includes(key) && !!desc?.enumerable && 'value' in desc
  })
}

function questionAnswer(
  input: QuestionAnswer, request: ChatQuestionPromptRequest, nativeIds: readonly string[],
): Pick<NativeChatRespondQuestionInput, 'answers' | 'freeTextAnswers' | 'unanswered'> | null {
  const ids = request.questions.map(q => q.id)
  if (!plainFields(input.answers, ids)
    || (input.freeTextAnswers !== undefined && !plainFields(input.freeTextAnswers, ids))
    || (input.unanswered !== undefined && typeof input.unanswered !== 'boolean')
    || (input.freeTextNote !== undefined && input.freeTextNote !== '')) return null

  const choices = new Map<string, readonly string[]>()
  const texts = new Map<string, string>()
  for (const [index, q] of request.questions.entries()) {
    const selected = Object.hasOwn(input.answers, q.id) ? input.answers[q.id] : []
    const text = input.freeTextAnswers && Object.hasOwn(input.freeTextAnswers, q.id) ? input.freeTextAnswers[q.id] : ''
    if (!isStringArray(selected, { maxItems: q.options.length, maxLength: NATIVE_CHAT_QUESTION_LIMITS.maxTextLength })
      || new Set(selected).size !== selected.length || selected.some(label => !q.options.some(o => o.label === label))
      || typeof text !== 'string' || text.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength
      || (text.length > 0 && !q.allowFreeText)) return null
    const count = selected.length + (text.trim() ? 1 : 0)
    if ((q.required && !count) || (!q.multiSelect && count > 1)) return null
    if (selected.length) choices.set(nativeIds[index], [...selected])
    if (text.trim()) texts.set(nativeIds[index], text)
  }

  if (input.unanswered && (Object.keys(input.answers).length || Object.keys(input.freeTextAnswers ?? {}).length)) return null
  if (!choices.size && !texts.size) return { answers: {}, unanswered: true }
  // Native question ids can include "__proto__". Never assign them as keys on a plain object.
  return { answers: Object.fromEntries(choices), ...(texts.size ? { freeTextAnswers: Object.fromEntries(texts) } : {}) }
}

// Tool names and object keys also come from the tool. Keep only short
// identifiers, never paths, argument values, summaries or nested keys.
function approvalSignature(event: NativeChatApprovalRequestedEvent): string {
  const identifier = (name: string) => /^[a-z_][a-z0-9_]{0,63}$/i.test(name) && redactSecretPatterns(name) === name
  const tool = identifier(event.toolName) ? event.toolName : 'unknown'
  const fields = isRecord(event.arguments) ? Object.keys(event.arguments).filter(identifier).slice(0, 24).sort() : []
  return tool + '(' + fields.join(',') + ')'
}

/** One queue per public turn. The service has already matched the guard event to the active turn. */
export function createNativeChatPrompts(options: NativeChatPromptOptions): NativeChatPrompts {
  const { conversationId, turnId, guard, isAccountCurrent, emit, now, onChange } = options
  const { sessionRevision } = options.lease
  const eventScope = { conversationId, sessionRevision }
  const queue: Entry[] = []
  const seen = new Set<string>()
  let session: string | undefined
  let position = 1
  let closed = false

  function isCurrent(): boolean {
    return options.isCurrent() && (isAccountCurrent?.() ?? true)
  }

  function pending(): ChatInteractiveRequest | null {
    const current = queue[0]
    if (closed || !current || !isCurrent()) return null
    const card = current.request
    if (card.kind !== 'permission') return structuredClone(card)
    return structuredClone({
      ...card, approval: {
        ...card.approval, complete: card.approval.complete && !current.changed,
        queuePosition: position, queueTotal: position + queue.length - 1,
      },
    })
  }

  function awaiting(): string | undefined {
    return closed ? undefined : queue[0]?.actionId
  }

  function show(): void {
    const request = pending()
    if (request) emit({ ...eventScope, type: 'interactive-request-opened', request })
  }

  function record(current: Entry, answer: QuestionAnswer | null): void {
    if (current.request.kind !== 'question' || current.recorded) return
    current.recorded = true
    options.onQuestion?.(current.request, answer, answer ? undefined : 'expired')
  }

  function resolve(current: Entry, receipt?: 'confirmed'): void {
    if (queue[0] !== current) return
    record(current, null)
    if (queue[0] !== current) return
    queue.shift()
    position = queue.length ? position + 1 : 1
    if (!isCurrent()) return
    const next = queue[0]
    emit({ ...eventScope, type: 'interactive-request-resolved', requestId: current.request.requestId }, receipt)
    if (next && queue[0] === next) show()
    onChange?.()
  }

  function add(event: PromptEvent): void {
    if (closed || !isCurrent() || !event.nativeSessionId || (session && event.nativeSessionId !== session)) return
    const nativeId = event.type === 'approval-requested' ? event.approvalId : event.questionId
    if (!nativeId || nativeId !== nativeId.trim()) return
    session = event.nativeSessionId
    // The native adapter might have replaced its callback. A repeated id must
    // invalidate the old card as well, even if its visible text did not change.
    if (seen.has(nativeId)) {
      const index = queue.findIndex(entry => entry.nativeId === nativeId)
      if (index === 0) resolve(queue[0])
      else if (index > 0) {
        queue.splice(index, 1)
        onChange?.()
      }
      return
    }
    seen.add(nativeId)
    const base = { ...eventScope, turnId, requestId: randomUUID(), createdAt: now() }
    const ref = { nativeSessionId: session, nativeId, ...(event.turnId ? { turnId: event.turnId } : {}) }
    const plan = event.type === 'approval-requested' && options.plans !== false ? readPlan(event) : null
    if (event.type === 'approval-requested' && plan) {
      queue.push({
        ...ref, ...(event.actionId ? { actionId: event.actionId } : {}), questionIds: [], canDeny: true,
        request: { ...base, kind: 'plan', planMarkdown: plan },
      })
    } else if (event.type === 'approval-requested') {
      const { approval: details, toolName, unchanged, writeTargets, fileChanges } = buildNativeApproval(event, options.projectPath)
      if (!details.complete && !details.files.length && !details.showCommandReasons.some(reason => reason.code === 'outside-project-folder')) {
        options.onUnrecognizedApproval?.(approvalSignature(event))
      }
      const approval = {
        ...details, complete: details.complete && !(options.unattended && details.kind === 'delete-file'),
        ...(event.subagentNumber ? { subagent: helperRef(turnId, event.subagentNumber) } : {}),
      }
      options.onWriteTargets?.(base.requestId, writeTargets, fileChanges)
      queue.push({
        ...ref, ...(event.actionId ? { actionId: event.actionId } : {}), questionIds: [], unchanged, canDeny: event.allowedDecisions.includes('deny'),
        request: { ...base, kind: 'permission', toolName, approval, allowAlwaysSupported: false },
      })
    } else {
      const questions = event.questions.map((q, index) => ({ ...structuredClone(q), id: 'q' + (index + 1) }))
      queue.push({
        ...ref, questionIds: event.questions.map(q => q.id),
        request: { ...base, kind: 'question', questions, ...(event.replyAsMessage ? { replyAsMessage: true } : {}) },
      })
    }
    if (queue.length === 1) show()
    onChange?.()
  }

  async function respond(input: ChatInteractiveResponseInput, reason?: string): Promise<Response> {
    const current = queue[0]
    if (isAccountCurrent && !isAccountCurrent()) return failed('ACCOUNT_SWITCHED')
    if (!current || current.responding || closed || !options.isCurrent()) return failed('INTERACTIVE_REQUEST_EXPIRED')
    const { request, nativeSessionId, nativeId } = current
    const fields = ['conversationId', 'requestId', 'sessionRevision', 'kind']
    if (request.kind !== 'question') fields.push('decision')
    else fields.push('answers', 'unanswered', 'freeTextAnswers', 'freeTextNote')
    if (!plainFields(input, fields)) return failed('INVALID_INPUT')
    if (input.sessionRevision !== undefined && input.sessionRevision !== sessionRevision) return failed('ACCOUNT_SWITCHED')
    if (input.conversationId !== conversationId || input.requestId !== request.requestId || input.kind !== request.kind) {
      return failed('INTERACTIVE_REQUEST_EXPIRED')
    }

    const ref = { nativeSessionId, ...(current.turnId ? { turnId: current.turnId } : {}) }
    let error: Response | undefined
    try {
      // Once submitted the outcome may be unknown, even if the adapter throws.
      // Only validation failures before dispatch leave the card available.
      if (input.kind === 'permission' && request.kind === 'permission') {
        const decision = input.decision
        if (decision !== 'allow-once' && decision !== 'deny') return failed('PERMISSION_MODE_UNSUPPORTED')
        if (decision === 'deny' ? !current.canDeny : !request.approval.complete || current.changed) {
          return decision === 'allow-once' ? blockedApproval(current) : failed('PERMISSION_MODE_UNSUPPORTED')
        }
        let fileChanged = false
        if (decision === 'allow-once' && !current.unchanged?.(() => { fileChanged = true })) {
          current.changed = fileChanged ? 'file' : 'unverified'
          onChange?.()
          return blockedApproval(current)
        }
        current.responding = true
        const result = await guard.respondApproval({
          ...ref, approvalId: nativeId, decision, ...(decision === 'deny' && reason ? { reason } : {}),
        })
        if (!result.ok) error = guardFailure(result.error.code)
        else if (result.data.accepted !== true || result.data.approvalId !== nativeId || result.data.decision !== decision) {
          error = failed('PROVIDER_RESPONSE_FAILED')
        }
      } else if (input.kind === 'plan' && request.kind === 'plan') {
        // Starting leaves plan mode for this turn. What the AI then does is
        // still asked about one by one, as the chosen permission says.
        if (input.decision !== 'start-execution' && input.decision !== 'continue-refining') return failed('INVALID_INPUT')
        const decision = input.decision === 'start-execution' ? 'allow-once' : 'deny'
        current.responding = true
        const result = await guard.respondApproval({
          ...ref, approvalId: nativeId, decision, ...(decision === 'deny' ? { reason: reason ?? refinePlan } : {}),
        })
        if (!result.ok) error = guardFailure(result.error.code)
        else if (result.data.accepted !== true || result.data.approvalId !== nativeId || result.data.decision !== decision) {
          error = failed('PROVIDER_RESPONSE_FAILED')
        }
      } else if (input.kind === 'question' && request.kind === 'question') {
        const answer = questionAnswer(input, request, current.questionIds)
        if (!answer) return failed('INVALID_INPUT')
        current.responding = true
        current.answer = input
        const result = await guard.respondQuestion({ ...ref, questionId: nativeId, ...answer })
        if (!result.ok) error = guardFailure(result.error.code)
        else if (result.data.accepted !== true || result.data.questionId !== nativeId
          || result.data.unanswered !== !!answer.unanswered) error = failed('PROVIDER_RESPONSE_FAILED')
        if (!error) record(current, input)
      } else return failed('INVALID_INPUT')
    } catch {
      if (!current.responding) return failed('INVALID_INPUT')
      error = failed('PROVIDER_RESPONSE_FAILED')
    }

    if (current.completed) {
      // Some adapters resume the tool and emit completion before the response
      // promise settles. A matching receipt is still valid for the same owner.
      if (!(isAccountCurrent ?? options.isCurrent)()) return failed('ACCOUNT_SWITCHED')
    } else {
      if (closed || queue[0] !== current || !isCurrent()) return failed('INTERACTIVE_REQUEST_EXPIRED')
      resolve(current, error ? undefined : 'confirmed')
    }
    return error ?? {
      ok: true,
      data: {
        conversationId, requestId: request.requestId, accepted: true,
        runState: current.completed ? 'idle' : queue.length ? 'awaiting-answer' : 'running',
      },
    }
  }

  function close(reason?: 'completed'): void {
    if (closed) return
    const current = queue[0]
    // A tool may finish the turn before it confirms the answer it went on with.
    // Otherwise an answer on its way is recorded when the tool has taken it.
    if (current && !current.responding) record(current, null)
    else if (current?.answer && reason === 'completed') record(current, current.answer)
    closed = true
    if (reason === 'completed' && current?.responding) current.completed = true
    queue.length = 0
    seen.clear()
    if (current && isCurrent()) {
      emit({ ...eventScope, type: 'interactive-request-resolved', requestId: current.request.requestId })
      onChange?.()
    }
  }

  return { add, pending, awaiting, respond, close }
}
