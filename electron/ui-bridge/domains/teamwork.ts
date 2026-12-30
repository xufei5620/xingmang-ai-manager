import { CHAT_PERMISSION_MODES } from '../core/chat-contract'
import { TEAMWORK_LIMITS, type TeamworkApprovalChoice, type TeamworkUiService, type TeamworkTaskAction } from '../core/teamwork-contract'
import {
  fail,
  optionalBoolean,
  requireBoolean,
  requireBoundedStringArray,
  requireDisplayLabel,
  requireEnumValue,
  requireIdentifier,
  requireModelId,
  requireNonEmptyString,
  requirePlainObject,
  requireProviderId,
  requireSafeIntInRange,
  requireSingleLineId,
} from '../validators'
import { defineUiDomain } from './define'

const label = '分工'
const maximumTextLength = 20_000
const maximumReasonLength = 2_000
const permissionModes = new Set(CHAT_PERMISSION_MODES)
const approvalChoices: ReadonlySet<TeamworkApprovalChoice> = new Set<TeamworkApprovalChoice>(['allow-once', 'deny', 'edit-copy'])
const actionKinds: ReadonlySet<TeamworkTaskAction['kind']> = new Set<TeamworkTaskAction['kind']>(['switch-provider', 'resume', 'skip', 'accept', 'accept-without-note', 'return', 'review-again'])

function readTarget(input: Record<string, unknown>): { readonly teamworkId: string; readonly revision: number } {
  return { teamworkId: requireIdentifier(input.teamworkId, '分工编号'), revision: requireSafeIntInRange(input.revision, '清单版本', 0, Number.MAX_SAFE_INTEGER) }
}

function parseTarget(value: unknown): { readonly teamworkId: string; readonly revision: number } {
  return readTarget(requirePlainObject(value, ['teamworkId', 'revision'], label))
}

