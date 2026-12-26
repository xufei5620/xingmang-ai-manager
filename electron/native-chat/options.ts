import {
  NATIVE_CHAT_GUARD_MESSAGES,
  NativeChatAdapterError,
  isInteractionMode,
  isPermissionMode,
  mapErrorToNativeChatError,
  normalizePermissionBoundaryEntry,
  type ChatInteractionMode,
  type ChatPermissionMode,
  type NativeChatErrorCode,
  type NativeChatPermissionBoundaryEntry,
  type NativeChatProviderOptions,
  type NativeChatResult,
  type NativeChatTokenUsage,
} from './types'

export type NativeChatPermissionResolution =
  | { readonly ok: true; readonly mode: ChatPermissionMode; readonly fellBackFrom: string | null }
  | { readonly ok: false; readonly errorCode: 'PERMISSION_MODE_REQUIRED' | 'PERMISSION_MODE_UNSUPPORTED'; readonly rejectedMode: unknown }

export interface ExecutionOptionsInput {
  readonly requestedModelId: string | null | undefined
  readonly requestedEffort: string | null | undefined
  readonly explicitPermissionMode: ChatPermissionMode | null | undefined
  readonly storedPermissionMode: unknown
  readonly sessionPermissionMode: ChatPermissionMode | null | undefined
  readonly requestedInteractionMode: ChatInteractionMode | null | undefined
  readonly defaultInteractionMode: ChatInteractionMode | null
  readonly hasImageAttachment?: boolean
}

export interface ResolvedExecutionOptions {
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode
  readonly fellBackPermissionFrom: string | null
  readonly interactionMode: ChatInteractionMode | null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function normalizePositiveContextWindow(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

export const NATIVE_CHAT_EFFORT_DISPLAY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  off: '关',
  none: '关',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: 'Ultra',
  persistent: '持续',
})

/** 统一思考强度中文展示文案；未收录的自定义档位保留原展示名或标识。 */
export function formatNativeChatEffortLabel(
  effortId: string,
  fallbackDisplayName?: string | null,
): string {
  const trimmedId = effortId.trim()
  const mapped = NATIVE_CHAT_EFFORT_DISPLAY_LABELS[trimmedId.toLowerCase()]
  if (mapped) return mapped
  return typeof fallbackDisplayName === 'string' && fallbackDisplayName.trim()
    ? fallbackDisplayName.trim()
    : trimmedId
}

function normalizeEffortOptions(value: unknown): NativeChatProviderOptions['effortOptions'] {
  if (value === undefined) return undefined
  if (value === null || !Array.isArray(value)) return null
  const out = value
    .filter((entry): entry is Record<string, unknown> => isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.trim().length > 0)
    .map((entry) => ({
      id: entry.id as string,
      displayName: formatNativeChatEffortLabel(
        entry.id as string,
        typeof entry.displayName === 'string' ? entry.displayName : undefined,
      ),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
    }))
  return out.length > 0 ? out : null
}

function normalizeDefaultEffort(
  efforts: NativeChatProviderOptions['effortOptions'],
  rawDefault: unknown,
): string | null | undefined {
  if (efforts && typeof rawDefault === 'string' && efforts.some((e) => e.id === rawDefault)) {
    return rawDefault
  }
  return rawDefault === null ? null : undefined
}

function normalizeSupportedPermissionModes(modes: readonly unknown[] | undefined): ChatPermissionMode[] {
  if (!Array.isArray(modes)) return []
  const seen = new Set<ChatPermissionMode>()
  for (const mode of modes) {
    if (isPermissionMode(mode)) seen.add(mode)
  }
  return [...seen]
}

