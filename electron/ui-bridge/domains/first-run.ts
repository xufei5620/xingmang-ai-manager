import { CHAT_INTERACTION_MODES, CHAT_PERMISSION_MODES } from '../core/chat-contract'
import type {
  FirstRunCommitEditPendingSendInput,
  FirstRunDomainService,
} from '../core/first-run-contract'
import { isPlainSkillName } from '../../native-chat/skill-names'
import {
  fail,
  optionalBoolean,
  requireBoundedStringArray,
  requireEnumValue,
  requireIdentifier,
  requireModelId,
  requirePlainObject,
  requireProviderId,
  requireSingleLineId,
} from '../validators'
import { defineUiDomain } from './define'

const draftKeys = ['text', 'attachmentIds', 'skillIds', 'folderId', 'modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode'] as const
const permissionModes = new Set(CHAT_PERMISSION_MODES)
const interactionModes = new Set(CHAT_INTERACTION_MODES)
const billingSources = new Set(['xingmang-account', 'customer-own-credential'] as const)
const openActions = new Set(['open-file', 'reveal-in-folder'] as const)
const dismissReasons = new Set(['acknowledged', 'opened-link'] as const)
const maximumTextLength = 200_000
const maximumIds = 100

function parseText(value: unknown): string {
  // 只带附件时文字可以是空的，两样都没有由服务拒绝。
  if (typeof value !== 'string' || value.length > maximumTextLength || value.includes('\0')) fail('消息内容格式错误')
  return value
}

/** 技能的编号就是它的名字，会有中文和空格，跟直接发送时一样查。 */
function parseSkillId(value: unknown): string {
  if (!isPlainSkillName(value)) fail('技能格式无效')
  return value
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value)
}

function parseDraft(input: Record<string, unknown>): Omit<FirstRunCommitEditPendingSendInput, 'pendingSendId'> {
  const { attachmentIds, skillIds, folderId, modelId, reasoningEffort, permissionMode, interactionMode, fastMode } = input
  return {
    text: parseText(input.text),
    ...(attachmentIds !== undefined ? { attachmentIds: requireBoundedStringArray(attachmentIds, '附件', maximumIds, (item) => requireIdentifier(item, '附件')) } : {}),
    ...(skillIds !== undefined ? { skillIds: requireBoundedStringArray(skillIds, '技能', maximumIds, parseSkillId) } : {}),
    ...(folderId !== undefined ? { folderId: nullable(folderId, (value) => requireIdentifier(value, '文件夹')) } : {}),
    ...(modelId !== undefined ? { modelId: nullable(modelId, requireModelId) } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort: nullable(reasoningEffort, (value) => requireSingleLineId(value, '思考强度', 64)) } : {}),
    ...(permissionMode !== undefined ? { permissionMode: nullable(permissionMode, (value) => requireEnumValue(value, permissionModes, '权限')) } : {}),
    ...(interactionMode !== undefined ? { interactionMode: nullable(interactionMode, (value) => requireEnumValue(value, interactionModes, '对话方式')) } : {}),
    ...(fastMode !== undefined ? { fastMode: nullable(fastMode, (value) => optionalBoolean(value, '快速模式') ?? null) } : {}),
  }
}

function parsePendingSendId(value: unknown): { pendingSendId: string } {
  const input = requirePlainObject(value, ['pendingSendId'], '待发消息')
  return { pendingSendId: requireIdentifier(input.pendingSendId, '待发消息') }
}

export const firstRunDomain = defineUiDomain<FirstRunDomainService>()({
  id: 'firstRun',
  events: 'account',
  methods: {
    getState: { log: 'quiet-success', input: 'none' },
    getDefaultToolResolution: { log: 'quiet-success', input: 'none' },
    retryDefaultToolInstall: {
      log: 'normal',
      input(value) {
        if (value === undefined) return undefined
        const input = requirePlainObject(value, ['providerId', 'elevationConfirmed'], '安装请求')
        const elevationConfirmed = optionalBoolean(input.elevationConfirmed, '授权确认')
        return {
          ...(input.providerId !== undefined ? { providerId: requireProviderId(input.providerId) } : {}),
          ...(elevationConfirmed !== undefined ? { elevationConfirmed } : {}),
        }
      },
    },
    enqueuePendingSend: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['providerId', 'billingSourceKind', ...draftKeys], '待发消息')
        return {
          ...parseDraft(input),
          ...(input.providerId !== undefined ? { providerId: requireProviderId(input.providerId) } : {}),
          ...(input.billingSourceKind !== undefined ? { billingSourceKind: requireEnumValue(input.billingSourceKind, billingSources, '扣费来源') } : {}),
        }
      },
    },
    beginEditPendingSend: { log: 'normal', input: parsePendingSendId },
    commitEditPendingSend: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['pendingSendId', ...draftKeys], '待发消息')
        return { ...parseDraft(input), pendingSendId: requireIdentifier(input.pendingSendId, '待发消息') }
      },
    },
    retryDispatchPendingSend: {
      log: 'normal',
      input(value) {
        if (value === undefined) return undefined
        const input = requirePlainObject(value, ['pendingSendId'], '待发消息')
        return input.pendingSendId === undefined ? {} : { pendingSendId: requireIdentifier(input.pendingSendId, '待发消息') }
      },
    },
    withdrawPendingSend: { log: 'normal', input: parsePendingSendId },
    dismissUpgradeNotice: {
      log: 'normal',
      input(value) {
        if (value === undefined) return undefined
        const input = requirePlainObject(value, ['reason', 'linkId'], '升级提示')
        return {
          ...(input.reason !== undefined ? { reason: requireEnumValue(input.reason, dismissReasons, '关闭方式') } : {}),
          ...(input.linkId !== undefined ? { linkId: requireIdentifier(input.linkId, '入口') } : {}),
        }
      },
    },
    openArtifact: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['conversationId', 'fileRefId', 'action'], '文件')
        return {
          conversationId: requireIdentifier(input.conversationId, '对话'),
          fileRefId: requireIdentifier(input.fileRefId, '文件'),
          action: requireEnumValue(input.action, openActions, '打开方式'),
        }
      },
    },
  },
})