function requireRecord<T>(value: unknown, name: string, maximum: number, readItem: (item: unknown) => T): Readonly<Record<string, T>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${name}格式错误`)
  const entries = Object.entries(value)
  if (entries.length > maximum) fail(`${name}格式错误`)
  return Object.fromEntries(entries.map(([key, item]) => [requireSingleLineId(key, name), readItem(item)]))
}

function readTaskIds(value: unknown): readonly string[] | undefined {
  return value === undefined ? undefined : requireBoundedStringArray(value, '任务', TEAMWORK_LIMITS.maxTasks, (item) => requireIdentifier(item, '任务编号'))
}

function readAction(value: unknown): TeamworkTaskAction {
  const { kind } = requirePlainObject(value, ['kind', 'providerId', 'reason'], '操作')
  const chosen = requireEnumValue(kind, actionKinds, '操作')
  if (chosen === 'switch-provider' || chosen === 'review-again') return { kind: chosen, providerId: requireProviderId(requirePlainObject(value, ['kind', 'providerId'], '操作').providerId) }
  if (chosen === 'return') return { kind: chosen, reason: requireNonEmptyString(requirePlainObject(value, ['kind', 'reason'], '操作').reason, '原因', maximumReasonLength) }
  requirePlainObject(value, ['kind'], '操作')
  return { kind: chosen }
}

export const teamworkDomain = defineUiDomain<TeamworkUiService>()({
  id: 'teamwork',
  events: 'account',
  methods: {
    listFollowUpDrafts: { log: 'secret', input: 'none' },
    saveFollowUpDraft: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['conversationId', 'clientRequestId', 'text', 'unconfirmed'], '分工追问草稿')
        if (typeof input.text !== 'string' || input.text.length > maximumTextLength || input.text.includes('\0')) fail('草稿内容格式错误')
        if (input.unconfirmed !== undefined && input.unconfirmed !== true) fail('草稿状态格式错误')
        return {
          conversationId: requireIdentifier(input.conversationId, '对话编号'),
          clientRequestId: requireIdentifier(input.clientRequestId, '请求编号'),
          text: input.text,
          ...(input.unconfirmed && { unconfirmed: true as const }),
        }
      },
    },
    readStartDraft: { log: 'secret', input: 'none' },
    saveStartDraft: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['clientRequestId', 'text', 'folderId', 'missingFolder'], '分工草稿')
        if (typeof input.text !== 'string' || input.text.length > maximumTextLength || input.text.includes('\0')) fail('草稿内容格式错误')
        return {
          clientRequestId: requireIdentifier(input.clientRequestId, '请求编号'),
          text: input.text,
          folderId: input.folderId === null ? null : requireIdentifier(input.folderId, '文件夹编号'),
          ...(input.missingFolder !== undefined && { missingFolder: requireDisplayLabel(input.missingFolder, '文件夹名称') }),
        }
      },
    },
    create: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['clientRequestId', 'conversationId', 'projectId', 'coordinatorProviderId', 'modelId', 'reasoningEffort', 'permissionMode', 'text'], label)
        return {
          clientRequestId: requireIdentifier(input.clientRequestId, '请求编号'),
          conversationId: requireIdentifier(input.conversationId, '对话编号'),
          projectId: input.projectId === null ? null : requireIdentifier(input.projectId, '文件夹编号'),
          coordinatorProviderId: requireProviderId(input.coordinatorProviderId),
          modelId: input.modelId === undefined ? undefined : requireModelId(input.modelId),
          reasoningEffort: input.reasoningEffort === undefined ? undefined : requireIdentifier(input.reasoningEffort, '思考强度'),
          permissionMode: requireEnumValue(input.permissionMode, permissionModes, '权限'),
          text: requireNonEmptyString(input.text, '内容', maximumTextLength),
        }
      },
    },
    regeneratePlan: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'revision', 'coordinatorProviderId'], label)
        const target = readTarget(input)
        return input.coordinatorProviderId === undefined ? target : { ...target, coordinatorProviderId: requireProviderId(input.coordinatorProviderId) }
      },
    },
    getResultPicture: { log: 'quiet-success', input: parseTarget },
    getByConversation: {
      log: 'quiet-success',
      input: (value) => ({ conversationId: requireIdentifier(requirePlainObject(value, ['conversationId'], label).conversationId, '对话编号') }),
    },
    list: { log: 'quiet-success', input: 'none' },
    changePlan: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'revision', 'providerByTaskId', 'removeTaskIds', 'restoreTaskIds', 'reviewEnabled'], label)
        return {
          ...readTarget(input),
          providerByTaskId: input.providerByTaskId === undefined ? undefined : requireRecord(input.providerByTaskId, '任务', TEAMWORK_LIMITS.maxTasks, requireProviderId),
          removeTaskIds: readTaskIds(input.removeTaskIds),
          restoreTaskIds: readTaskIds(input.restoreTaskIds),
          reviewEnabled: optionalBoolean(input.reviewEnabled, '检查开关'),
        }
      },
    },
    start: { log: 'normal', input: parseTarget },
    sendMessage: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'clientRequestId', 'text'], label)
        return {
          teamworkId: requireIdentifier(input.teamworkId, '分工编号'),
          clientRequestId: requireIdentifier(input.clientRequestId, '请求编号'),
          text: requireNonEmptyString(input.text, '内容', maximumTextLength),
        }
      },
    },
    respondApproval: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'approvalId', 'choice'], label)
        return {
          teamworkId: requireIdentifier(input.teamworkId, '分工编号'),
          approvalId: requireIdentifier(input.approvalId, '确认编号'),
          choice: requireEnumValue(input.choice, approvalChoices, '选择'),
        }
      },
    },
    respondQuestion: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'questionId', 'answers', 'freeTextAnswers', 'skipped'], label)
        return {
          teamworkId: requireIdentifier(input.teamworkId, '分工编号'),
          questionId: requireIdentifier(input.questionId, '问题编号'),
          answers: input.answers === undefined ? undefined
            : requireRecord(input.answers, '回答', 20, (items) => requireBoundedStringArray(items, '回答', 20, (item) => requireNonEmptyString(item, '回答', 2_000))),
          freeTextAnswers: input.freeTextAnswers === undefined ? undefined
            : requireRecord(input.freeTextAnswers, '回答', 20, (item) => requireNonEmptyString(item, '回答', 2_000)),
          skipped: input.skipped === undefined ? undefined : requireBoolean(input.skipped, '跳过'),
        }
      },
    },
    actOnTask: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'revision', 'taskId', 'action'], label)
        return { ...readTarget(input), taskId: requireIdentifier(input.taskId, '任务编号'), action: readAction(input.action) }
      },
    },
    stop: {
      log: 'normal',
      input: (value) => ({ teamworkId: requireIdentifier(requirePlainObject(value, ['teamworkId'], label).teamworkId, '分工编号') }),
    },
    showInFolder: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'location'], label)
        return {
          teamworkId: requireIdentifier(input.teamworkId, '分工编号'),
          location: input.location === null ? null : requireDisplayLabel(input.location, '文件', 1_024),
        }
      },
    },
    resume: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['teamworkId', 'revision', 'retrySave'], label)
        const target = readTarget(input)
        if (input.retrySave === undefined) return target
        if (input.retrySave !== true) fail('重新保存格式错误')
        return { ...target, retrySave: true as const }
      },
    },
  },
})