/** 规范化工具原生能力探测结果，保留不可读项的 `null`/`undefined` 诚实语义。 */
export function normalizeNativeChatProviderOptions(raw: NativeChatProviderOptions): NativeChatProviderOptions {
  const permissionModes = normalizeSupportedPermissionModes(raw.permissionModes)
  const models = Array.isArray(raw.models)
    ? raw.models.map((model) => {
        const { reasoningEfforts: rawEfforts, defaultReasoningEffort: rawDefaultEffort, ...base } = model
        const contextWindowTokens = normalizePositiveContextWindow(model.contextWindowTokens)
        if (!model.supportsReasoningEffort) {
          return { ...base, contextWindowTokens }
        }
        const efforts = normalizeEffortOptions(rawEfforts)
        const defaultEffort = normalizeDefaultEffort(efforts, rawDefaultEffort)
        return {
          ...base,
          contextWindowTokens,
          ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
          ...(defaultEffort !== undefined ? { defaultReasoningEffort: defaultEffort } : {}),
        }
      })
    : []

  const defaultModelId =
    typeof raw.defaultModelId === 'string' && models.some((m) => m.id === raw.defaultModelId) ? raw.defaultModelId : null
  const effortOptions = normalizeEffortOptions(raw.effortOptions)
  const defaultEffort = normalizeDefaultEffort(effortOptions, raw.defaultEffort)
  const defaultPermissionMode =
    isPermissionMode(raw.defaultPermissionMode) && permissionModes.includes(raw.defaultPermissionMode)
      ? raw.defaultPermissionMode
      : permissionModes.includes('ask') ? 'ask' : null
  const interactionModeSupport = raw.interactionModeSupport?.supported
    ? {
        supported: true as const,
        modes: raw.interactionModeSupport.modes.filter((mode) => isInteractionMode(mode)),
        defaultMode: isInteractionMode(raw.interactionModeSupport.defaultMode) ? raw.interactionModeSupport.defaultMode : 'default',
      }
    : ({ supported: false as const })
  const permissionBoundaries: readonly NativeChatPermissionBoundaryEntry[] | undefined =
    Array.isArray(raw.permissionBoundaries) ? raw.permissionBoundaries.map(normalizePermissionBoundaryEntry) : undefined

  return {
    providerId: raw.providerId,
    models,
    defaultModelId,
    ...(effortOptions !== undefined ? { effortOptions } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(raw.contextWindowTokens !== undefined ? { contextWindowTokens: normalizePositiveContextWindow(raw.contextWindowTokens) } : {}),
    permissionModes,
    defaultPermissionMode,
    ...(permissionBoundaries !== undefined ? { permissionBoundaries } : {}),
    interactionModeSupport,
    supportsPlanMode: Boolean(interactionModeSupport.supported && interactionModeSupport.modes.includes('plan')),
  }
}

/** 解析并校验权限档位；缺失或失效时严格回落 `'ask'`，工具不支持 `'ask'` 时拒绝。 */
export function resolveNativeChatPermissionMode(
  supportedModes: readonly ChatPermissionMode[],
  storedMode: unknown,
  explicitMode?: ChatPermissionMode | null,
): NativeChatPermissionResolution {
  const validSupported = normalizeSupportedPermissionModes(supportedModes)
  if (explicitMode !== undefined && explicitMode !== null) {
    return isPermissionMode(explicitMode) && validSupported.includes(explicitMode)
      ? { ok: true, mode: explicitMode, fellBackFrom: null }
      : { ok: false, errorCode: 'PERMISSION_MODE_UNSUPPORTED', rejectedMode: explicitMode }
  }
  if (isPermissionMode(storedMode) && validSupported.includes(storedMode)) {
    return { ok: true, mode: storedMode, fellBackFrom: null }
  }
  if (validSupported.includes('ask')) {
    const raw = storedMode !== undefined && storedMode !== null && String(storedMode).trim() ? String(storedMode) : null
    return { ok: true, mode: 'ask', fellBackFrom: raw }
  }
  return { ok: false, errorCode: 'PERMISSION_MODE_REQUIRED', rejectedMode: storedMode }
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 过滤全 0 占位与无效用量，绝不用 0 填充未知 token 消耗。 */
export function normalizeNativeChatTokenUsage(raw: unknown): NativeChatTokenUsage | undefined {
  if (!isPlainRecord(raw)) return undefined
  const fields = {
    inputTokens: isNonNegativeFiniteNumber(raw.inputTokens) ? raw.inputTokens : undefined,
    outputTokens: isNonNegativeFiniteNumber(raw.outputTokens) ? raw.outputTokens : undefined,
    totalTokens: isNonNegativeFiniteNumber(raw.totalTokens) ? raw.totalTokens : undefined,
    cacheReadTokens: isNonNegativeFiniteNumber(raw.cacheReadTokens) ? raw.cacheReadTokens : undefined,
    cacheWriteTokens: isNonNegativeFiniteNumber(raw.cacheWriteTokens) ? raw.cacheWriteTokens : undefined,
  }
  if (!Object.values(fields).some((v) => v !== undefined && v > 0)) return undefined
  const contextWindowTokens = normalizePositiveContextWindow(raw.contextWindowTokens)
  return {
    ...(fields.inputTokens !== undefined ? { inputTokens: fields.inputTokens } : {}),
    ...(fields.outputTokens !== undefined ? { outputTokens: fields.outputTokens } : {}),
    ...(fields.totalTokens !== undefined ? { totalTokens: fields.totalTokens } : {}),
    ...(fields.cacheReadTokens !== undefined ? { cacheReadTokens: fields.cacheReadTokens } : {}),
    ...(fields.cacheWriteTokens !== undefined ? { cacheWriteTokens: fields.cacheWriteTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  }
}

function makeOptionError(code: NativeChatErrorCode, customerMessage: string): { readonly ok: false; readonly error: NativeChatResult<never> } {
  return {
    ok: false,
    error: {
      ok: false,
      error: mapErrorToNativeChatError(new NativeChatAdapterError(code, customerMessage, { customerMessage, retryable: false })),
    },
  }
}

/** 校验并解析当次打开/发送实际生效的模型、思考强度、权限与交互模式。 */
export function resolveExecutionOptions(
  providerOptions: NativeChatProviderOptions,
  params: ExecutionOptionsInput,
): { readonly ok: true; readonly value: ResolvedExecutionOptions } | { readonly ok: false; readonly error: NativeChatResult<never> } {
  let resolvedModelId: string | null = null
  let matchedModel = null
  if (params.requestedModelId !== undefined && params.requestedModelId !== null) {
    const trimmed = params.requestedModelId.trim()
    if (!trimmed) return makeOptionError('MODEL_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.emptyModelId)
    matchedModel = providerOptions.models.find((m) => m.id === trimmed) ?? null
    if (!matchedModel) return makeOptionError('MODEL_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.unsupportedModel)
    resolvedModelId = matchedModel.id
  } else if (providerOptions.defaultModelId !== null) {
    matchedModel = providerOptions.models.find((m) => m.id === providerOptions.defaultModelId) ?? null
    resolvedModelId = matchedModel ? matchedModel.id : null
  }

  if (params.hasImageAttachment && matchedModel && !matchedModel.supportsImages) {
    return makeOptionError('ATTACHMENT_IMAGES_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.imagesUnsupportedByModel)
  }

  const availableEfforts = matchedModel
    ? (matchedModel.supportsReasoningEffort
        ? (matchedModel.reasoningEfforts !== undefined ? matchedModel.reasoningEfforts : (providerOptions.effortOptions ?? null))
        : null)
    : (providerOptions.effortOptions ?? null)
  const defaultEffortCandidate = matchedModel
    ? (matchedModel.defaultReasoningEffort !== undefined ? matchedModel.defaultReasoningEffort : (providerOptions.defaultEffort ?? null))
    : (providerOptions.defaultEffort ?? null)

  let resolvedEffort: string | null = null
  if (params.requestedEffort !== undefined && params.requestedEffort !== null) {
    const trimmed = typeof params.requestedEffort === 'string' ? params.requestedEffort.trim() : ''
    if ((matchedModel && !matchedModel.supportsReasoningEffort) || !trimmed || !availableEfforts?.some((e) => e.id === trimmed)) {
      return makeOptionError('EFFORT_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedEffort)
    }
    resolvedEffort = trimmed
  } else if (defaultEffortCandidate && availableEfforts?.some((e) => e.id === defaultEffortCandidate)) {
    resolvedEffort = defaultEffortCandidate
  }

  const storedCandidate = params.storedPermissionMode !== undefined ? params.storedPermissionMode : params.sessionPermissionMode
  const perm = resolveNativeChatPermissionMode(providerOptions.permissionModes, storedCandidate, params.explicitPermissionMode)
  if (!perm.ok) {
    return perm.errorCode === 'PERMISSION_MODE_REQUIRED'
      ? makeOptionError('PERMISSION_MODE_REQUIRED', NATIVE_CHAT_GUARD_MESSAGES.permissionModeRequired)
      : makeOptionError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedPermissionMode)
  }

  let resolvedInteractionMode: ChatInteractionMode | null = params.defaultInteractionMode
  if (params.requestedInteractionMode !== undefined && params.requestedInteractionMode !== null) {
    if (!providerOptions.interactionModeSupport.supported || !isInteractionMode(params.requestedInteractionMode) || !providerOptions.interactionModeSupport.modes.includes(params.requestedInteractionMode)) {
      return makeOptionError('INTERACTION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedInteractionMode)
    }
    resolvedInteractionMode = params.requestedInteractionMode
  } else if (resolvedInteractionMode === null && providerOptions.interactionModeSupport.supported) {
    resolvedInteractionMode = providerOptions.interactionModeSupport.defaultMode
  }

  return {
    ok: true,
    value: {
      modelId: resolvedModelId,
      reasoningEffort: resolvedEffort,
      permissionMode: perm.mode,
      fellBackPermissionFrom: perm.fellBackFrom,
      interactionMode: resolvedInteractionMode,
    },
  }
}
