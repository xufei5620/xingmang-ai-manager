import { deepSeekCatalogId, resolveOfferedDeepSeekModel } from '../codex-model-catalog'
import { redactSecretPatterns } from '../redaction-patterns'
import type {
  ChatAttachmentLimits,
  ChatConversationDefaultsSnapshot,
  ChatErrorCode,
  ChatMissingDefaultNotice,
  ChatModelOption,
  ChatProviderOption,
  ChatProviderOptionsSnapshot,
  ChatSkillInvocationSupport,
  ChatUpdateDefaultsInput,
} from '../ui-bridge/core/chat-contract'
import type { DeepSeekResume, IndexedConversation, ServicePreferences, ServiceProviderId } from './service-model'
import { maxSkillsPerMessage } from './skill-names'
import {
  isInteractionMode,
  isPermissionMode,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  type NativeChatProviderOptions,
} from './types'

export class CatalogFault extends Error {
  constructor(readonly code: ChatErrorCode, message = NATIVE_CHAT_CUSTOMER_MESSAGES[code], readonly reinstall = false) {
    super(message)
  }
}

export function catalogAttachmentLimits(): ChatAttachmentLimits {
  return { maxCount: 0, maxSingleFileBytes: 0, maxTotalBytes: 0, allowedKinds: [] }
}

export const displayNames: Record<ServiceProviderId, string> = { dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude Code' }

function safeText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim()
    && !/[\u0000-\u001f\u007f\ufffd\\]|(?:^|\s)(?:[a-z]:)?\/|\b(?:sk-|gh[pousr]_|Bearer\s+)/i.test(value)
    && redactSecretPatterns(value) === value
}

export function isCatalogId(value: unknown): value is string {
  return safeText(value) && /^[a-z0-9][a-z0-9_.-]*$/i.test(value) && !value.includes('..')
}

export function isCatalogModel(value: unknown): value is string {
  return safeText(value) && /^[a-z0-9][a-z0-9._:/@+\[\]-]*$/i.test(value) && !value.includes('..') && !value.includes('//')
}

/** Only Codex can be told which installed skill to use without being given more permissions. */
function skillSupportOf(id: ServiceProviderId): ChatSkillInvocationSupport {
  return id === 'codex'
    ? { supported: true, invocationPrefix: '$', maxSkillsPerMessage }
    : { supported: false, unsupportedReason: '暂不支持随消息使用技能。' }
}

function providerBase(id: ServiceProviderId) {
  return {
    id, displayName: displayNames[id], homepageFeatured: true,
    fastModeSupport: { supported: false }, compactionSupport: { supported: false },
    skillSupport: skillSupportOf(id),
    nativeAppAccess: {
      storageDirectoryKind: 'unverified', nativeDesktopVisibility: 'unverified', nativeCliResumeVisibility: 'unverified',
      canForkToCli: false, canOpenNativeDesktopApp: false,
    },
  } as const
}

export function emptyProvider(id: ServiceProviderId, failure: CatalogFault): ChatProviderOption {
  const availability = failure.code === 'TOOL_NOT_INSTALLED' ? 'not-installed'
    : failure.code === 'TOOL_NOT_CONFIGURED' || failure.code === 'MODEL_UNAVAILABLE' ? 'not-configured'
      : 'unavailable'
  return {
    ...providerBase(id), availability, unavailableReason: failure.message,
    models: [], permissionSupport: { supported: false }, interactionModeSupport: { supported: false },
    billingSource: {
      activeSource: null, ownCredentialConfigured: false,
      availableSources: [{
        kind: 'xingmang-account', displayName: '星芒账号', configured: false, available: false,
        supportStatus: availability === 'not-configured' ? 'unsupported' : 'unverified',
      }],
    },
  }
}

export function sameChatModel(id: ServiceProviderId, before: string | null, after: string | null): boolean {
  return before === after || (id === 'dsh' && before !== null && after !== null && deepSeekCatalogId(before) === deepSeekCatalogId(after))
}

export function deepSeekResumeFor(record: IndexedConversation | undefined, requested?: string): DeepSeekResume | undefined {
  if (record?.providerId !== 'dsh' || !record.nativeSessionId || !record.modelId ||
      (requested !== undefined && !sameChatModel('dsh', record.modelId, requested))) return undefined
  return { modelId: record.modelId, deepSeekGroupHash: record.deepSeekGroupHash }
}

// The probe and account can see different spellings of the same Flash model.
// The account decides the wire name. An old session can still require an
// explicit payer choice before the exact name is known.
export function offeredModels<T extends { readonly id: string; readonly displayName: string }>(
  provider: ServiceProviderId, models: readonly T[], accountModels: readonly string[],
): T[] {
  const remaining = new Set(accountModels)
  return models.flatMap(model => {
    if (!isCatalogModel(model.id)) return []
    const id = provider === 'dsh' ? resolveOfferedDeepSeekModel(model.id, accountModels) : model.id
    if (!id || !remaining.delete(id)) return []
    return id === model.id ? [model] : [{ ...model, id, displayName: model.displayName === model.id ? id : model.displayName }]
  })
}

function intersectModels(provider: ServiceProviderId, raw: NativeChatProviderOptions, accountModels: readonly string[]): ChatModelOption[] {
  const shared = offeredModels(provider, raw.models, accountModels)
  const defaultId = provider === 'dsh' && raw.defaultModelId
    ? resolveOfferedDeepSeekModel(raw.defaultModelId, accountModels) : raw.defaultModelId
  const preferred = shared.find((model) => model.id === defaultId) ?? shared.find((model) => model.isDefault) ?? shared[0]
  return shared.map((model) => {
    // A provider-level effort list and context size only describe the native default model.
    // Filtering that model out must not transfer its capabilities to another model.
    const nativeDefault = model.id === defaultId
    const context = model.contextWindowTokens === undefined && nativeDefault ? raw.contextWindowTokens : model.contextWindowTokens
    const source = model.reasoningEfforts === undefined && nativeDefault ? raw.effortOptions : model.reasoningEfforts
    const efforts = model.supportsReasoningEffort ? source?.filter((effort) => isCatalogId(effort.id) && effort.id.length <= 64) : null
    const requested = model.defaultReasoningEffort === undefined && nativeDefault ? raw.defaultEffort : model.defaultReasoningEffort
    const defaultEffort = efforts?.find((effort) => effort.id === requested) ?? efforts?.find((effort) => effort.isDefault)
    return {
      id: model.id, displayName: safeText(model.displayName) ? model.displayName : model.id,
      isDefault: model === preferred, supportsImages: model.supportsImages === true,
      ...(typeof context === 'number' && Number.isSafeInteger(context) && context > 0 ? { contextWindowTokens: context } : {}),
      supportsReasoningEffort: Boolean(efforts?.length),
      ...(efforts?.length ? {
        reasoningEfforts: efforts.map((effort) => ({
          id: effort.id, displayName: safeText(effort.displayName) ? effort.displayName : effort.id,
          ...(effort === defaultEffort ? { isDefault: true } : {}),
        })),
      } : {}),
      ...(defaultEffort ? { defaultReasoningEffort: defaultEffort.id } : {}),
    }
  })
}

export function availableProvider(
  id: ServiceProviderId,
  raw: NativeChatProviderOptions,
  accountModels: readonly string[],
): ChatProviderOption {
  if (raw.providerId !== id && !(id === 'dsh' && raw.providerId === 'deepseek')) {
    throw new CatalogFault('PROVIDER_UNAVAILABLE')
  }
  const models = intersectModels(id, raw, accountModels)
  if (!models.length) throw new CatalogFault('MODEL_UNAVAILABLE', '当前账号与这个工具没有共同可用的模型。')
  const modes = [...new Set(raw.permissionModes.filter(isPermissionMode))]
  if (!modes.length) throw new CatalogFault('PERMISSION_MODE_UNSUPPORTED', '当前工具没有可用的权限档位。')
  const support = raw.interactionModeSupport
  const interactions = support.supported
    ? support.modes.filter((mode) => isInteractionMode(mode) && (mode !== 'plan' || raw.supportsPlanMode))
    : []
  return {
    ...providerBase(id), availability: 'ready', models,
    permissionSupport: {
      supported: true, modes,
      defaultMode: modes.includes('ask') ? 'ask'
        : raw.defaultPermissionMode && modes.includes(raw.defaultPermissionMode) ? raw.defaultPermissionMode : modes[0],
    },
    interactionModeSupport: support.supported && interactions.length
      ? { supported: true, modes: interactions, defaultMode: interactions.includes(support.defaultMode) ? support.defaultMode : interactions[0] }
      : { supported: false },
    billingSource: {
      activeSource: 'xingmang-account', ownCredentialConfigured: false,
      availableSources: [{ kind: 'xingmang-account', displayName: '星芒账号', configured: true, available: true, supportStatus: 'supported' }],
    },
  }
}

export function buildPreferences(
  base: ServicePreferences | null,
  changes: ChatUpdateDefaultsInput,
  updatedAt: string,
): ServicePreferences {
  return {
    modelId: changes.modelId === undefined ? base?.modelId ?? null : changes.modelId,
    reasoningEffort: changes.reasoningEffort === undefined ? base?.reasoningEffort ?? null : changes.reasoningEffort,
    permissionMode: changes.permissionMode === undefined ? base?.permissionMode ?? null : changes.permissionMode,
    interactionMode: changes.interactionMode === undefined ? base?.interactionMode ?? null : changes.interactionMode,
    fastMode: changes.fastMode === undefined ? base?.fastMode ?? null : changes.fastMode,
    updatedAt,
  }
}

// A new task can inherit obsolete home defaults that the task never asked for.
// A turn in an existing conversation must always keep its own model and payer.
export function resolvePreferences(
  provider: ChatProviderOption,
  saved: ServicePreferences,
  changes: ChatUpdateDefaultsInput,
  mode: 'preview' | 'execute' | 'automation',
): ChatConversationDefaultsSnapshot {
  const missingNotices: ChatMissingDefaultNotice[] = []
  function missing(
    field: Exclude<ChatMissingDefaultNotice['field'], 'provider'>, previousValue: string, fallbackValue: string | null,
    code: ChatErrorCode, customerMessage: string,
  ): void {
    const explicit = changes[field === 'model' ? 'modelId' : field] !== undefined
    if (mode === 'automation' && !explicit && field !== 'permissionMode') return
    if (mode !== 'preview' || explicit) throw new CatalogFault(code)
    missingNotices.push({ field, previousValue: safeText(previousValue) ? previousValue : '原选项', fallbackValue, customerMessage })
  }
  const requested = provider.id === 'dsh' && saved.modelId !== null
    ? resolveOfferedDeepSeekModel(saved.modelId, provider.models.map((entry) => entry.id))
    : saved.modelId
  const useDefaultModel = mode === 'automation' && changes.modelId === undefined
  const pending = provider.id === 'dsh' && saved.modelId !== null && requested === undefined && !useDefaultModel
  const model = pending ? undefined
    : provider.models.find((entry) => entry.id === requested) ?? provider.models.find((entry) => entry.isDefault)
  if (!pending && !model) throw new CatalogFault('MODEL_UNAVAILABLE')
  if (saved.modelId !== null && (!model || requested !== model.id)) {
    missing('model', saved.modelId, model?.id ?? null, 'MODEL_UNAVAILABLE',
      pending ? '原模型暂不可用，请重新选择模型后再发送。' : '原默认模型已不可用，当前显示工具的可用默认模型。')
  }
  const effort = model?.reasoningEfforts?.find((entry) => entry.id === saved.reasoningEffort)?.id ?? model?.defaultReasoningEffort ?? null
  if ((model || changes.reasoningEffort !== undefined) && saved.reasoningEffort !== null && saved.reasoningEffort !== effort) {
    missing('reasoningEffort', saved.reasoningEffort, effort, 'EFFORT_UNSUPPORTED', '原默认思考强度已不可用，当前显示模型默认值。')
  }
  const permission = provider.permissionSupport
  const permissionMode = saved.permissionMode && permission.supported && permission.modes.includes(saved.permissionMode)
    ? saved.permissionMode : null
  const requiresPermission = mode === 'automation' || (mode === 'execute' && !permissionMode)
  if (requiresPermission && changes.permissionMode == null) {
    throw new CatalogFault('PERMISSION_MODE_REQUIRED', '请先选择权限档位，再开始对话。')
  }
  if (saved.permissionMode !== null && permissionMode === null) {
    missing('permissionMode', saved.permissionMode, null, 'PERMISSION_MODE_UNSUPPORTED', '原默认权限档位已不可用，请重新选择。')
  }
  const interaction = provider.interactionModeSupport
  const interactionMode = interaction.supported
    ? saved.interactionMode && interaction.modes.includes(saved.interactionMode) ? saved.interactionMode : interaction.defaultMode
    : null
  if (saved.interactionMode !== null && saved.interactionMode !== interactionMode) {
    missing('interactionMode', saved.interactionMode, interactionMode, 'INTERACTION_MODE_UNSUPPORTED', '原默认交互方式已不可用，当前显示工具默认值。')
  }
  if (saved.fastMode !== null) {
    missing('fastMode', String(saved.fastMode), null, 'FAST_MODE_UNSUPPORTED', '当前工具不支持快速档。')
  }
  return {
    providerId: provider.id, modelId: model?.id ?? (isCatalogModel(saved.modelId) ? saved.modelId : null),
    reasoningEffort: effort, permissionMode, interactionMode, fastMode: null,
    updatedAt: saved.updatedAt, missingNotices, attachmentWarnings: [],
  }
}

export function buildOptions(provider: ChatProviderOption, selected: ChatConversationDefaultsSnapshot): ChatProviderOptionsSnapshot {
  return {
    providerId: provider.id, availability: provider.availability, models: provider.models,
    selectedModelId: selected.modelId, selectedReasoningEffort: selected.reasoningEffort,
    permissionSupport: provider.permissionSupport, selectedPermissionMode: selected.permissionMode,
    interactionModeSupport: provider.interactionModeSupport, selectedInteractionMode: selected.interactionMode,
    fastModeSupport: provider.fastModeSupport, selectedFastMode: null,
    compactionSupport: provider.compactionSupport, skillSupport: provider.skillSupport,
    attachmentLimits: catalogAttachmentLimits(), attachmentWarnings: [], nativeAppAccess: provider.nativeAppAccess,
  }
}
