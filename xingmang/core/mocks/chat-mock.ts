import {
  applyChatProjectUpdate,
  buildChatProjectPage,
  buildChatStatus,
  hasCompletedChatAnswer,
  groupChatProjects,
  CHAT_BUILTIN_DEFAULT_PROVIDER_ID,
  CHAT_CONVERSATION_TITLE_MAX_LENGTH,
  CHAT_FILE_CHANGE_SCAN_LIMITS,
  CHAT_PLAN_DECISIONS,
  CHAT_PROJECT_CONVERSATION_FIELDS,
  CHAT_QUESTION_LIMITS,
  CHAT_VOICE_INPUT_STATES,
  isSafeSystemOpenFileName,
  type ChatApprovalDetails,
  type ChatAttachmentCompatibilityWarning,
  type ChatAttachmentKind,
  type ChatAttachmentLimits,
  type ChatAttachmentSource,
  type ChatBillingSourceKind,
  type ChatCancelVoiceModelDownloadResult,
  type ChatCompactionSupport,
  type ChatCompactContextInput,
  type ChatCompactContextResult,
  type ChatContextUsage,
  type ChatConversationDetail,
  type ChatConversationDefaultsSnapshot,
  type ChatConversationListPage,
  type ChatConversationStatus,
  type ChatConversationSummary,
  type ChatCreateConversationInput,
  type ChatDefaultProviderSnapshot,
  type ChatDomainEvent,
  type ChatBridgeService,
  type ChatDownloadVoiceModelResult,
  type ChatDraft,
  type ChatErrorCode,
  type ChatFastModeState,
  type ChatFastModeSupport,
  type ChatFileChangeDiffResult,
  type ChatFileChangeItem,
  type ChatFileChangeRefInput,
  type ChatForkToCliResult,
  type ChatGetConversationInput,
  type ChatInteractionMode,
  type ChatInteractiveRequest,
  type ChatInteractiveResponseInput,
  type ChatInteractiveResponseResult,
  type ChatMessageAttachmentInput,
  type ChatMessageRecord,
  type ChatMissingDefaultNotice,
  type ChatModelOption,
  type ChatOpenFileChangeResult,
  type ChatOpenInNativeAppResult,
  type ChatOpenSystemMicrophoneSettingsResult,
  type ChatPermissionMode,
  type ChatPermissionSupport,
  type ChatPlanDecision,
  type ChatProjectFolderRef,
  type ChatProjectPreference,
  type ChatProviderCatalogSnapshot,
  type ChatProviderOption,
  type ChatProviderOptionsSnapshot,
  type ChatQuestionPromptRequest,
  type ChatRemoveAttachmentInput,
  type ChatRemoveAttachmentResult,
  type ChatRevealFileChangeResult,
  type ChatSelectAttachmentsInput,
  type ChatSelectAttachmentsResult,
  type ChatSelectProjectFolderInput,
  type ChatSelectProjectFolderResult,
  type ChatSendMessageInput,
  type ChatSendMessageResult,
  type ChatSkillInvocationSupport,
  type ChatStagedAttachmentDraft,
  type ChatStartVoiceInputInput,
  type ChatStartVoiceInputResult,
  type ChatStopTurnResult,
  type ChatStopVoiceInputInput,
  type ChatStopVoiceInputResult,
  type ChatToolColumnPreferences,
  type ChatToolInstallation,
  type ChatTurnFileChanges,
  type ChatTurnStopReason,
  type ChatUpdateConversationOptionsInput,
  type ChatUpdateDefaultsInput,
  type ChatUpdateToolColumnPreferencesInput,
  type ChatVoiceInputSnapshot,
  type ChatVoiceInputState,
} from '../chat-contract'
import {
  uiErr,
  uiOk,
  type UiAccountLease,
  type UiDomainError,
  type UiPlatformId,
  type UiResult,
  type UiSiteId,
  type UiUnsubscribe,
} from '../common'

import type { MockBillingFundsStatus } from './billing-mock'

export type MockChatScenarioId =
  | 'ready'
  | 'unauthenticated'
  | 'zero-balance'
  | 'no-subscription'
  | 'unsubscribed'
  | 'stale-defaults'
  | 'tool-not-installed'
  | 'no-deepseek'
  | 'context-unknown'
  | 'awaiting-answer'
  | 'failure'

export type ChatMockAsyncGateHook = (operation: string) => Promise<void>

export interface MockChatStateReader {
  getScenario(): MockChatScenarioId
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getPlatform(): UiPlatformId
  getSessionRevision(): number
  getRemovedProviders?(): readonly string[]
  getUnsupportedSkillProviders?(): readonly string[]
  getPermissionSupportOverrides?(): Readonly<Record<string, ChatPermissionSupport>>
  isOwnDeepSeekCredentialConfigured?(lease: UiAccountLease | null): boolean
  isSiteDeepSeekAvailable?(): boolean
  hasAvailableFunds?(): boolean
  getFundsStatus?(): MockBillingFundsStatus
  now?(): Date
  getTurnStepDelayMs?(): number
  onDefaultProviderChanged?(providerId: string): void
}

interface StagedAttachmentState {
  readonly ref: ChatMessageAttachmentInput
  readonly ownerSlot: string
  readonly sessionRevision: number
  readonly conversationId: string | null
}

interface StagedProjectFolderState {
  readonly ref: ChatProjectFolderRef
  readonly parentName: string
  readonly ownerSlot: string
  readonly sessionRevision: number
}

interface MutableConversationState {
  detail: ChatConversationDetail
  readAt?: string
  answeredAt?: string
}

interface StoredProviderDefaults {
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: string | null
  interactionMode: string | null
  fastMode: boolean | null
  updatedAt: string
}

interface StoredDefaultProvider {
  providerId: string
  updatedAt: string
}

interface ActiveTurnHandle {
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  cancelled: boolean
  scheduled: boolean
  readonly timers: ReturnType<typeof setTimeout>[]
  readonly steps: Array<() => void>
  emittedProgress: boolean
}

const CONSERVATIVE_MAX_PERMISSION: ChatPermissionMode = 'ask'
const STATUS_PROVIDERS = ['codex', 'claude', CHAT_BUILTIN_DEFAULT_PROVIDER_ID]

const DEFAULT_PROJECT_FOLDER: ChatProjectFolderRef = {
  folderId: 'workspace-default',
  displayName: '默认工作目录',
  isDefaultWorkspace: true,
}

const DEFAULT_VOICE_MODEL_SIZE_BYTES = 740_000_000
const DEFAULT_VOICE_MODEL_SIZE_LABEL = '740 MB'

const DEFAULT_ATTACHMENT_LIMITS: ChatAttachmentLimits = {
  maxCount: 6,
  maxSingleFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 25 * 1024 * 1024,
  allowedKinds: ['image', 'text', 'file'],
}

const VALID_ATTACHMENT_SOURCES = new Set<ChatAttachmentSource>(['dialog', 'paste', 'drop'])
const SKILL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const OPAQUE_CHANGE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const SAFE_MIME_TYPE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}$/
const SENSITIVE_DISPLAY_PREFIX_PATTERN = /(?:^|\b)(?:sk-|ghp_|gho_|ghu_|ghs_|AKIA|Bearer\s+)/i
const NON_TEXT_BINARY_MIME_PREFIXES = ['audio/', 'video/', 'font/'] as const
const NON_TEXT_BINARY_MIME_EXACT = new Set([
  'application/octet-stream',
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-tar',
])

interface SeededFileDiffEntry {
  readonly item: ChatFileChangeItem
  readonly diffText: string
}

function parseOpaqueChangeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !OPAQUE_CHANGE_ID_PATTERN.test(trimmed)) return null
  if (trimmed.includes('..') || /[\\/]/.test(trimmed)) return null
  if (/^[a-zA-Z]:/.test(trimmed) || /^file:/i.test(trimmed)) return null
  return trimmed
}

function buildTruncatedDiffResult(diffText: string): { readonly text: string; readonly truncated: boolean } {
  const lines = diffText.split(/\r?\n/)
  let truncated = false
  let candidate = diffText
  if (lines.length > CHAT_FILE_CHANGE_SCAN_LIMITS.maxDiffPreviewLines) {
    candidate = lines.slice(0, CHAT_FILE_CHANGE_SCAN_LIMITS.maxDiffPreviewLines).join('\n')
    truncated = true
  }
  const encoder = new TextEncoder()
  const encoded = encoder.encode(candidate)
  if (encoded.byteLength > CHAT_FILE_CHANGE_SCAN_LIMITS.maxDiffPreviewBytes) {
    const decoder = new TextDecoder('utf-8', { fatal: false })
    candidate = decoder.decode(encoded.slice(0, CHAT_FILE_CHANGE_SCAN_LIMITS.maxDiffPreviewBytes))
    truncated = true
  }
  return { text: candidate, truncated }
}

function isImageMimeType(mimeType: string | undefined): boolean {
  return typeof mimeType === 'string' && mimeType.trim().toLowerCase().startsWith('image/')
}

function isImageAttachment(item: { readonly kind: ChatAttachmentKind; readonly mimeType?: string }): boolean {
  return item.kind === 'image' || isImageMimeType(item.mimeType)
}

function validateAttachmentKindAndMime(kind: ChatAttachmentKind, mimeType: string | undefined): string | null {
  if (!mimeType) return null
  const lower = mimeType.trim().toLowerCase()
  const imageMime = lower.startsWith('image/')
  if (kind === 'image' && !imageMime) {
    return '附件类型与媒体格式不一致，图片附件仅支持 image/* 媒体类型。'
  }
  if (kind !== 'image' && imageMime) {
    return '附件类型与媒体格式不一致，图片媒体类型必须标注为 image。'
  }
  if (
    kind === 'text' &&
    (NON_TEXT_BINARY_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
      NON_TEXT_BINARY_MIME_EXACT.has(lower))
  ) {
    return '附件类型与媒体格式不一致，纯文本附件不支持该二进制或音视频媒体类型。'
  }
  return null
}

function validateSafeDisplayLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 255) return null
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null
  if (/[\\/]/.test(trimmed)) return null
  if (/^[a-zA-Z]:/.test(trimmed) || /^file:/i.test(trimmed)) return null
  if (trimmed === '.' || trimmed === '..') return null
  if (SENSITIVE_DISPLAY_PREFIX_PATTERN.test(trimmed)) return null
  return trimmed
}

function toSafeAttachmentRef(ref: ChatMessageAttachmentInput): ChatMessageAttachmentInput {
  return {
    attachmentId: ref.attachmentId,
    name: ref.name,
    kind: ref.kind,
    ...(ref.mimeType ? { mimeType: ref.mimeType } : {}),
    sizeBytes: ref.sizeBytes,
  }
}

function defaultFolderForLabel(projectLabel: string | null): ChatProjectFolderRef {
  if (projectLabel && projectLabel.trim()) {
    return {
      folderId: DEFAULT_PROJECT_FOLDER.folderId,
      displayName: projectLabel.trim(),
      isDefaultWorkspace: true,
    }
  }
  return DEFAULT_PROJECT_FOLDER
}

function buildProviderCatalog(
  scenario: MockChatScenarioId,
  platform: UiPlatformId,
  removedProviders: readonly string[] = [],
  ownDeepSeekConfigured = false,
  siteDeepSeekAvailable = scenario !== 'no-deepseek',
  unsupportedSkillProviders: readonly string[] = [],
  permissionSupportOverrides: Readonly<Record<string, ChatPermissionSupport>> = {},
): readonly ChatProviderOption[] {
  const reportWindow = scenario !== 'context-unknown'
  const unsupportedSkillSet = new Set(unsupportedSkillProviders)
  const resolveSkillSupport = (
    providerId: string,
    displayName: string,
    invocationPrefix: '/' | '$',
  ): ChatSkillInvocationSupport =>
    unsupportedSkillSet.has(providerId)
      ? {
          supported: false,
          unsupportedReason: `${displayName} 当前暂不支持在原生对话中附带技能发送。`,
        }
      : {
          supported: true,
          invocationPrefix,
          maxSkillsPerMessage: 16,
        }

  const availability = scenario === 'tool-not-installed' ? 'not-installed' : 'ready'
  const unavailableReason =
    scenario === 'tool-not-installed' ? '尚未安装该工具，完成安装与配置后即可开启对话。' : undefined
  const canOpenDesktop = platform !== 'linux' && scenario !== 'tool-not-installed'
  const desktopUnavailableReason =
    scenario === 'tool-not-installed'
      ? '尚未安装该工具的桌面端，请先安装后再尝试打开。'
      : platform === 'linux'
        ? '当前系统暂未开放从桌面端直接打开该对话。'
        : undefined
  const cliForkUnavailableReason =
    scenario === 'tool-not-installed' ? '尚未安装命令行工具，请先安装后再复制到命令行继续。' : undefined

  const dshOwnOk = ownDeepSeekConfigured
  const dshSiteOk = siteDeepSeekAvailable
  const dshAvailability: ChatProviderOption['availability'] =
    scenario === 'tool-not-installed'
      ? 'not-installed'
      : !dshSiteOk && !dshOwnOk
        ? 'not-configured'
        : 'ready'
  const dshActiveSource: ChatBillingSourceKind | null = dshSiteOk
    ? 'xingmang-account'
    : dshOwnOk
      ? 'customer-own-credential'
      : null
  const dshUnavailableReason =
    dshAvailability === 'not-installed'
      ? '尚未安装 DeepSeek 工具，完成安装与配置后即可开启对话。'
      : dshAvailability === 'not-configured'
        ? '当前账号服务暂未提供 DeepSeek 型号，且尚未填写自有 DeepSeek 凭据；可前往填写自有凭据，或先使用其他可用工具。'
        : undefined
  const dshDesktopUnavailableReason =
    dshAvailability === 'not-installed'
      ? '尚未安装 DeepSeek 桌面端，请先安装后再尝试打开。'
      : platform === 'linux'
        ? 'Linux 端暂无 DeepSeek 官方桌面应用，Windows 与 Apple 芯片 Mac 支持官方桌面端。'
        : undefined

  const xingmangAccountBillingSource: ChatProviderOption['billingSource'] = {
    activeSource: 'xingmang-account',
    ownCredentialConfigured: false,
    availableSources: [
      {
        kind: 'xingmang-account',
        displayName: '星芒账号',
        configured: true,
        available: true,
        supportStatus: 'supported',
      },
    ],
  }

  const claudeModels: readonly ChatModelOption[] = [
    {
      id: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      isDefault: true,
      supportsImages: true,
      ...(reportWindow ? { contextWindowTokens: 200_000 } : {}),
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中', isDefault: true },
        { id: 'high', displayName: '高' },
        { id: 'max', displayName: '最高' },
      ],
      defaultReasoningEffort: 'medium',
      supportsFastMode: true,
    },
    {
      id: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      isDefault: false,
      supportsImages: true,
      ...(reportWindow ? { contextWindowTokens: 200_000 } : {}),
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中' },
        { id: 'high', displayName: '高', isDefault: true },
      ],
      defaultReasoningEffort: 'high',
      supportsFastMode: true,
    },
    {
      id: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      isDefault: false,
      supportsImages: true,
      ...(reportWindow ? { contextWindowTokens: 200_000 } : {}),
      supportsReasoningEffort: false,
      supportsFastMode: false,
    },
  ]

  const codexModels: readonly ChatModelOption[] = [
    {
      id: 'gpt-5.4',
      displayName: 'GPT-5.4',
      isDefault: true,
      supportsImages: true,
      ...(reportWindow ? { contextWindowTokens: 400_000 } : {}),
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中', isDefault: true },
        { id: 'high', displayName: '高' },
        { id: 'xhigh', displayName: '超高' },
      ],
      defaultReasoningEffort: 'medium',
      supportsFastMode: true,
    },
    {
      id: 'gpt-5.3-codex',
      displayName: 'GPT-5.3 Codex',
      isDefault: false,
      supportsImages: true,
      ...(reportWindow ? { contextWindowTokens: 200_000 } : {}),
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中' },
        { id: 'high', displayName: '高', isDefault: true },
      ],
      defaultReasoningEffort: 'high',
      supportsFastMode: true,
    },
    {
      id: 'gpt-4.1-mini',
      displayName: 'GPT-4.1 Mini',
      isDefault: false,
      supportsImages: true,
      supportsReasoningEffort: false,
      supportsFastMode: false,
    },
  ]

  const dshModels: readonly ChatModelOption[] = [
    {
      id: 'deepseek-flash',
      displayName: 'DeepSeek Flash',
      isDefault: true,
      supportsImages: true,
      ...(reportWindow ? { contextWindowTokens: 128_000 } : {}),
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'off', displayName: '关' },
        { id: 'low', displayName: '低' },
        { id: 'high', displayName: '高', isDefault: true },
        { id: 'max', displayName: '最高' },
      ],
      defaultReasoningEffort: 'high',
      supportsFastMode: false,
    },
    {
      id: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      isDefault: false,
      supportsImages: false,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'off', displayName: '关' },
        { id: 'low', displayName: '低' },
        { id: 'high', displayName: '高', isDefault: true },
        { id: 'max', displayName: '最高' },
      ],
      defaultReasoningEffort: 'high',
      supportsFastMode: false,
    },
  ]

  const crossAccountNote = '工具自身的桌面端与命令行不区分星芒账号，切换星芒账号后原生端仍会列出本机全部记录。'

  const catalog: ChatProviderOption[] = [
    {
      id: CHAT_BUILTIN_DEFAULT_PROVIDER_ID,
      displayName: 'DeepSeek',
      homepageFeatured: true,
      availability: dshAvailability,
      ...(dshUnavailableReason ? { unavailableReason: dshUnavailableReason } : {}),
      models: dshModels,
      permissionSupport: permissionSupportOverrides[CHAT_BUILTIN_DEFAULT_PROVIDER_ID] ?? {
        supported: true,
        modes: ['ask', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: false,
      },
      fastModeSupport: {
        supported: false,
      },
      compactionSupport: {
        supported: false,
      },
      skillSupport: resolveSkillSupport(CHAT_BUILTIN_DEFAULT_PROVIDER_ID, 'DeepSeek', '/'),
      billingSource: {
        activeSource: dshActiveSource,
        ownCredentialConfigured: dshOwnOk,
        availableSources: [
          {
            kind: 'xingmang-account',
            displayName: '星芒账号',
            configured: dshSiteOk,
            available: dshSiteOk,
            supportStatus: dshSiteOk ? 'supported' : 'unsupported',
          },
          {
            kind: 'customer-own-credential',
            displayName: '客户自有 DeepSeek 凭据',
            configured: dshOwnOk,
            available: true,
            supportStatus: 'supported',
          },
        ],
      },
      nativeAppAccess: {
        storageDirectoryKind: 'unverified',
        nativeDesktopVisibility: platform === 'linux' ? 'not-visible' : 'unverified',
        nativeCliResumeVisibility: 'not-visible',
        canForkToCli: false,
        canOpenNativeDesktopApp: platform !== 'linux' && dshAvailability !== 'not-installed',
        ...(dshDesktopUnavailableReason ? { nativeDesktopUnavailableReason: dshDesktopUnavailableReason } : {}),
        forkToCliUnavailableReason: 'DeepSeek Harness 的终端界面为社区作品，默认不安装，暂不支持复制到命令行继续对话。',
        crossAccountNote: 'Windows 与 Apple 芯片 Mac 支持官方桌面端，对话存放位置与桌面可见性待真机核实。',
      },
    },
    {
      id: 'codex',
      displayName: 'Codex',
      homepageFeatured: true,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      models: codexModels,
      permissionSupport: permissionSupportOverrides.codex ?? {
        supported: true,
        modes: ['ask', 'auto', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: true,
        modes: ['default', 'plan'],
        defaultMode: 'default',
      },
      fastModeSupport: {
        supported: true,
        defaultEnabled: false,
        perModel: true,
      },
      compactionSupport: {
        supported: true,
        supportsCustomInstructions: false,
      },
      skillSupport: resolveSkillSupport('codex', 'Codex', '$'),
      billingSource: xingmangAccountBillingSource,
      nativeAppAccess: {
        storageDirectoryKind: 'tool-native-home',
        nativeDesktopVisibility: platform === 'linux' ? 'not-visible' : 'unverified',
        nativeCliResumeVisibility: 'visible',
        canForkToCli: scenario !== 'tool-not-installed',
        canOpenNativeDesktopApp: canOpenDesktop,
        ...(desktopUnavailableReason ? { nativeDesktopUnavailableReason: desktopUnavailableReason } : {}),
        ...(cliForkUnavailableReason ? { forkToCliUnavailableReason: cliForkUnavailableReason } : {}),
        crossAccountNote,
      },
    },
    {
      id: 'claude',
      displayName: 'Claude Code',
      homepageFeatured: true,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      models: claudeModels,
      permissionSupport: permissionSupportOverrides.claude ?? {
        supported: true,
        modes: ['ask', 'accept-edits', 'auto', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: true,
        modes: ['default', 'plan'],
        defaultMode: 'default',
      },
      fastModeSupport: {
        supported: true,
        defaultEnabled: false,
        perModel: true,
      },
      compactionSupport: {
        supported: true,
        supportsCustomInstructions: true,
      },
      skillSupport: resolveSkillSupport('claude', 'Claude Code', '/'),
      billingSource: xingmangAccountBillingSource,
      nativeAppAccess: {
        storageDirectoryKind: 'tool-native-home',
        nativeDesktopVisibility: 'not-visible',
        nativeCliResumeVisibility: 'resume-by-id-only',
        canForkToCli: scenario !== 'tool-not-installed',
        canOpenNativeDesktopApp: canOpenDesktop,
        ...(desktopUnavailableReason ? { nativeDesktopUnavailableReason: desktopUnavailableReason } : {}),
        ...(cliForkUnavailableReason ? { forkToCliUnavailableReason: cliForkUnavailableReason } : {}),
        crossAccountNote,
      },
    },
    {
      id: 'grok',
      displayName: 'Grok',
      homepageFeatured: true,
      availability: 'unavailable',
      unavailableReason: 'Grok 原生对话接入尚未完成，当前暂不可用；目前可先使用 DeepSeek、Codex 或 Claude Code。',
      models: [],
      permissionSupport: permissionSupportOverrides.grok ?? {
        supported: true,
        modes: ['ask', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: false,
      },
      fastModeSupport: {
        supported: false,
      },
      compactionSupport: {
        supported: false,
      },
      skillSupport: {
        supported: false,
        unsupportedReason: 'Grok 原生对话接入尚未完成，暂不支持附带技能发送。',
      },
      billingSource: {
        activeSource: null,
        ownCredentialConfigured: false,
        availableSources: [
          {
            kind: 'xingmang-account',
            displayName: '星芒账号',
            configured: false,
            available: false,
            supportStatus: 'unverified',
          },
        ],
      },
      nativeAppAccess: {
        storageDirectoryKind: 'unverified',
        nativeDesktopVisibility: 'not-visible',
        nativeCliResumeVisibility: 'unverified',
        canForkToCli: false,
        canOpenNativeDesktopApp: false,
        nativeDesktopUnavailableReason: '当前工具仅支持在命令行中使用，无独立桌面应用。',
        forkToCliUnavailableReason: 'Grok 原生对话接入尚未完成，暂不支持复制到命令行继续对话。',
      },
    },
    {
      id: 'antigravity',
      displayName: 'Antigravity',
      homepageFeatured: true,
      availability: 'unavailable',
      unavailableReason: 'Antigravity 原生对话接入及星芒账号兼容性待核实，当前暂不可用；目前可先使用 DeepSeek、Codex 或 Claude Code。',
      models: [],
      permissionSupport: permissionSupportOverrides.antigravity ?? {
        supported: true,
        modes: ['ask', 'accept-edits', 'auto', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: false,
      },
      fastModeSupport: {
        supported: false,
      },
      compactionSupport: {
        supported: false,
      },
      skillSupport: {
        supported: false,
        unsupportedReason: 'Antigravity 原生对话接入尚未开放，暂不支持附带技能发送。',
      },
      billingSource: {
        activeSource: null,
        ownCredentialConfigured: false,
        availableSources: [
          {
            kind: 'xingmang-account',
            displayName: '星芒账号',
            configured: false,
            available: false,
            supportStatus: 'unverified',
          },
        ],
      },
      nativeAppAccess: {
        storageDirectoryKind: 'unverified',
        nativeDesktopVisibility: 'unverified',
        nativeCliResumeVisibility: 'unverified',
        canForkToCli: false,
        canOpenNativeDesktopApp: false,
        nativeDesktopUnavailableReason: 'Antigravity 原生对话接入及星芒账号兼容性待核实，暂未开放从首页打开。',
        forkToCliUnavailableReason: 'Antigravity 原生对话接入尚未开放，暂不支持复制到命令行继续对话。',
      },
    },
  ]

  if (removedProviders.length === 0) return catalog
  const removedSet = new Set(removedProviders)
  return catalog.filter((p) => !removedSet.has(p.id))
}

function resolveDefaultEffort(model: ChatModelOption): string | null {
  if (!model.supportsReasoningEffort) return null
  if (model.defaultReasoningEffort) return model.defaultReasoningEffort
  return model.reasoningEfforts?.[0]?.id ?? null
}

function toSummary(detail: ChatConversationDetail): ChatConversationSummary {
  const {
    messages: _messages,
    pendingRequest: _pendingRequest,
    historyPagination: _historyPagination,
    ...summary
  } = detail
  return summary
}

function mockPreview(text: string): string | undefined {
  const line = text.replace(/\s+/g, ' ').trim()
  if (!line || SENSITIVE_DISPLAY_PREFIX_PATTERN.test(line)) return undefined
  return line.length > 80 ? line.slice(0, 79).replace(/[\ud800-\udbff]$/, '') + '…' : line
}

function indexSeedMessages(entry: MutableConversationState): void {
  // 只有预置记录没有结束事件。正常回答按实际完成时刻记，不能把开始流式输出的时刻当成回答时间。
  const latest = [...entry.detail.messages].reverse().filter(message => message.status === 'completed')
  entry.answeredAt = latest.find(message => hasCompletedChatAnswer(message))?.createdAt
  const last = latest.find(message => message.role === 'assistant' || message.role === 'user')
  entry.detail = { ...entry.detail, lastMessagePreview: last && mockPreview(last.content) }
}

function latestReceiptTime({ readAt = '', answeredAt = '' }: MutableConversationState): string {
  return readAt > answeredAt ? readAt : answeredAt
}

function recordAnswer(entry: MutableConversationState, completedAt: string): void {
  // 预览时钟可以固定，两次回答不能让同一份旧回执生效。
  const previous = latestReceiptTime(entry)
  entry.answeredAt = completedAt > previous ? completedAt : new Date(Date.parse(previous) + 1).toISOString()
}

function validAnswerTime(value: unknown): boolean {
  if (value === null) return true
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value
}

function scopedId(base: string, sessionRevision: number): string {
  return sessionRevision === 1 ? base : `${base}-r${sessionRevision}`
}

function computeTurnHasProgress(
  detail: ChatConversationDetail,
  turnId: string,
  reason?: ChatTurnStopReason,
  activeHandle?: ActiveTurnHandle,
): boolean {
  if (reason === 'app-restarted') return true
  if (activeHandle?.turnId === turnId && activeHandle.emittedProgress) return true
  return detail.messages.some(
    (m) =>
      m.turnId === turnId &&
      (m.role === 'reasoning' ||
        m.role === 'tool' ||
        m.activity !== undefined ||
        (m.role === 'assistant' && m.content.trim().length > 0)),
  )
}

function buildSeedConversations(
  scenario: MockChatScenarioId,
  lease: UiAccountLease,
  providers: readonly ChatProviderOption[],
  nowIso: string,
): MutableConversationState[] {
  const claude = providers.find((p) => p.id === 'claude') ?? providers[0]
  const codex = providers.find((p) => p.id === 'codex') ?? providers[0]
  if (!claude || !codex) return []

  const owner = { siteId: lease.siteId, userId: lease.userId }
  const rev = lease.sessionRevision

  if (scenario === 'context-unknown') {
    const runningTurnId = `turn-ctx-r${rev}-1`
    return [
      {
        detail: {
          conversationId: scopedId('conv-ctx-before-reply', rev),
          owner,
          providerId: claude.id,
          billingSourceKind: 'xingmang-account',
          title: '首条回复前（上下文未知）',
          projectLabel: 'workspace-demo',
          projectFolder: defaultFolderForLabel('workspace-demo'),
          runState: 'running',
          activeTurnId: runningTurnId,
          modelId: claude.models[0]?.id ?? null,
          reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
          fastMode: false,
          contextUsage: { status: 'unknown', reason: 'before-first-reply' },
          hasPendingRequest: false,
          nativeAppAccess: claude.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: null,
          messages: [
            {
              messageId: `msg-ctx-r${rev}-1`,
              turnId: runningTurnId,
              role: 'user',
              content: '请帮我梳理今天的工作目录结构。',
              createdAt: nowIso,
              status: 'completed',
            },
          ],
        },
      },
      {
        detail: {
          conversationId: scopedId('conv-ctx-window-only', rev),
          owner,
          providerId: codex.id,
          billingSourceKind: 'xingmang-account',
          title: '仅已知上下文窗口上限（待统计用量）',
          projectLabel: 'workspace-demo',
          projectFolder: defaultFolderForLabel('workspace-demo'),
          runState: 'idle',
          activeTurnId: null,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
          fastMode: false,
          contextUsage: { status: 'window-only', windowTokens: 200_000, reason: 'usage-unreported' },
          hasPendingRequest: false,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: null,
          messages: [
            {
              messageId: `msg-ctx-r${rev}-2`,
              turnId: `turn-ctx-r${rev}-2`,
              role: 'assistant',
              content: '已获取上下文总容量上限，等待首轮用量统计回报。',
              createdAt: nowIso,
              status: 'completed',
            },
          ],
        },
      },
      {
        detail: {
          conversationId: scopedId('conv-ctx-provider-unreported', rev),
          owner,
          providerId: codex.id,
          billingSourceKind: 'xingmang-account',
          title: '底层未上报上下文窗口（状态未知）',
          projectLabel: null,
          projectFolder: DEFAULT_PROJECT_FOLDER,
          runState: 'idle',
          activeTurnId: null,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'plan',
          fastMode: false,
          contextUsage: { status: 'unknown', reason: 'provider-unreported' },
          hasPendingRequest: false,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: null,
          messages: [],
        },
      },
    ]
  }

  if (scenario === 'awaiting-answer') {
    const permConvId = scopedId('conv-await-permission', rev)
    const permTurnId = `turn-perm-r${rev}-1`
    const permApproval: ChatApprovalDetails = {
      kind: 'command',
      aiPurpose: '检查当前工作区改动与暂存状态',
      command: 'git status --short',
      files: [],
      folderName: 'workspace-demo',
      trashDisposition: 'unknown',
      queuePosition: 1,
      queueTotal: 1,
      showCommandReasons: [],
      complete: true,
    }
    const permissionReq: ChatInteractiveRequest = {
      kind: 'permission',
      requestId: `req-perm-r${rev}-1`,
      conversationId: permConvId,
      turnId: permTurnId,
      sessionRevision: rev,
      toolName: 'Bash',
      summary: '运行本地只读状态检查命令',
      allowAlwaysSupported: false,
      approval: permApproval,
      createdAt: nowIso,
    }

    const qConvId = scopedId('conv-await-question', rev)
    const qTurnId = `turn-q-r${rev}-1`
    const questionReq: ChatInteractiveRequest = {
      kind: 'question',
      requestId: `req-q-r${rev}-1`,
      conversationId: qConvId,
      turnId: qTurnId,
      sessionRevision: rev,
      questions: [
        {
          id: 'target-module',
          question: '请确认接下来要先处理哪一项？',
          header: '处理方向',
          multiSelect: false,
          required: true,
          options: [
            { label: '对话接入', description: '优先跑通原生对话记录', recommended: true },
            { label: '充值订阅', description: '优先核对账户购买与兑换' },
          ],
        },
        {
          id: 'extra-note',
          question: '若有补充说明或口令，请填写（可选）',
          header: '补充信息',
          multiSelect: false,
          allowFreeText: true,
          secretInput: true,
          options: [],
        },
      ],
      createdAt: nowIso,
    }

    return [
      {
        detail: {
          conversationId: permConvId,
          owner,
          providerId: claude.id,
          billingSourceKind: 'xingmang-account',
          title: '等待权限确认的对话',
          projectLabel: 'workspace-demo',
          projectFolder: defaultFolderForLabel('workspace-demo'),
          runState: 'awaiting-answer',
          activeTurnId: permTurnId,
          modelId: claude.models[0]?.id ?? null,
          reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
          fastMode: false,
          contextUsage: {
            status: 'known',
            usedTokens: 18_400,
            windowTokens: 200_000,
            percentage: 9.2,
            estimated: false,
            critical: false,
            breakdown: [{ name: '对话正文', tokens: 18_400, percentage: 9.2 }],
          },
          hasPendingRequest: true,
          nativeAppAccess: claude.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: permissionReq,
          messages: [
            {
              messageId: `msg-perm-r${rev}-1`,
              turnId: permTurnId,
              role: 'user',
              content: '请帮我检查当前目录变更。',
              createdAt: nowIso,
              status: 'completed',
            },
          ],
        },
      },
      {
        detail: {
          conversationId: qConvId,
          owner,
          providerId: codex.id,
          billingSourceKind: 'xingmang-account',
          title: '等待用户选择的对话',
          projectLabel: null,
          projectFolder: DEFAULT_PROJECT_FOLDER,
          runState: 'awaiting-answer',
          activeTurnId: qTurnId,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: 'high',
          permissionMode: 'auto',
          interactionMode: 'plan',
          fastMode: false,
          contextUsage: { status: 'unknown', reason: 'before-first-reply' },
          hasPendingRequest: true,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: questionReq,
          messages: [
            {
              messageId: `msg-q-r${rev}-1`,
              turnId: qTurnId,
              role: 'user',
              content: '协助规划下一步实施顺序。',
              createdAt: nowIso,
              status: 'completed',
            },
          ],
        },
      },
    ]
  }

  if (scenario === 'failure') {
    const failedErr = {
      code: 'PROVIDER_RESPONSE_FAILED' as const,
      customerMessage: '模型服务响应中断，请稍后重试；如多次出现请联系客服。',
      retryable: true,
      actionHint: 'retry' as const,
    }
    const failTurnId = `turn-fail-r${rev}-1`
    return [
      {
        detail: {
          conversationId: scopedId('conv-failure-network', rev),
          owner,
          providerId: claude.id,
          billingSourceKind: 'xingmang-account',
          title: '最近一轮响应失败',
          projectLabel: 'workspace-demo',
          projectFolder: defaultFolderForLabel('workspace-demo'),
          runState: 'failed',
          activeTurnId: null,
          modelId: claude.models[0]?.id ?? null,
          reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
          fastMode: false,
          contextUsage: { status: 'unknown', reason: 'provider-unreported' },
          hasPendingRequest: false,
          nativeAppAccess: claude.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: null,
          messages: [
            {
              messageId: `msg-fail-r${rev}-1`,
              turnId: failTurnId,
              role: 'user',
              content: '总结最近一次分析结果。',
              createdAt: nowIso,
              status: 'completed',
            },
            {
              messageId: `msg-fail-r${rev}-2`,
              turnId: failTurnId,
              role: 'system',
              content: failedErr.customerMessage,
              createdAt: nowIso,
              status: 'failed',
              failure: failedErr,
            },
          ],
        },
      },
      {
        detail: {
          conversationId: scopedId('conv-failure-guard', rev),
          owner,
          providerId: codex.id,
          billingSourceKind: 'xingmang-account',
          title: '后台安全拦截示例对话',
          projectLabel: null,
          projectFolder: DEFAULT_PROJECT_FOLDER,
          runState: 'idle',
          activeTurnId: null,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
          fastMode: false,
          contextUsage: { status: 'unknown', reason: 'before-first-reply' },
          hasPendingRequest: false,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: nowIso,
          updatedAt: nowIso,
          pendingRequest: null,
          messages: [],
        },
      },
    ]
  }

  return [
    {
      detail: {
        conversationId: scopedId('conv-ready-claude', rev),
        owner,
        providerId: claude.id,
        billingSourceKind: 'xingmang-account',
        title: '首页示例：梳理本周发布清单',
        projectLabel: 'workspace-demo',
        projectFolder: defaultFolderForLabel('workspace-demo'),
        runState: 'idle',
        activeTurnId: null,
        modelId: claude.models[0]?.id ?? null,
        reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
        permissionMode: 'ask',
        interactionMode: 'default',
        fastMode: false,
        contextUsage: {
          status: 'known',
          usedTokens: 24_000,
          windowTokens: 200_000,
          percentage: 12,
          estimated: false,
          critical: false,
          breakdown: [
            { name: '系统指令', tokens: 6_000, percentage: 3 },
            { name: '对话历史', tokens: 18_000, percentage: 9 },
          ],
        },
        hasPendingRequest: false,
        nativeAppAccess: claude.nativeAppAccess,
        createdAt: nowIso,
        updatedAt: nowIso,
        pendingRequest: null,
        messages: [
          {
            messageId: `msg-ready-r${rev}-1`,
            turnId: `turn-ready-r${rev}-1`,
            role: 'user',
            content: '请帮我整理一份结构清晰的发布检查清单。',
            createdAt: nowIso,
            status: 'completed',
          },
          {
            messageId: `msg-ready-r${rev}-2`,
            turnId: `turn-ready-r${rev}-1`,
            role: 'assistant',
            content: '已为你整理好检查清单，包含版本核对、配置检查与回归测试三部分。',
            createdAt: nowIso,
            status: 'completed',
          },
        ],
      },
    },
    {
      detail: {
        conversationId: scopedId('conv-ready-codex', rev),
        owner,
        providerId: codex.id,
        billingSourceKind: 'xingmang-account',
        title: '代码分析：接口契约检查',
        projectLabel: 'workspace-demo',
        projectFolder: defaultFolderForLabel('workspace-demo'),
        runState: 'idle',
        activeTurnId: null,
        modelId: codex.models[0]?.id ?? null,
        reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
        permissionMode: 'ask',
        interactionMode: 'default',
        fastMode: false,
        contextUsage: {
          status: 'known',
          usedTokens: 32_000,
          windowTokens: 400_000,
          percentage: 8,
          estimated: false,
          critical: false,
          breakdown: [{ name: '对话正文', tokens: 32_000, percentage: 8 }],
        },
        hasPendingRequest: false,
        nativeAppAccess: codex.nativeAppAccess,
        createdAt: nowIso,
        updatedAt: nowIso,
        pendingRequest: null,
        messages: [],
      },
    },
  ]
}

function isPlainObjectMap(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isProjectIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,255}$/i.test(value) && !value.includes('..')
}

function validateQuestionAnswers(
  request: ChatQuestionPromptRequest,
  input: {
    readonly answers: Readonly<Record<string, readonly string[]>>
    readonly unanswered?: boolean
    readonly freeTextAnswers?: Readonly<Record<string, string>>
  },
): string | null {
  if (!isPlainObjectMap(input.answers)) {
    return '回答数据的格式有误。'
  }
  if (input.freeTextAnswers !== undefined && !isPlainObjectMap(input.freeTextAnswers)) {
    return '自由输入内容的格式有误。'
  }

  const questionIds = new Set(request.questions.map((question) => question.id))

  if (input.unanswered) {
    for (const value of Object.values(input.answers)) {
      if (!Array.isArray(value) || value.length > 0) {
        return '选择跳过时不能同时提交已选答案。'
      }
    }
    if (input.freeTextAnswers) {
      for (const text of Object.values(input.freeTextAnswers)) {
        if (typeof text !== 'string' || text.length > 0) {
          return '选择跳过时不能同时提交输入内容。'
        }
      }
    }
    if (request.questions.some((question) => question.required === true)) {
      return '请先回答必答题。'
    }
    return null
  }

  const answerMap = new Map<string, unknown>(Object.entries(input.answers))
  const freeTextMap = new Map<string, unknown>(
    input.freeTextAnswers ? Object.entries(input.freeTextAnswers) : [],
  )

  for (const questionId of answerMap.keys()) {
    if (!questionIds.has(questionId)) {
      return '回答中包含不存在的问题编号。'
    }
  }
  for (const [questionId, text] of freeTextMap.entries()) {
    if (!questionIds.has(questionId)) {
      return '输入内容中包含不存在的问题编号。'
    }
    if (typeof text !== 'string') {
      return '自由输入内容格式有误。'
    }
  }

  for (const question of request.questions) {
    const rawSelection = answerMap.get(question.id)
    if (rawSelection !== undefined && !Array.isArray(rawSelection)) {
      return `问题“${question.question}”的回答格式有误。`
    }
    const selection = rawSelection ?? []
    if (!question.multiSelect && selection.length > 1) {
      return `“${question.question}”仅支持单选，请只选择一项。`
    }
    const validLabels = new Set(question.options.map((option) => option.label))
    const seen = new Set<string>()
    for (const label of selection) {
      if (typeof label !== 'string' || !validLabels.has(label)) {
        return `“${question.question}”包含不在可选项中的答案，请重新选择。`
      }
      if (seen.has(label)) {
        return `“${question.question}”存在重复选项，请重新选择。`
      }
      seen.add(label)
    }

    const rawFreeText = freeTextMap.get(question.id)
    const freeText = typeof rawFreeText === 'string' ? rawFreeText : undefined
    if (freeText !== undefined && freeText.length > 0) {
      if (!question.allowFreeText) {
        return `“${question.question}”不支持自行输入，请从可选项中选择。`
      }
      if (freeText.length > CHAT_QUESTION_LIMITS.maxTextLength) {
        return `“${question.question}”输入内容超出长度上限，请精简后再试。`
      }
    }

    const hasFreeText = typeof freeText === 'string' && freeText.trim().length > 0
    if (!question.multiSelect && selection.length > 0 && hasFreeText) {
      return `“${question.question}”为单选题，不能同时选择选项并填写自定义内容。`
    }
    if (question.required && selection.length === 0 && !hasFreeText) {
      return '请先回答必答题。'
    }
  }
  return null
}

function buildModelSwitchedContextUsage(model: ChatModelOption | null): ChatContextUsage {
  const windowTokens = model?.contextWindowTokens
  if (typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0) {
    return { status: 'window-only', windowTokens, reason: 'usage-unreported' }
  }
  return { status: 'unknown', reason: 'provider-unreported' }
}

function buildPostReplyContextUsage(
  scenario: MockChatScenarioId,
  model: ChatModelOption | null,
  baseUsedTokens: number,
  breakdownLabel: string,
): ChatContextUsage {
  const windowTokens = model?.contextWindowTokens
  if (typeof windowTokens !== 'number' || !Number.isFinite(windowTokens) || windowTokens <= 0) {
    return { status: 'unknown', reason: 'provider-unreported' }
  }
  if (scenario === 'context-unknown') {
    return { status: 'window-only', windowTokens, reason: 'usage-unreported' }
  }
  const usedTokens = Math.min(baseUsedTokens, Math.floor(windowTokens * 0.5))
  const percentage = Math.round((usedTokens / windowTokens) * 1000) / 10
  return {
    status: 'known',
    usedTokens,
    windowTokens,
    percentage,
    estimated: false,
    critical: percentage >= 85,
    breakdown: [{ name: breakdownLabel, tokens: usedTokens, percentage }],
  }
}

export interface MockChatController {
  readonly service: ChatBridgeService
  getProvidersSnapshot(includeUnverified?: boolean): readonly ChatProviderOption[]
  resolveStagedAttachmentInputs(attachmentIds: readonly string[]): readonly ChatMessageAttachmentInput[]
  inspectStagedAttachmentsStrict(attachmentIds: readonly string[]): UiResult<readonly ChatMessageAttachmentInput[], ChatErrorCode>
  hasStagedFolder(folderId: string): boolean
  simulateProjectFolderRemoval(folderId: string): void
  hasValidProjectFolder(folderId: string): UiResult<true, ChatErrorCode>
  getEffectiveOptionsSnapshot(providerId: string): {
    readonly modelId: string | null
    readonly reasoningEffort: string | null
    readonly permissionMode: ChatPermissionMode | null
    readonly interactionMode: ChatInteractionMode | null
    readonly fastMode: boolean | null
  } | null
  syncDefaultProviderFromFirstRun(providerId: string): void
  discardEmptyConversation(conversationId: string): void
  resetStateForStateChange(): void
  broadcastProvidersChanged(lease: UiAccountLease | null, targetRevision: number): void
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  resetForStateChange(): void
  refreshCatalog(): void
  refreshCatalogWithDefault(): void
  emitAccountReset(lease: UiAccountLease | null): void
  setVoiceInputState(
    state: ChatVoiceInputState,
    options?: {
      readonly downloadProgressPercent?: number
      readonly partialTranscript?: string
      readonly modelSizeBytes?: number
      readonly modelSizeLabel?: string
    },
  ): void
  setVoiceSimulatedTranscript(text: string): void
  setAsyncGate(hook: ChatMockAsyncGateHook | null): void
  setNextFailure(operation: string, error: UiDomainError<ChatErrorCode> | null): void
  setNextTurnFailure(error: UiDomainError<ChatErrorCode> | null): void
  injectPendingRequest(conversationId: string, request: ChatInteractiveRequest): void
  seedMessagesAndFileChanges(
    conversationId: string,
    messages: readonly ChatMessageRecord[],
    fileDiffs?: Readonly<Record<string, { readonly item: ChatFileChangeItem; readonly diffText: string }>>,
  ): void
  setTurnFileChanges(conversationId: string, fileChanges: ChatTurnFileChanges | null): void
  simulateTurnInterruption(
    conversationId: string,
    reason: ChatTurnStopReason,
    error?: UiDomainError<ChatErrorCode>,
    options?: { readonly hasProgress?: boolean; readonly fileChanges?: ChatTurnFileChanges },
  ): void
  flushTurns(): Promise<void>
}

/** 同一个编号下，正文、技能、附件、选项有一样不同就算另一条。 */
function buildSendFingerprint(input: ChatSendMessageInput): string {
  return JSON.stringify([
    input.text,
    input.skillIds ?? [],
    (Array.isArray(input.attachments) ? input.attachments : []).map((item) => item?.attachmentId ?? null),
    input.modelId ?? null,
    input.reasoningEffort ?? null,
    input.permissionMode ?? null,
    input.interactionMode ?? null,
    input.fastMode ?? null,
  ])
}

interface AcceptedSend {
  readonly fingerprint: string
  readonly result: Extract<ChatSendMessageResult, { readonly accepted: true }>
}

export function createMockChatService(reader: MockChatStateReader): MockChatController {
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  let sequence = 10
  let forkSequence = 0
  let conversations = new Map<string, MutableConversationState>()
  let savedDefaults = new Map<string, StoredProviderDefaults>()
  let savedDefaultProvider = new Map<string, StoredDefaultProvider>()
  const seededStaleDefaultSlots = new Set<string>()
  const stagedAttachments = new Map<string, StagedAttachmentState>()
  const consumedAttachments = new Map<string, number>()
  const retiredAttachments = new Map<string, number>()
  /** 每个对话已经收下的发送编号。没通过检查的不记，同一个编号还能再发。 */
  const acceptedSends = new WeakMap<MutableConversationState, Map<string, AcceptedSend>>()
  const removedAttachments = new Set<string>()
  const stagedFolders = new Map<string, StagedProjectFolderState>()
  const projectSettings = new Map<string, Record<string, ChatProjectPreference>>()
  const columnSettings = new Map<string, ChatToolColumnPreferences>()
  const drafts = new Map<string, Map<string | null, ChatDraft>>()
  const retiredFolders = new Map<string, number>()
  const activeTurns = new Map<string, ActiveTurnHandle>()
  const retiredConversations = new Map<string, number>()
  const retiredRequests = new Map<string, number>()
  let seededFileDiffs = new Map<string, Map<string, SeededFileDiffEntry>>()
  let seededTurnFileChanges = new Map<string, ChatTurnFileChanges>()
  const nextFailures = new Map<string, UiDomainError<ChatErrorCode>>()
  let nextTurnFailure: UiDomainError<ChatErrorCode> | null = null
  let asyncGate: ChatMockAsyncGateHook | null = null
  let voiceState: ChatVoiceInputState = 'not-downloaded'
  let voiceModelSizeBytes = DEFAULT_VOICE_MODEL_SIZE_BYTES
  let voiceModelSizeLabel = DEFAULT_VOICE_MODEL_SIZE_LABEL
  let voiceDownloadPercent: number | undefined
  let voicePartialTranscript = ''
  let voiceSimulatedTranscript = '帮我检查今天的发布清单并生成摘要。'
  let voiceListeningRevision: number | null = null

  function voiceCustomerMessageFor(state: ChatVoiceInputState): string {
    switch (state) {
      case 'not-downloaded':
        return '本地离线语音模型尚未下载，下载完成后即可语音输入。'
      case 'downloading':
        return '正在下载本地离线语音模型，请稍候...'
      case 'no-microphone-permission':
        return '未获得麦克风访问权限，请在系统设置中开启后重试。'
      case 'ready':
        return '语音输入已就绪，点击麦克风即可开始说话。'
      case 'listening':
        return '正在聆听语音输入...'
    }
  }

  function buildVoiceSnapshot(): ChatVoiceInputSnapshot {
    return {
      state: voiceState,
      modelSizeBytes: voiceModelSizeBytes,
      modelSizeLabel: voiceModelSizeLabel,
      ...(voiceState === 'downloading' && voiceDownloadPercent !== undefined
        ? { downloadProgressPercent: voiceDownloadPercent }
        : {}),
      ...(voiceState === 'listening' && voicePartialTranscript
        ? { partialTranscript: voicePartialTranscript }
        : {}),
      customerMessage: voiceCustomerMessageFor(voiceState),
    }
  }

  function currentPermissionSupportOverrides(): Readonly<Record<string, ChatPermissionSupport>> {
    return reader.getPermissionSupportOverrides ? reader.getPermissionSupportOverrides() : {}
  }

  function takeNextFailure(operation: string): UiResult<never, ChatErrorCode> | null {
    const err = nextFailures.get(operation)
    if (!err) return null
    nextFailures.delete(operation)
    return { ok: false, error: err }
  }

  async function passAsyncGate(
    operation: string,
    expectedRevision: number,
    expectedUserId: number,
  ): Promise<UiResult<never, ChatErrorCode> | null> {
    if (!asyncGate) return null
    await asyncGate(operation)
    const activeLease = requireAuthenticated()
    if (currentRevision() !== expectedRevision || !activeLease || activeLease.userId !== expectedUserId) {
      return uiErr('ACCOUNT_SWITCHED', '操作过程中当前账号状态已变更，请确认当前账号后重试。', {
        actionHint: 'none',
      })
    }
    return null
  }

  function nowDate(): Date {
    return reader.now ? reader.now() : new Date()
  }

  function nowIso(): string {
    return nowDate().toISOString()
  }

  function currentRevision(): number {
    return reader.getSessionRevision()
  }

  function currentRemovedProviders(): readonly string[] {
    return reader.getRemovedProviders ? reader.getRemovedProviders() : []
  }

  function currentUnsupportedSkillProviders(): readonly string[] {
    return reader.getUnsupportedSkillProviders ? reader.getUnsupportedSkillProviders() : []
  }

  function currentOwnDeepSeekConfigured(lease: UiAccountLease | null = reader.getLease()): boolean {
    return reader.isOwnDeepSeekCredentialConfigured ? reader.isOwnDeepSeekCredentialConfigured(lease) : false
  }

  function currentSiteDeepSeekAvailable(): boolean {
    return reader.isSiteDeepSeekAvailable ? reader.isSiteDeepSeekAvailable() : reader.getScenario() !== 'no-deepseek'
  }

  interface QueuedChatEvent {
    readonly event: ChatDomainEvent
    readonly stillValid?: () => boolean
  }

  let activeDispatchRevision: number | null = null
  let sameRevisionQueue: QueuedChatEvent[] = []

  function dispatchSingleEvent(item: QueuedChatEvent): void {
    const { event, stillValid } = item
    if (event.sessionRevision !== currentRevision()) {
      return
    }
    if (stillValid && !stillValid()) {
      return
    }
    const snapshotListeners = [...listeners]
    for (const listener of snapshotListeners) {
      if (event.sessionRevision !== currentRevision()) {
        break
      }
      if (!listeners.has(listener)) {
        continue
      }
      listener(event)
    }
  }

  function emitSequence(sessionRevision: number, items: readonly QueuedChatEvent[]): void {
    if (items.length === 0 || sessionRevision !== currentRevision()) {
      return
    }
    const matching = items.filter((item) => item.event.sessionRevision === sessionRevision)
    if (matching.length === 0) {
      return
    }
    if (activeDispatchRevision !== null && sessionRevision === activeDispatchRevision) {
      sameRevisionQueue.push(...matching)
      return
    }
    const prevDispatchRevision = activeDispatchRevision
    const prevQueue = sameRevisionQueue
    activeDispatchRevision = sessionRevision
    sameRevisionQueue = [...matching]
    try {
      while (sameRevisionQueue.length > 0) {
        if (currentRevision() !== activeDispatchRevision) {
          sameRevisionQueue = []
          break
        }
        const queued = sameRevisionQueue.shift()!
        dispatchSingleEvent(queued)
      }
    } finally {
      activeDispatchRevision = prevDispatchRevision
      sameRevisionQueue = prevDispatchRevision === currentRevision() ? prevQueue : []
    }
  }

  function emit(event: ChatDomainEvent, stillValid?: () => boolean): void {
    emitSequence(event.sessionRevision, [{ event, stillValid }])
  }

  function accountSlot(lease: UiAccountLease): string {
    return `${lease.siteId}:${lease.userId}`
  }

  function defaultsSlot(lease: UiAccountLease, providerId: string): string {
    return `${lease.siteId}:${lease.userId}:${providerId}`
  }

  function cancelAllActiveTurns(): void {
    for (const handle of activeTurns.values()) {
      handle.cancelled = true
      for (const timer of handle.timers) {
        clearTimeout(timer)
      }
    }
    activeTurns.clear()
  }

  function retireExistingScope(previousRevision: number): void {
    for (const [convId, state] of conversations) {
      if (!retiredConversations.has(convId)) {
        retiredConversations.set(convId, previousRevision)
      }
      if (state.detail.pendingRequest && !retiredRequests.has(state.detail.pendingRequest.requestId)) {
        retiredRequests.set(state.detail.pendingRequest.requestId, state.detail.pendingRequest.sessionRevision)
      }
    }
    for (const [attId, attState] of stagedAttachments) {
      if (!retiredAttachments.has(attId)) {
        retiredAttachments.set(attId, attState.sessionRevision)
      }
    }
    stagedAttachments.clear()
    for (const [attId, attRev] of consumedAttachments) {
      if (!retiredAttachments.has(attId)) {
        retiredAttachments.set(attId, attRev)
      }
    }
    consumedAttachments.clear()
    for (const [folderId, folderState] of stagedFolders) {
      if (!retiredFolders.has(folderId)) {
        retiredFolders.set(folderId, folderState.sessionRevision)
      }
    }
    stagedFolders.clear()
  }

  function seedScenarioRecords(clearStoredUserOverrides: boolean, previousRevision: number): void {
    cancelAllActiveTurns()
    retireExistingScope(previousRevision)

    const scenario = reader.getScenario()
    const lease = reader.getLease()
    const providers = buildProviderCatalog(
      scenario,
      reader.getPlatform(),
      currentRemovedProviders(),
      currentOwnDeepSeekConfigured(lease),
      currentSiteDeepSeekAvailable(),
      currentUnsupportedSkillProviders(),
      currentPermissionSupportOverrides(),
    )
    conversations = new Map()
    seededFileDiffs = new Map()
    seededTurnFileChanges = new Map()

    if (clearStoredUserOverrides) {
      savedDefaults = new Map()
      savedDefaultProvider = new Map()
      seededStaleDefaultSlots.clear()
    }

    if (scenario !== 'unauthenticated' && lease) {
      for (const item of buildSeedConversations(scenario, lease, providers, nowIso())) {
        indexSeedMessages(item)
        conversations.set(item.detail.conversationId, item)
      }
      if (scenario === 'stale-defaults') {
        const slot = accountSlot(lease)
        if (!seededStaleDefaultSlots.has(slot)) {
          seededStaleDefaultSlots.add(slot)
          const defaultTime = new Date(nowDate().getTime() - 86_400_000).toISOString()
          if (!savedDefaultProvider.has(slot)) {
            savedDefaultProvider.set(slot, {
              providerId: 'legacy-provider',
              updatedAt: defaultTime,
            })
          }
          const claudeSlot = defaultsSlot(lease, 'claude')
          if (!savedDefaults.has(claudeSlot)) {
            savedDefaults.set(claudeSlot, {
              modelId: 'claude-retired-legacy',
              reasoningEffort: 'retired-max',
              permissionMode: 'retired-bypass',
              interactionMode: 'retired-mode',
              fastMode: null,
              updatedAt: defaultTime,
            })
          }
        }
      }
    }
  }

  seedScenarioRecords(true, currentRevision())

  function requireAuthenticated(): UiAccountLease | null {
    const scenario = reader.getScenario()
    const lease = reader.getLease()
    if (scenario === 'unauthenticated' || !lease) return null
    return lease
  }

  function unauthenticatedErr(): UiResult<never, ChatErrorCode> {
    return uiErr('UNAUTHENTICATED', '请先登录当前账号后再使用对话功能。', { actionHint: 'sign-in' })
  }

  function currentCatalog(includeUnverified = true): readonly ChatProviderOption[] {
    const lease = reader.getLease()
    const all = buildProviderCatalog(
      reader.getScenario(),
      reader.getPlatform(),
      currentRemovedProviders(),
      currentOwnDeepSeekConfigured(lease),
      currentSiteDeepSeekAvailable(),
      currentUnsupportedSkillProviders(),
      currentPermissionSupportOverrides(),
    )
    return includeUnverified ? all : all.filter((p) => p.homepageFeatured)
  }

  function findProvider(providerId: string): ChatProviderOption | undefined {
    return currentCatalog(true).find((p) => p.id === providerId)
  }

  function resolveDefaultProviderState(
    lease: UiAccountLease,
    allProviders: readonly ChatProviderOption[],
    visibleProviders: readonly ChatProviderOption[],
  ): ChatDefaultProviderSnapshot {
    const stored = savedDefaultProvider.get(accountSlot(lease))
    const visibleFallback =
      visibleProviders.find((p) => p.id === CHAT_BUILTIN_DEFAULT_PROVIDER_ID && p.availability === 'ready') ??
      visibleProviders.find((p) => p.availability === 'ready') ??
      null
    if (stored) {
      const matched = allProviders.find((p) => p.id === stored.providerId)
      if (matched && matched.availability !== 'unavailable' && matched.availability !== 'unsupported-on-platform') {
        return {
          defaultProviderId: matched.id,
          missingNotice: null,
          updatedAt: stored.updatedAt,
        }
      }
      return {
        defaultProviderId: visibleFallback?.id ?? null,
        missingNotice: {
          field: 'provider',
          previousValue: stored.providerId,
          fallbackValue: visibleFallback?.id ?? null,
          customerMessage: visibleFallback
            ? '原默认对话工具在本次更新后已不可用，已自动回落到当前默认工具。'
            : '原默认对话工具在本次更新后已不可用，且当前暂无可用的默认工具。',
        },
        updatedAt: stored.updatedAt,
      }
    }

    const builtinInView = visibleProviders.find((p) => p.id === CHAT_BUILTIN_DEFAULT_PROVIDER_ID) ?? null
    if (builtinInView) {
      if (builtinInView.availability === 'ready' || builtinInView.availability === 'not-installed') {
        return {
          defaultProviderId: builtinInView.id,
          missingNotice: null,
          updatedAt: nowIso(),
        }
      }
      if (builtinInView.availability === 'not-configured') {
        const firstUsable = visibleProviders.find((p) => p.id !== builtinInView.id && p.availability === 'ready') ?? null
        return {
          defaultProviderId: firstUsable?.id ?? null,
          missingNotice: {
            field: 'provider',
            previousValue: CHAT_BUILTIN_DEFAULT_PROVIDER_ID,
            fallbackValue: firstUsable?.id ?? null,
            customerMessage: firstUsable
              ? '当前账号服务暂未提供 DeepSeek 型号，且未填写自有 DeepSeek 凭据，已自动改用第一家可用工具；你仍可在列表中为 DeepSeek 填写自有凭据。'
              : '当前账号服务暂未提供 DeepSeek 型号，且未填写自有 DeepSeek 凭据，当前视图暂无其他可用工具。',
          },
          updatedAt: nowIso(),
        }
      }
    }

    return {
      defaultProviderId: visibleFallback?.id ?? null,
      missingNotice: null,
      updatedAt: nowIso(),
    }
  }

  function buildCatalogSnapshot(lease: UiAccountLease | null, includeUnverified: boolean): ChatProviderCatalogSnapshot {
    const all = currentCatalog(true)
    const providers = includeUnverified ? all : all.filter((p) => p.homepageFeatured)
    let defaultProviderId: string | null = null
    let missingDefaultProviderNotice: ChatMissingDefaultNotice | null = null
    if (lease) {
      const defaultState = resolveDefaultProviderState(lease, all, providers)
      defaultProviderId = defaultState.defaultProviderId
      missingDefaultProviderNotice = defaultState.missingNotice
    } else {
      const builtin = providers.find((p) => p.id === CHAT_BUILTIN_DEFAULT_PROVIDER_ID) ?? null
      if (builtin && (builtin.availability === 'ready' || builtin.availability === 'not-installed')) {
        defaultProviderId = builtin.id
      } else if (builtin && builtin.availability === 'not-configured') {
        defaultProviderId = providers.find((p) => p.id !== builtin.id && p.availability === 'ready')?.id ?? null
      } else {
        defaultProviderId = providers.find((p) => p.availability === 'ready')?.id ?? null
      }
    }
    return {
      lease,
      providers,
      defaultProviderId,
      missingDefaultProviderNotice,
      attachmentLimits: DEFAULT_ATTACHMENT_LIMITS,
      defaultProjectFolder: DEFAULT_PROJECT_FOLDER,
      refreshedAt: nowIso(),
    }
  }

  function inspectStagedAttachments(
    lease: UiAccountLease,
    conversationId: string | null,
    pendingAttachmentIds: readonly string[] | undefined,
  ):
    | { readonly ok: true; readonly items: readonly ChatMessageAttachmentInput[] }
    | { readonly ok: false; readonly error: UiResult<never, ChatErrorCode> } {
    const slot = accountSlot(lease)
    const collected = new Map<string, ChatMessageAttachmentInput>()
    if (conversationId) {
      for (const [attId, attState] of stagedAttachments) {
        if (attState.ownerSlot === slot && attState.conversationId === conversationId) {
          collected.set(attId, attState.ref)
        }
      }
    }
    if (pendingAttachmentIds !== undefined) {
      if (!Array.isArray(pendingAttachmentIds)) {
        return { ok: false, error: uiErr('INVALID_INPUT', '待发送附件标识列表格式有误。') }
      }
      for (const rawId of pendingAttachmentIds) {
        const id = typeof rawId === 'string' ? rawId.trim() : ''
        if (!id) {
          return { ok: false, error: uiErr('INVALID_INPUT', '附件标识不能为空。') }
        }
        if (retiredAttachments.has(id)) {
          return { ok: false, error: uiErr('ACCOUNT_SWITCHED', '当前账号会话状态已变更，原暂存附件已失效。', { actionHint: 'none' }) }
        }
        if (removedAttachments.has(id)) {
          return { ok: false, error: uiErr('ATTACHMENT_NOT_FOUND', '指定的附件已移除或不存在，请重新选择附件。') }
        }
        const staged = stagedAttachments.get(id)
        if (!staged) {
          return { ok: false, error: uiErr('ATTACHMENT_NOT_FOUND', '未找到对应的暂存附件，请重新添加。') }
        }
        if (staged.ownerSlot !== slot) {
          return { ok: false, error: uiErr('ACCOUNT_SWITCHED', '该附件属于其他账号会话，当前账号无权引用。', { actionHint: 'none' }) }
        }
        if (conversationId !== null && staged.conversationId !== null && staged.conversationId !== conversationId) {
          return { ok: false, error: uiErr('ATTACHMENT_NOT_FOUND', '指定的暂存附件不属于当前对话，请重新选择。') }
        }
        collected.set(id, toSafeAttachmentRef(staged.ref))
      }
    }
    return { ok: true, items: [...collected.values()] }
  }

  function buildAttachmentWarnings(
    model: ChatModelOption | null,
    items: readonly ChatMessageAttachmentInput[],
  ): readonly ChatAttachmentCompatibilityWarning[] {
    if (!model || model.supportsImages) {
      return []
    }
    const imageItems = items.filter((item) => isImageAttachment(item))
    if (imageItems.length === 0) {
      return []
    }
    return [
      {
        code: 'IMAGES_UNSUPPORTED_BY_MODEL',
        modelId: model.id,
        incompatibleAttachmentIds: imageItems.map((item) => item.attachmentId),
        customerMessage: `当前所选模型（${model.displayName}）不支持接收图片，已保留你添加的 ${imageItems.length} 张图片；请手动移除图片或切换回支持图片的模型后再发送。`,
      },
    ]
  }

  function validateModelAndEffort(
    provider: ChatProviderOption,
    modelId: string | undefined,
    reasoningEffort: string | null | undefined,
    fallbackModelId: string | null,
    fallbackEffort: string | null,
  ):
    | { ok: true; modelId: string; reasoningEffort: string | null }
    | { ok: false; error: UiResult<never, ChatErrorCode> } {
    const chosenId = modelId ?? fallbackModelId ?? provider.models.find((m) => m.isDefault)?.id ?? provider.models[0]?.id
    const model = provider.models.find((m) => m.id === chosenId)
    if (!model) {
      return {
        ok: false,
        error: uiErr('MODEL_UNAVAILABLE', '当前工具不支持所选模型，请重新选择模型。'),
      }
    }
    if (!model.supportsReasoningEffort) {
      if (reasoningEffort !== undefined && reasoningEffort !== null) {
        return {
          ok: false,
          error: uiErr('EFFORT_UNSUPPORTED', '所选模型不提供思考强度设置。'),
        }
      }
      return { ok: true, modelId: model.id, reasoningEffort: null }
    }
    const targetEffort =
      reasoningEffort !== undefined && reasoningEffort !== null
        ? reasoningEffort
        : reasoningEffort === null
          ? resolveDefaultEffort(model)
          : modelId && modelId !== fallbackModelId
            ? resolveDefaultEffort(model)
            : (fallbackEffort ?? resolveDefaultEffort(model))
    const validEfforts = model.reasoningEfforts ?? []
    if (!targetEffort || !validEfforts.some((e) => e.id === targetEffort)) {
      return {
        ok: false,
        error: uiErr('EFFORT_UNSUPPORTED', '所选思考强度超出当前模型支持范围。'),
      }
    }
    return { ok: true, modelId: model.id, reasoningEffort: targetEffort }
  }

  function validatePermissionMode(
    provider: ChatProviderOption,
    mode: ChatPermissionMode | undefined,
    fallback: ChatPermissionMode | null,
  ): { ok: true; mode: ChatPermissionMode | null } | { ok: false; error: UiResult<never, ChatErrorCode> } {
    if (!provider.permissionSupport.supported) {
      if (mode !== undefined) {
        return { ok: false, error: uiErr('PERMISSION_MODE_UNSUPPORTED', '当前工具暂不支持调整权限档位。') }
      }
      return { ok: true, mode: null }
    }
    const nextMode = mode ?? fallback ?? provider.permissionSupport.defaultMode
    if (!provider.permissionSupport.modes.includes(nextMode)) {
      return { ok: false, error: uiErr('PERMISSION_MODE_UNSUPPORTED', '当前工具不支持该权限档位，请换选其他档位。') }
    }
    return { ok: true, mode: nextMode }
  }

  function validateInteractionMode(
    provider: ChatProviderOption,
    mode: ChatInteractionMode | undefined,
    fallback: ChatInteractionMode | null,
  ): { ok: true; mode: ChatInteractionMode | null } | { ok: false; error: UiResult<never, ChatErrorCode> } {
    if (!provider.interactionModeSupport.supported) {
      if (mode !== undefined) {
        return { ok: false, error: uiErr('INTERACTION_MODE_UNSUPPORTED', '当前工具暂不支持切换交互方式。') }
      }
      return { ok: true, mode: null }
    }
    const nextMode = mode ?? fallback ?? provider.interactionModeSupport.defaultMode
    if (!provider.interactionModeSupport.modes.includes(nextMode)) {
      return { ok: false, error: uiErr('INTERACTION_MODE_UNSUPPORTED', '当前工具不支持所选交互方式。') }
    }
    return { ok: true, mode: nextMode }
  }

  function validateFastMode(
    provider: ChatProviderOption,
    model: ChatModelOption | null,
    requested: boolean | undefined,
    fallback: boolean | null,
  ): { ok: true; fastMode: boolean | null } | { ok: false; error: UiResult<never, ChatErrorCode> } {
    if (!provider.fastModeSupport.supported) {
      if (requested !== undefined) {
        return { ok: false, error: uiErr('FAST_MODE_UNSUPPORTED', `${provider.displayName} 当前不支持快速档。`) }
      }
      return { ok: true, fastMode: null }
    }
    if (requested !== undefined && typeof requested !== 'boolean') {
      return { ok: false, error: uiErr('INVALID_INPUT', '快速档开关参数格式有误。') }
    }
    if (requested === true && !model?.supportsFastMode) {
      return {
        ok: false,
        error: uiErr(
          'FAST_MODE_UNSUPPORTED',
          `当前所选模型（${model?.displayName ?? '未选模型'}）不支持快速档，请切换到支持快速档的模型。`,
        ),
      }
    }
    if (requested !== undefined) {
      return { ok: true, fastMode: requested }
    }
    if (!model?.supportsFastMode) {
      return { ok: true, fastMode: false }
    }
    return { ok: true, fastMode: fallback ?? provider.fastModeSupport.defaultEnabled }
  }

  function resolveProviderDefaults(lease: UiAccountLease, provider: ChatProviderOption): ChatConversationDefaultsSnapshot {
    const stored = savedDefaults.get(defaultsSlot(lease, provider.id))
    const defaultModel = provider.models.find((m) => m.isDefault) ?? provider.models[0] ?? null
    const notices: ChatMissingDefaultNotice[] = []

    let resolvedModel = defaultModel
    if (stored?.modelId !== null && stored?.modelId !== undefined) {
      const matchedModel = provider.models.find((m) => m.id === stored.modelId)
      if (matchedModel) {
        resolvedModel = matchedModel
      } else {
        notices.push({
          field: 'model',
          previousValue: stored.modelId,
          fallbackValue: defaultModel?.id ?? null,
          customerMessage: '原默认模型在本次工具更新后已下线，已自动回落到当前默认模型。',
        })
      }
    }

    let resolvedEffort: string | null = resolvedModel ? resolveDefaultEffort(resolvedModel) : null
    if (stored?.reasoningEffort !== null && stored?.reasoningEffort !== undefined) {
      if (resolvedModel?.supportsReasoningEffort && resolvedModel.reasoningEfforts?.some((e) => e.id === stored.reasoningEffort)) {
        resolvedEffort = stored.reasoningEffort
      } else {
        notices.push({
          field: 'reasoningEffort',
          previousValue: stored.reasoningEffort,
          fallbackValue: resolvedEffort,
          customerMessage: '原默认思考强度已不再适用，已调整为当前模型默认思考强度。',
        })
      }
    }

    let resolvedPermission: ChatPermissionMode | null = provider.permissionSupport.supported
      ? provider.permissionSupport.defaultMode
      : null
    if (stored?.permissionMode !== null && stored?.permissionMode !== undefined) {
      if (
        provider.permissionSupport.supported &&
        provider.permissionSupport.modes.includes(stored.permissionMode as ChatPermissionMode)
      ) {
        resolvedPermission = stored.permissionMode as ChatPermissionMode
      } else if (provider.permissionSupport.supported) {
        const hasAsk = provider.permissionSupport.modes.includes(CONSERVATIVE_MAX_PERMISSION)
        const conservative: ChatPermissionMode | null = hasAsk ? CONSERVATIVE_MAX_PERMISSION : null
        resolvedPermission = conservative
        notices.push({
          field: 'permissionMode',
          previousValue: stored.permissionMode,
          fallbackValue: conservative,
          customerMessage: hasAsk
            ? '原默认权限档位在工具更新后不可用，为保障安全已自动回落至“每次询问”。'
            : '原默认权限档位在工具更新后不可用，且当前工具未提供“每次询问”档位，已留空请重新选择权限档位。',
        })
      } else {
        resolvedPermission = null
        notices.push({
          field: 'permissionMode',
          previousValue: stored.permissionMode,
          fallbackValue: null,
          customerMessage: '原默认权限档位在工具更新后不可用，当前工具不支持设置权限档位。',
        })
      }
    }

    let resolvedInteraction: ChatInteractionMode | null = provider.interactionModeSupport.supported
      ? provider.interactionModeSupport.defaultMode
      : null
    if (stored?.interactionMode !== null && stored?.interactionMode !== undefined) {
      if (
        provider.interactionModeSupport.supported &&
        provider.interactionModeSupport.modes.includes(stored.interactionMode as ChatInteractionMode)
      ) {
        resolvedInteraction = stored.interactionMode as ChatInteractionMode
      } else {
        notices.push({
          field: 'interactionMode',
          previousValue: stored.interactionMode,
          fallbackValue: resolvedInteraction,
          customerMessage: '原默认交互方式在工具更新后已变更，已回落至默认交互方式。',
        })
      }
    }

    let resolvedFastMode: boolean | null = provider.fastModeSupport.supported
      ? resolvedModel?.supportsFastMode
        ? provider.fastModeSupport.defaultEnabled
        : false
      : null
    if (stored?.fastMode !== null && stored?.fastMode !== undefined) {
      if (!provider.fastModeSupport.supported) {
        resolvedFastMode = null
        notices.push({
          field: 'fastMode',
          previousValue: String(stored.fastMode),
          fallbackValue: null,
          customerMessage: '当前工具已不再支持快速档设置，已清除原默认快速档。',
        })
      } else if (stored.fastMode === true && !resolvedModel?.supportsFastMode) {
        resolvedFastMode = false
        notices.push({
          field: 'fastMode',
          previousValue: 'true',
          fallbackValue: 'false',
          customerMessage: '当前默认模型不支持快速档，已自动关闭默认快速档。',
        })
      } else {
        resolvedFastMode = stored.fastMode
      }
    }

    return {
      providerId: provider.id,
      modelId: resolvedModel?.id ?? null,
      reasoningEffort: resolvedEffort,
      permissionMode: resolvedPermission,
      interactionMode: resolvedInteraction,
      fastMode: resolvedFastMode,
      missingNotices: notices,
      attachmentWarnings: [],
      updatedAt: stored?.updatedAt ?? nowIso(),
    }
  }

  function resolveOwnedConversation(
    conversationId: string,
    lease: UiAccountLease,
  ):
    | { ok: true; entry: MutableConversationState }
    | { ok: false; error: UiResult<never, ChatErrorCode> } {
    const entry = conversations.get(conversationId)
    if (entry) {
      if (entry.detail.owner.siteId === lease.siteId && entry.detail.owner.userId === lease.userId) {
        return { ok: true, entry }
      }
      return { ok: false, error: uiErr('ACCOUNT_SWITCHED', '当前账号已切换，原对话已不可继续操作。', { actionHint: 'none' }) }
    }
    if (retiredConversations.has(conversationId)) {
      return { ok: false, error: uiErr('ACCOUNT_SWITCHED', '当前账号会话状态已变更，原对话已失效。', { actionHint: 'none' }) }
    }
    return { ok: false, error: uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。') }
  }

  function clearHandle(handle: ActiveTurnHandle): void {
    handle.cancelled = true
    for (const timer of handle.timers) {
      clearTimeout(timer)
    }
    if (activeTurns.get(handle.conversationId) === handle) {
      activeTurns.delete(handle.conversationId)
    }
  }

  function resolveOwnedFileChange(
    input: unknown,
    lease: UiAccountLease,
  ):
    | { readonly ok: true; readonly entry: MutableConversationState; readonly change: SeededFileDiffEntry }
    | { readonly ok: false; readonly error: UiResult<never, ChatErrorCode> } {
    if (!input || typeof input !== 'object') {
      return { ok: false, error: uiErr('INVALID_INPUT', '文件改动查询参数格式有误。') }
    }
    const rec = input as { readonly conversationId?: unknown; readonly changeId?: unknown }
    if (typeof rec.conversationId !== 'string' || !rec.conversationId.trim()) {
      return { ok: false, error: uiErr('INVALID_INPUT', '请指定有效的对话标识。') }
    }
    const cleanChangeId = parseOpaqueChangeId(rec.changeId)
    if (!cleanChangeId) {
      return {
        ok: false,
        error: uiErr('INVALID_INPUT', '文件改动编号无效，不允许包含目录层级或本地位置字符串。'),
      }
    }
    const lookup = resolveOwnedConversation(rec.conversationId.trim(), lease)
    if (!lookup.ok) {
      return { ok: false, error: lookup.error }
    }
    const convDiffs = seededFileDiffs.get(lookup.entry.detail.conversationId)
    const seeded = convDiffs?.get(cleanChangeId)
    if (seeded) {
      return { ok: true, entry: lookup.entry, change: seeded }
    }
    for (const msg of lookup.entry.detail.messages) {
      const matched = msg.fileChanges?.items.find((item) => item.changeId === cleanChangeId)
      if (matched) {
        return {
          ok: true,
          entry: lookup.entry,
          change: {
            item: matched,
            diffText: matched.isText ? `--- ${matched.relativePath}\n+++ ${matched.relativePath}\n@@ -1 +1 @@\n+// 模拟改动预览\n` : '',
          },
        }
      }
    }
    return { ok: false, error: uiErr('FILE_CHANGE_NOT_FOUND', '未找到对应的文件改动记录。') }
  }

  function selectedFolder(lease: UiAccountLease, folderId: string) {
    const staged = stagedFolders.get(folderId)
    return staged?.ownerSlot === accountSlot(lease) && staged.sessionRevision === lease.sessionRevision ? staged : undefined
  }

  function projectView(lease: UiAccountLease) {
    const slot = accountSlot(lease)
    const preferences = projectSettings.get(slot) ?? {}
    projectSettings.set(slot, preferences)
    const records = [...conversations.values()].map(entry => entry.detail)
      .filter(item => item.owner.siteId === lease.siteId && item.owner.userId === lease.userId)
    const prefix = `mock-${lease.siteId}-${lease.userId}-`
    const identify = ({ projectFolder }: { projectFolder: ChatProjectFolderRef }) =>
      prefix + (projectFolder.isDefaultWorkspace ? 'default' : projectFolder.folderId)
    // 重选后即使还没有在新目录开过对话，也只用最后选中的目录。旧对话保留原目录。
    const folderFor = (projectId: string, record: { projectFolder: ChatProjectFolderRef }) => {
      const linked = preferences[projectId]?.linked?.ids.at(-1)
      return selectedFolder(lease, linked ? linked.slice(prefix.length) : record.projectFolder.folderId)
    }
    return { records, identify, preferences, folderFor }
  }

  function resolveProjectFolder(lease: UiAccountLease, projectId: unknown): UiResult<ChatProjectFolderRef | null, ChatErrorCode> {
    if (!isProjectIdentifier(projectId)) return uiErr('INVALID_INPUT', '请选择有效的项目。')
    const { records, identify, preferences, folderFor } = projectView(lease)
    const record = groupChatProjects(records, identify, preferences).get(projectId)?.[0]
    if (!record || record.projectFolder.isDefaultWorkspace) return uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到这个项目的文件夹。')
    return uiOk(folderFor(projectId, record)?.ref ?? null)
  }

  function toolColumnPreferences(input: ChatUpdateToolColumnPreferencesInput, update: boolean): UiResult<ChatToolColumnPreferences, ChatErrorCode> {
    const lease = requireAuthenticated()
    if (!lease) return unauthenticatedErr()
    const fields = update ? ['providerId', 'collapsed', 'order'] : ['providerId']
    if (!isPlainObjectMap(input) || Object.keys(input).some(field => !fields.includes(field))
      || !isProjectIdentifier(input.providerId)
      || (update && input.collapsed === undefined && input.order === undefined)
      || (input.collapsed !== undefined && typeof input.collapsed !== 'boolean')
      || (input.order !== undefined && input.order !== 'project' && input.order !== 'time')) {
      return uiErr('INVALID_INPUT', '请检查工具栏的折叠和排序设置。')
    }
    if (!STATUS_PROVIDERS.includes(input.providerId)) return uiErr('UNSUPPORTED', '暂不支持这个工具。')
    const slot = defaultsSlot(lease, input.providerId)
    const current = columnSettings.get(slot)
    const next: ChatToolColumnPreferences = {
      collapsed: input.collapsed ?? current?.collapsed ?? false,
      order: input.order ?? current?.order ?? 'project',
    }
    if (update) columnSettings.set(slot, next)
    return uiOk({ ...next })
  }

  const service: ChatBridgeService = {
    async listProviders(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      return uiOk<ChatProviderCatalogSnapshot>(buildCatalogSnapshot(lease, Boolean(input?.includeUnverified)))
    },

    async getDefaultProvider(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const all = currentCatalog(true)
      const visible = input?.includeUnverified ? all : all.filter((p) => p.homepageFeatured)
      return uiOk(resolveDefaultProviderState(lease, all, visible))
    },

    async setDefaultProvider(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const providerId = typeof input?.providerId === 'string' ? input.providerId.trim() : ''
      if (!providerId) {
        return uiErr('INVALID_INPUT', '请指定要设为默认的对话工具。')
      }
      const provider = findProvider(providerId)
      if (!provider || provider.availability === 'unavailable' || provider.availability === 'unsupported-on-platform') {
        return uiErr('PROVIDER_UNAVAILABLE', provider?.unavailableReason ?? '指定的默认对话工具不存在或暂不可用。')
      }
      const updatedAt = nowIso()
      savedDefaultProvider.set(accountSlot(lease), { providerId: provider.id, updatedAt })
      const snapshot: ChatDefaultProviderSnapshot = {
        defaultProviderId: provider.id,
        missingNotice: null,
        updatedAt,
      }
      const rev = lease.sessionRevision
      emitSequence(rev, [
        { event: { type: 'default-provider-changed', sessionRevision: rev, snapshot } },
        {
          event: { type: 'providers-changed', sessionRevision: rev, snapshot: buildCatalogSnapshot(lease, false) },
          stillValid: () => currentRevision() === rev && requireAuthenticated()?.userId === lease.userId,
        },
      ])
      reader.onDefaultProviderChanged?.(provider.id)
      return uiOk(snapshot)
    },

    async getProviderOptions(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const provider = findProvider(input.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')
      let existing: MutableConversationState | null = null
      if (input.conversationId) {
        const lookup = resolveOwnedConversation(input.conversationId, lease)
        if (!lookup.ok) return lookup.error
        existing = lookup.entry
      }
      const sameProvider = existing && existing.detail.providerId === provider.id ? existing : null
      const defaults = resolveProviderDefaults(lease, provider)
      const selectedModelId = sameProvider ? sameProvider.detail.modelId : defaults.modelId
      const selectedReasoningEffort = sameProvider ? sameProvider.detail.reasoningEffort : defaults.reasoningEffort
      const selectedPermissionMode = sameProvider ? sameProvider.detail.permissionMode : defaults.permissionMode
      const selectedInteractionMode = sameProvider ? sameProvider.detail.interactionMode : defaults.interactionMode
      const attachmentInspect = inspectStagedAttachments(
        lease,
        sameProvider ? sameProvider.detail.conversationId : null,
        input.pendingAttachmentIds,
      )
      if (!attachmentInspect.ok) return attachmentInspect.error
      const selectedModel = provider.models.find((m) => m.id === selectedModelId) ?? null
      const selectedFastMode: boolean | null = !provider.fastModeSupport.supported
        ? null
        : selectedModel?.supportsFastMode
          ? (sameProvider ? sameProvider.detail.fastMode : defaults.fastMode) ?? provider.fastModeSupport.defaultEnabled
          : false
      return uiOk<ChatProviderOptionsSnapshot>({
        providerId: provider.id,
        availability: provider.availability,
        models: provider.models,
        selectedModelId,
        selectedReasoningEffort,
        permissionSupport: provider.permissionSupport,
        selectedPermissionMode,
        interactionModeSupport: provider.interactionModeSupport,
        selectedInteractionMode,
        fastModeSupport: provider.fastModeSupport,
        selectedFastMode,
        ...(provider.fastModeSupport.supported
          ? { fastModeState: (selectedFastMode ? 'on' : 'off') as ChatFastModeState }
          : {}),
        compactionSupport: provider.compactionSupport,
        skillSupport: provider.skillSupport,
        attachmentLimits: DEFAULT_ATTACHMENT_LIMITS,
        attachmentWarnings: buildAttachmentWarnings(selectedModel, attachmentInspect.items),
        nativeAppAccess: provider.nativeAppAccess,
      })
    },

    async getDefaults(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const provider = findProvider(input.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')
      return uiOk(resolveProviderDefaults(lease, provider))
    },

    async updateDefaults(input: ChatUpdateDefaultsInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const provider = findProvider(input.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')

      const slot = defaultsSlot(lease, provider.id)
      const prevStored = savedDefaults.get(slot)
      const resolvedCurrent = resolveProviderDefaults(lease, provider)
      const defaultModel = provider.models.find((m) => m.isDefault) ?? provider.models[0] ?? null

      // 1. 解析并校验模型变更（未传则保留原存储，显式 null 则恢复默认并消除模型失效提醒）
      let nextStoredModelId: string | null = prevStored?.modelId ?? null
      let targetModel: ChatModelOption | null = provider.models.find((m) => m.id === resolvedCurrent.modelId) ?? defaultModel
      if ('modelId' in input && input.modelId !== undefined) {
        if (input.modelId === null) {
          nextStoredModelId = null
          targetModel = defaultModel
        } else {
          const matched = provider.models.find((m) => m.id === input.modelId)
          if (!matched) {
            return uiErr('MODEL_UNAVAILABLE', '当前工具不支持所选模型，请重新选择模型。')
          }
          nextStoredModelId = matched.id
          targetModel = matched
        }
      }

      // 2. 解析并校验思考强度变更（未传则原样保留存储值与已有提醒，显式 null 恢复工具默认，传值必须合法）
      let nextStoredEffort: string | null = prevStored?.reasoningEffort ?? null
      if ('reasoningEffort' in input && input.reasoningEffort !== undefined) {
        if (input.reasoningEffort === null) {
          nextStoredEffort = null
        } else {
          if (!targetModel || !targetModel.supportsReasoningEffort) {
            return uiErr('EFFORT_UNSUPPORTED', '所选模型不提供思考强度设置。')
          }
          if (!targetModel.reasoningEfforts?.some((e) => e.id === input.reasoningEffort)) {
            return uiErr('EFFORT_UNSUPPORTED', '所选思考强度超出当前模型支持范围。')
          }
          nextStoredEffort = input.reasoningEffort
        }
      }

      // 3. 解析并校验权限档位变更（未传原样保留，显式 null 恢复工具默认，传值必须合法）
      let nextStoredPermission: string | null = prevStored?.permissionMode ?? null
      if ('permissionMode' in input && input.permissionMode !== undefined) {
        if (input.permissionMode === null) {
          nextStoredPermission = null
        } else {
          const check = validatePermissionMode(provider, input.permissionMode, resolvedCurrent.permissionMode)
          if (!check.ok) return check.error
          nextStoredPermission = input.permissionMode
        }
      }

      // 4. 解析并校验交互方式变更（未传原样保留，显式 null 恢复工具默认，传值必须合法）
      let nextStoredInteraction: string | null = prevStored?.interactionMode ?? null
      if ('interactionMode' in input && input.interactionMode !== undefined) {
        if (input.interactionMode === null) {
          nextStoredInteraction = null
        } else {
          const check = validateInteractionMode(provider, input.interactionMode, resolvedCurrent.interactionMode)
          if (!check.ok) return check.error
          nextStoredInteraction = input.interactionMode
        }
      }

      // 5. 解析并校验快速档变更（未传原样保留，显式 null 恢复工具默认，传值须同时满足工具与模型支持）
      let nextStoredFastMode: boolean | null = prevStored?.fastMode ?? null
      if ('fastMode' in input && input.fastMode !== undefined) {
        if (input.fastMode === null) {
          nextStoredFastMode = null
        } else {
          const fastCheck = validateFastMode(provider, targetModel, input.fastMode, resolvedCurrent.fastMode)
          if (!fastCheck.ok) return fastCheck.error
          nextStoredFastMode = fastCheck.fastMode
        }
      }

      const inspectResult = inspectStagedAttachments(lease, null, input.pendingAttachmentIds)
      if (!inspectResult.ok) return inspectResult.error

      const updatedAt = nowIso()
      savedDefaults.set(slot, {
        modelId: nextStoredModelId,
        reasoningEffort: nextStoredEffort,
        permissionMode: nextStoredPermission,
        interactionMode: nextStoredInteraction,
        fastMode: nextStoredFastMode,
        updatedAt,
      })

      const resolvedSnapshot = resolveProviderDefaults(lease, provider)
      const resolvedModel = provider.models.find((m) => m.id === resolvedSnapshot.modelId) ?? null
      const nextSnapshot: ChatConversationDefaultsSnapshot = {
        ...resolvedSnapshot,
        attachmentWarnings: buildAttachmentWarnings(resolvedModel, inspectResult.items),
      }
      emit({ type: 'defaults-changed', sessionRevision: lease.sessionRevision, defaults: nextSnapshot })
      return uiOk(nextSnapshot)
    },

    async selectAttachments(input?: ChatSelectAttachmentsInput) {
      if (input !== undefined && (input === null || typeof input !== 'object')) {
        return uiErr('INVALID_INPUT', '附件参数格式有误。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const source = input?.source ?? 'dialog'
      if (!VALID_ATTACHMENT_SOURCES.has(source)) {
        return uiErr('INVALID_INPUT', '不支持的附件导入方式。')
      }

      let conversation: MutableConversationState | null = null
      if (input?.conversationId !== undefined) {
        const lookup = resolveOwnedConversation(input.conversationId, lease)
        if (!lookup.ok) return lookup.error
        conversation = lookup.entry
      }

      if (input?.simulateCancel) {
        return uiOk<ChatSelectAttachmentsResult>({
          canceled: true,
          added: [],
          limits: DEFAULT_ATTACHMENT_LIMITS,
        })
      }

      let targetProvider: ChatProviderOption | undefined
      if (conversation) {
        targetProvider = findProvider(conversation.detail.providerId)
      } else if (input?.providerId !== undefined) {
        targetProvider = findProvider(input.providerId)
        if (!targetProvider) {
          return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')
        }
      } else {
        const all = currentCatalog(true)
        const defState = resolveDefaultProviderState(lease, all, all.filter((p) => p.homepageFeatured))
        if (defState.defaultProviderId) {
          targetProvider = all.find((p) => p.id === defState.defaultProviderId)
        }
      }

      let targetModel: ChatModelOption | null = null
      if (targetProvider) {
        const fallbackModelId = conversation
          ? conversation.detail.modelId
          : resolveProviderDefaults(lease, targetProvider).modelId
        const desiredModelId = input?.modelId ?? fallbackModelId
        if (input?.modelId !== undefined) {
          const explicit = targetProvider.models.find((m) => m.id === input.modelId)
          if (!explicit) {
            return uiErr('MODEL_UNAVAILABLE', '当前工具不支持所选模型，请重新选择模型。')
          }
          targetModel = explicit
        } else if (desiredModelId) {
          targetModel =
            targetProvider.models.find((m) => m.id === desiredModelId) ??
            targetProvider.models.find((m) => m.isDefault) ??
            targetProvider.models[0] ??
            null
        }
      }

      if (input?.allowedKinds !== undefined && !Array.isArray(input.allowedKinds)) {
        return uiErr('INVALID_INPUT', '允许的附件类型配置有误。')
      }
      const effectiveAllowedKinds = input?.allowedKinds ?? DEFAULT_ATTACHMENT_LIMITS.allowedKinds
      if (
        effectiveAllowedKinds.length === 0 ||
        effectiveAllowedKinds.some((kind) => !DEFAULT_ATTACHMENT_LIMITS.allowedKinds.includes(kind))
      ) {
        return uiErr('INVALID_INPUT', '允许的附件类型配置有误。')
      }

      if (input?.items !== undefined && !Array.isArray(input.items)) {
        return uiErr('INVALID_INPUT', '附件列表格式有误，请传入附件数组。')
      }

      const defaultDialogItems: readonly ChatStagedAttachmentDraft[] = effectiveAllowedKinds.includes('text')
        ? [{ name: 'selected-sample.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 1024 }]
        : effectiveAllowedKinds.includes('file')
          ? [{ name: 'selected-file.pdf', kind: 'file', mimeType: 'application/pdf', sizeBytes: 4096 }]
          : [{ name: 'selected-image.png', kind: 'image', mimeType: 'image/png', sizeBytes: 2048 }]

      const draftItems = input?.items !== undefined ? input.items : source === 'dialog' ? defaultDialogItems : []

      if (draftItems.length === 0) {
        return uiErr('INVALID_INPUT', source === 'dialog' ? '请选择至少一个有效附件。' : '未检测到可暂存的粘贴或拖放附件。')
      }

      const existingInspect = inspectStagedAttachments(
        lease,
        conversation?.detail.conversationId ?? null,
        input?.existingAttachmentIds,
      )
      if (!existingInspect.ok) return existingInspect.error

      const sanitizedDrafts: Array<{
        readonly name: string
        readonly kind: ChatAttachmentKind
        readonly mimeType?: string
        readonly sizeBytes: number
      }> = []
      for (const draft of draftItems) {
        if (!draft || typeof draft !== 'object') {
          return uiErr('INVALID_INPUT', '附件项格式有误。')
        }
        const cleanName = validateSafeDisplayLabel(draft.name)
        if (!cleanName) {
          return uiErr('INVALID_INPUT', '附件名称不能包含本地目录位置、敏感凭据前缀或非法字符。')
        }
        if (!effectiveAllowedKinds.includes(draft.kind)) {
          return uiErr('INVALID_INPUT', `不支持添加类型为 ${String(draft.kind)} 的附件。`)
        }
        let cleanMime: string | undefined
        if (draft.mimeType !== undefined) {
          if (typeof draft.mimeType !== 'string' || !SAFE_MIME_TYPE_PATTERN.test(draft.mimeType.trim())) {
            return uiErr('INVALID_INPUT', '附件类型格式有误。')
          }
          cleanMime = draft.mimeType.trim()
        }
        const kindMimeErr = validateAttachmentKindAndMime(draft.kind, cleanMime)
        if (kindMimeErr) {
          return uiErr('INVALID_INPUT', kindMimeErr)
        }
        if (!Number.isFinite(draft.sizeBytes) || draft.sizeBytes <= 0) {
          return uiErr('INVALID_INPUT', '附件大小必须为大于 0 的有效字节数。')
        }
        if (isImageAttachment({ kind: draft.kind, mimeType: cleanMime }) && targetModel && !targetModel.supportsImages) {
          return uiErr(
            'ATTACHMENT_IMAGES_UNSUPPORTED',
            `当前所选模型（${targetModel.displayName}）不支持接收图片，请切换支持图片的模型或改传文字与文件。`,
          )
        }
        if (draft.sizeBytes > DEFAULT_ATTACHMENT_LIMITS.maxSingleFileBytes) {
          return uiErr(
            'ATTACHMENT_LIMIT_EXCEEDED',
            `单个附件大小不能超过 ${DEFAULT_ATTACHMENT_LIMITS.maxSingleFileBytes} 字节。`,
          )
        }
        sanitizedDrafts.push({
          name: cleanName,
          kind: draft.kind,
          ...(cleanMime ? { mimeType: cleanMime } : {}),
          sizeBytes: draft.sizeBytes,
        })
      }

      const existingCount = existingInspect.items.length
      const existingBytes = existingInspect.items.reduce((sum, item) => sum + item.sizeBytes, 0)
      const draftBytes = sanitizedDrafts.reduce((sum, item) => sum + item.sizeBytes, 0)
      if (existingCount + sanitizedDrafts.length > DEFAULT_ATTACHMENT_LIMITS.maxCount) {
        return uiErr(
          'ATTACHMENT_LIMIT_EXCEEDED',
          `单次最多可附带 ${DEFAULT_ATTACHMENT_LIMITS.maxCount} 个附件。`,
        )
      }
      if (existingBytes + draftBytes > DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes) {
        return uiErr(
          'ATTACHMENT_LIMIT_EXCEEDED',
          `附件总大小不能超过 ${DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes} 字节。`,
        )
      }

      const ownerSlot = accountSlot(lease)
      const added: ChatMessageAttachmentInput[] = []
      for (const draft of sanitizedDrafts) {
        sequence += 1
        const attachmentId = `att-r${lease.sessionRevision}-${sequence}`
        const ref: ChatMessageAttachmentInput = {
          attachmentId,
          name: draft.name,
          kind: draft.kind,
          ...(draft.mimeType ? { mimeType: draft.mimeType } : {}),
          sizeBytes: draft.sizeBytes,
        }
        stagedAttachments.set(attachmentId, {
          ref,
          ownerSlot,
          sessionRevision: lease.sessionRevision,
          conversationId: conversation?.detail.conversationId ?? null,
        })
        added.push(toSafeAttachmentRef(ref))
      }

      return uiOk<ChatSelectAttachmentsResult>({
        canceled: false,
        added,
        limits: DEFAULT_ATTACHMENT_LIMITS,
      })
    },

    async removeAttachment(input: ChatRemoveAttachmentInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const attachmentId = typeof input?.attachmentId === 'string' ? input.attachmentId.trim() : ''
      if (!attachmentId) {
        return uiErr('INVALID_INPUT', '请指定要移除的附件标识。')
      }
      if (input?.conversationId !== undefined) {
        const lookup = resolveOwnedConversation(input.conversationId, lease)
        if (!lookup.ok) return lookup.error
      }
      if (retiredAttachments.has(attachmentId)) {
        return uiErr('ACCOUNT_SWITCHED', '当前账号会话状态已变更，原暂存附件已失效。', { actionHint: 'none' })
      }
      const staged = stagedAttachments.get(attachmentId)
      if (!staged) {
        return uiErr('ATTACHMENT_NOT_FOUND', '未找到对应的暂存附件，或已被移除。')
      }
      if (staged.ownerSlot !== accountSlot(lease)) {
        return uiErr('ACCOUNT_SWITCHED', '该附件属于其他账号会话，当前账号无权移除。', { actionHint: 'none' })
      }
      if (
        input?.conversationId !== undefined &&
        staged.conversationId !== null &&
        staged.conversationId !== input.conversationId
      ) {
        return uiErr('ATTACHMENT_NOT_FOUND', '该对话中未找到对应的暂存附件。')
      }
      stagedAttachments.delete(attachmentId)
      removedAttachments.add(attachmentId)
      return uiOk<ChatRemoveAttachmentResult>({
        attachmentId,
        removed: true,
      })
    },

    async selectProjectFolder(input?: ChatSelectProjectFolderInput) {
      if (input !== undefined && (input === null || typeof input !== 'object')) {
        return uiErr('INVALID_INPUT', '目录选择参数格式有误。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (input?.conversationId !== undefined) {
        const lookup = resolveOwnedConversation(input.conversationId, lease)
        if (!lookup.ok) return lookup.error
      }
      if (input?.simulateCancel) {
        return uiOk<ChatSelectProjectFolderResult>({
          canceled: true,
          folder: null,
        })
      }
      let displayName = 'selected-project'
      if (input?.simulatedDisplayName !== undefined) {
        const validated = validateSafeDisplayLabel(input.simulatedDisplayName)
        if (!validated) {
          return uiErr('INVALID_INPUT', '项目目录显示名不能包含本地目录位置、敏感凭据前缀或非法字符。')
        }
        displayName = validated
      }
      sequence += 1
      const folderId = `folder-r${lease.sessionRevision}-${sequence}`
      const ref: ChatProjectFolderRef = {
        folderId,
        displayName,
        isDefaultWorkspace: false,
      }
      stagedFolders.set(folderId, {
        ref,
        parentName: `示例目录 ${sequence}`,
        ownerSlot: accountSlot(lease),
        sessionRevision: lease.sessionRevision,
      })
      return uiOk<ChatSelectProjectFolderResult>({
        canceled: false,
        folder: {
          folderId: ref.folderId,
          displayName: ref.displayName,
          isDefaultWorkspace: ref.isDefaultWorkspace,
        },
      })
    },

    async openProjectFolder(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (!isPlainObjectMap(input) || Object.keys(input).some(name => !['folderId', 'conversationId', 'projectId'].includes(name))) return uiErr('INVALID_INPUT', '请选择一个项目或文件夹。')
      if (input.projectId !== undefined) {
        if (Object.keys(input).length !== 1) return uiErr('INVALID_INPUT', '请选择一个项目或文件夹。')
        const folder = resolveProjectFolder(lease, input.projectId)
        if (!folder.ok) return folder
        if (!folder.data) return uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到项目文件夹，请重新选择。')
      } else if (!isProjectIdentifier(input.folderId)) {
        return uiErr('INVALID_INPUT', '请选择有效的文件夹。')
      } else if (input.conversationId !== undefined) {
        const owned = resolveOwnedConversation(input.conversationId, lease)
        if (!owned.ok) return owned.error
        if (owned.entry.detail.projectFolder.folderId !== input.folderId) {
          return uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到这段对话的项目文件夹，请重新选择。')
        }
      } else if (!selectedFolder(lease, input.folderId)) {
        return uiErr('PROJECT_FOLDER_NOT_FOUND', '这次选择已过期，请重新选择文件夹。')
      }
      return uiOk({ opened: true as const })
    },

    async getProjectFolderStatus(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (!isPlainObjectMap(input) || Object.keys(input).length !== 1) return uiErr('INVALID_INPUT', '请选择有效的项目。')
      if ('conversationId' in input) {
        const owned = resolveOwnedConversation(input.conversationId, lease)
        return owned.ok ? uiOk({ available: false }) : owned.error
      }
      const folder = resolveProjectFolder(lease, input.projectId)
      return folder.ok ? uiOk({ available: folder.data !== null }) : folder
    },

    async getToolColumnPreferences(input) {
      return toolColumnPreferences(input, false)
    },

    async updateToolColumnPreferences(input) {
      return toolColumnPreferences(input, true)
    },

    async listDrafts() {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const { siteId, userId } = lease
      return uiOk({ owner: { siteId, userId }, maxTextLength: 200_000, supportsHomeOverflow: true, drafts: structuredClone([...drafts.get(accountSlot(lease))?.values() ?? []]) })
    },

    async saveDraft({ owner, ...draft }) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (owner.siteId !== lease.siteId || owner.userId !== lease.userId) return uiErr('ACCOUNT_SWITCHED', '账号已切换，请重试。')
      const own = drafts.get(accountSlot(lease)) ?? new Map<string | null, ChatDraft>()
      drafts.set(accountSlot(lease), own)
      if (draft.text.trim() || draft.unconfirmedText) own.set(draft.conversationId, structuredClone(draft))
      else own.delete(draft.conversationId)
      return uiOk({ kept: true })
    },

    async listProjects(input = {}) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (input.providerId !== undefined && !findProvider(input.providerId)) return uiErr('UNSUPPORTED', '暂不支持这个工具。')
      const { records, identify, preferences, folderFor } = projectView(lease)
      const page = buildChatProjectPage(records, input, identify, preferences, (id, record) => folderFor(id, record)?.parentName)
      return page ? uiOk(page) : uiErr('INVALID_INPUT', '请检查项目列表的分页参数。')
    },

    async getConversationStatus(input = {}) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (!isPlainObjectMap(input) || Object.keys(input).some(field => field !== 'providerId' && field !== 'query')
        || (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(input.query)))
        || (input.providerId !== undefined && (typeof input.providerId !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(input.providerId)
          || input.providerId.includes('..')))) return uiErr('INVALID_INPUT', '请检查对话状态查询参数。')
      if (input.providerId !== undefined && !STATUS_PROVIDERS.includes(input.providerId)) return uiErr('UNSUPPORTED', '暂不支持这个工具。')
      const catalog = currentCatalog()
      const tools: ChatToolInstallation[] = STATUS_PROVIDERS.map(providerId => {
        const provider = catalog.find(item => item.id === providerId)
        const availability = provider?.availability
        return {
          providerId,
          installed: availability === 'ready' ? true : availability === 'not-installed' ? false : null,
          desktopInstalled: providerId === 'dsh' || reader.getPlatform() === 'linux'
            ? null : provider?.nativeAppAccess.canOpenNativeDesktopApp ?? null,
        }
      })
      const records = []
      for (const entry of conversations.values()) {
        const { owner, providerId, activeTurnId, runState } = entry.detail
        if (owner.siteId !== lease.siteId || owner.userId !== lease.userId) continue
        const tool = tools.find(item => item.providerId === providerId)
        if (!tool) continue
        const { readAt = null, answeredAt = null } = entry
        const codex = providerId === 'codex'
        const nativeState: ChatConversationStatus['nativeState'] = codex && activeTurnId ? 'closed' : 'unknown'
        records.push({
          ...toSummary(entry.detail),
          readSessionId: `preview-${lease.sessionRevision}`,
          nativeState,
          canOpenInNativeApp: codex && tool.desktopInstalled === true && !!answeredAt && !activeTurnId && runState === 'idle',
          readAt, answeredAt, unread: answeredAt !== null && (readAt === null || answeredAt > readAt),
        })
      }
      return uiOk(buildChatStatus(records, tools, input))
    },

    async markConversationRead(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (!isPlainObjectMap(input) || Object.keys(input).some(field => !['conversationId', 'answeredAt', 'readSessionId'].includes(field))
        || typeof input.readSessionId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/i.test(input.readSessionId)
        || typeof input.conversationId !== 'string' || !/^[a-z0-9][a-z0-9._:@-]{0,127}$/i.test(input.conversationId)
        || input.conversationId.includes('..') || !validAnswerTime(input.answeredAt)) return uiErr('INVALID_INPUT', '请检查对话已读参数。')
      const { conversationId, answeredAt } = input
      if (input.readSessionId !== `preview-${lease.sessionRevision}`) return uiErr('ACCOUNT_SWITCHED', '登录状态已变化，请重新查看对话。')
      const lookup = resolveOwnedConversation(conversationId, lease)
      if (!lookup.ok) return lookup.error
      const { entry } = lookup
      if (!STATUS_PROVIDERS.includes(entry.detail.providerId)) return uiErr('UNSUPPORTED', '暂不支持这个工具。')
      if ((entry.answeredAt ?? null) !== answeredAt) return uiOk({ marked: false })
      const previous = latestReceiptTime(entry)
      const now = nowIso()
      entry.readAt = now > previous ? now : previous
      emit({ type: 'conversation-status-changed', sessionRevision: lease.sessionRevision, conversationId })
      return uiOk({ marked: true })
    },

    async updateProject(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const { records, identify, preferences } = projectView(lease)
      const members = groupChatProjects(records, identify, preferences).get(input?.projectId)
      if (!members || !applyChatProjectUpdate(preferences, members, input)) return uiErr('INVALID_INPUT', '请检查项目和操作。')
      return uiOk({ updated: true as const })
    },

    async reselectProjectFolder(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const { records, identify, preferences } = projectView(lease)
      const group = groupChatProjects(records, identify, preferences).get(input?.projectId)
      if (!group) return uiErr('INVALID_INPUT', '请选择有效的项目。')
      const selection = await service.selectProjectFolder()
      const active = requireAuthenticated()
      if (!active || active.sessionRevision !== lease.sessionRevision || accountSlot(active) !== accountSlot(lease)) {
        return uiErr('ACCOUNT_SWITCHED', '账号已变化，请重新选择。')
      }
      if (!selection.ok || !selection.data.folder || group[0].projectFolder.isDefaultWorkspace) return selection
      const { folder } = selection.data
      const current = preferences[input.projectId] ?? {}
      const ids = [...(current.linked?.ids ?? []), identify({ projectFolder: folder })]
      preferences[input.projectId] = { ...current, linked: { ids, displayName: folder.displayName } }
      return selection
    },

    async listConversations(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const limit = Math.min(Math.max(input?.limit ?? 20, 1), 100)
      const filtered = [...conversations.values()]
        .map((c) => toSummary(c.detail))
        .filter((c) => c.owner.siteId === lease.siteId && c.owner.userId === lease.userId)
        .filter((c) => !input?.providerId || c.providerId === input.providerId)
        .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false))
      const offset = input?.cursor ? Number(input.cursor) || 0 : 0
      const items = filtered.slice(offset, offset + limit)
      const hasMore = offset + items.length < filtered.length
      return uiOk<ChatConversationListPage>({
        items,
        nextCursor: hasMore ? String(offset + items.length) : null,
        hasMore,
      })
    },

    async getConversation(input: ChatGetConversationInput) {
      if (!input || typeof input !== 'object' || typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
        return uiErr('INVALID_INPUT', '请指定要读取的对话标识。')
      }
      if (input.beforeMessageId !== undefined && (typeof input.beforeMessageId !== 'string' || !input.beforeMessageId.trim())) {
        return uiErr('INVALID_INPUT', '较早消息游标格式无效。')
      }
      if (
        input.limit !== undefined &&
        (typeof input.limit !== 'number' || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 200)
      ) {
        return uiErr('INVALID_INPUT', '单页读取消息条数须为 1 至 200 的整数。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const injectedErr = takeNextFailure('getConversation')
      if (injectedErr) return injectedErr
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error

      const hasPaginationArg = input.beforeMessageId !== undefined || input.limit !== undefined
      if (!hasPaginationArg) {
        return uiOk(lookup.entry.detail)
      }

      if (input.beforeMessageId !== undefined) {
        const earlierInjected = takeNextFailure('getConversationEarlier')
        if (earlierInjected) return earlierInjected
      }

      const allMessages = lookup.entry.detail.messages
      let endIdx = allMessages.length
      if (input.beforeMessageId !== undefined) {
        const anchorIdx = allMessages.findIndex((msg) => msg.messageId === input.beforeMessageId)
        if (anchorIdx < 0) {
          return uiErr('INVALID_INPUT', '指定的较早消息锚点不存在于当前对话。')
        }
        endIdx = anchorIdx
      }
      const pageSize = input.limit ?? 50
      const startIdx = Math.max(0, endIdx - pageSize)
      const sliced = allMessages.slice(startIdx, endIdx)
      const hasEarlier = startIdx > 0
      return uiOk<ChatConversationDetail>({
        ...lookup.entry.detail,
        messages: sliced,
        historyPagination: {
          hasEarlier,
          nextBeforeMessageId: hasEarlier ? (sliced[0]?.messageId ?? null) : null,
        },
      })
    },

    async getFileChangeDiff(input: ChatFileChangeRefInput): Promise<UiResult<ChatFileChangeDiffResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const resolved = resolveOwnedFileChange(input, lease)
      if (!resolved.ok) return resolved.error
      const { item, diffText } = resolved.change
      if (item.kind === 'deleted') {
        return uiErr('FILE_CHANGE_DELETED', '该文件已被删除，无法就地查看改动内容。')
      }
      if (!item.isText) {
        return uiErr('FILE_CHANGE_NOT_TEXT', '该文件不是纯文本格式，请在系统中打开查看。')
      }
      if (!item.diffAvailable) {
        return uiErr('FILE_CHANGE_DIFF_UNAVAILABLE', '该文件的改动暂无对比内容，可直接用系统软件打开查看。')
      }
      const truncatedResult = buildTruncatedDiffResult(diffText)
      return uiOk<ChatFileChangeDiffResult>({
        conversationId: resolved.entry.detail.conversationId,
        changeId: item.changeId,
        relativePath: item.relativePath,
        ...(item.previousRelativePath ? { previousRelativePath: item.previousRelativePath } : {}),
        kind: item.kind,
        diffText: truncatedResult.text,
        truncated: truncatedResult.truncated,
        ...(item.linesAdded !== undefined ? { linesAdded: item.linesAdded } : {}),
        ...(item.linesRemoved !== undefined ? { linesRemoved: item.linesRemoved } : {}),
      })
    },

    async openFileChangeInSystemApp(
      input: ChatFileChangeRefInput,
    ): Promise<UiResult<ChatOpenFileChangeResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const resolved = resolveOwnedFileChange(input, lease)
      if (!resolved.ok) return resolved.error
      const { item } = resolved.change
      if (item.kind === 'deleted') {
        return uiErr('FILE_CHANGE_DELETED', '该文件已被删除，无法打开。')
      }
      if (!isSafeSystemOpenFileName(item.relativePath)) {
        return uiOk<ChatOpenFileChangeResult>({
          conversationId: resolved.entry.detail.conversationId,
          changeId: item.changeId,
          action: 'revealed-in-folder',
          customerMessage: '该文件类型不直接用系统软件打开，已在文件夹中为你定位。',
        })
      }
      return uiOk<ChatOpenFileChangeResult>({
        conversationId: resolved.entry.detail.conversationId,
        changeId: item.changeId,
        action: 'opened-in-system-app',
      })
    },

    async revealFileChangeInFolder(
      input: ChatFileChangeRefInput,
    ): Promise<UiResult<ChatRevealFileChangeResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const resolved = resolveOwnedFileChange(input, lease)
      if (!resolved.ok) return resolved.error
      if (resolved.change.item.kind === 'deleted') {
        return uiErr('FILE_CHANGE_DELETED', '该文件已被删除，无法在文件夹中定位。')
      }
      return uiOk<ChatRevealFileChangeResult>({
        conversationId: resolved.entry.detail.conversationId,
        changeId: resolved.change.item.changeId,
        revealed: true,
      })
    },

    async createConversation(input: ChatCreateConversationInput) {
      if (!input || typeof input !== 'object') {
        return uiErr('INVALID_INPUT', '新建对话参数格式有误。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const injectedErr = takeNextFailure('createConversation')
      if (injectedErr) return injectedErr
      const provider = findProvider(input.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')
      if (provider.availability === 'not-installed') {
        return uiErr('TOOL_NOT_INSTALLED', '该工具尚未安装，请先安装并完成配置后再发起对话。', {
          actionHint: 'install-tool',
        })
      }
      if (provider.availability === 'not-configured') {
        return uiErr(
          'TOOL_NOT_CONFIGURED',
          provider.unavailableReason ?? '该工具尚未完成配置，请先填写可用凭据后再发起对话。',
          { actionHint: 'configure-tool' },
        )
      }
      if (provider.availability !== 'ready') {
        return uiErr('PROVIDER_UNAVAILABLE', provider.unavailableReason ?? '当前工具暂不可用。')
      }

      const targetBillingSourceKind = input.billingSourceKind ?? provider.billingSource.activeSource
      const matchedSource = targetBillingSourceKind
        ? provider.billingSource.availableSources.find((s) => s.kind === targetBillingSourceKind)
        : undefined
      if (!matchedSource || !matchedSource.available || !matchedSource.configured) {
        return uiErr('TOOL_NOT_CONFIGURED', '所选计费来源当前不可用或尚未完成配置，请检查后再新建对话。', {
          actionHint: 'configure-tool',
        })
      }

      let sanitizedProjectLabel: string | null | undefined = input.projectLabel
      if (input.projectLabel !== undefined && input.projectLabel !== null) {
        const validatedLabel = validateSafeDisplayLabel(input.projectLabel)
        if (!validatedLabel) {
          return uiErr('INVALID_INPUT', '项目名称不能包含本地目录位置、敏感凭据前缀或非法字符。')
        }
        sanitizedProjectLabel = validatedLabel
      }

      let resolvedFolder: ChatProjectFolderRef
      if ('projectId' in input) {
        if (!isPlainObjectMap(input) || Object.keys(input).some(field => !CHAT_PROJECT_CONVERSATION_FIELDS.includes(field))) {
          return uiErr('INVALID_INPUT', '请检查新建对话的项目和参数。')
        }
        const folder = resolveProjectFolder(lease, input.projectId)
        if (!folder.ok) return folder
        if (!folder.data) return uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到项目文件夹，请重新选择。')
        resolvedFolder = { ...folder.data }
      } else if (input.projectFolderId !== undefined && input.projectFolderId !== null) {
        const cleanFolderId = typeof input.projectFolderId === 'string' ? input.projectFolderId.trim() : ''
        if (!cleanFolderId) {
          return uiErr('INVALID_INPUT', '项目目录标识不能为空。')
        }
        if (retiredFolders.has(cleanFolderId)) {
          return uiErr('ACCOUNT_SWITCHED', '当前账号会话状态已变更，原项目目录选择已失效。', { actionHint: 'none' })
        }
        if (cleanFolderId === DEFAULT_PROJECT_FOLDER.folderId) {
          resolvedFolder = DEFAULT_PROJECT_FOLDER
        } else {
          const stagedFolder = stagedFolders.get(cleanFolderId)
          if (!stagedFolder) {
            return uiErr('INVALID_INPUT', '未找到对应的项目目录选择记录，请重新选择目录。')
          }
          if (stagedFolder.ownerSlot !== accountSlot(lease)) {
            return uiErr('ACCOUNT_SWITCHED', '该项目目录选择属于其他账号会话，当前账号无权引用。', { actionHint: 'none' })
          }
          resolvedFolder = {
            folderId: stagedFolder.ref.folderId,
            displayName: stagedFolder.ref.displayName,
            isDefaultWorkspace: stagedFolder.ref.isDefaultWorkspace,
          }
        }
      } else {
        resolvedFolder = defaultFolderForLabel(sanitizedProjectLabel ?? null)
      }

      const defaults = resolveProviderDefaults(lease, provider)
      const modelCheck = validateModelAndEffort(
        provider,
        input.modelId,
        input.reasoningEffort,
        defaults.modelId,
        defaults.reasoningEffort,
      )
      if (!modelCheck.ok) return modelCheck.error
      if (provider.permissionSupport.supported && input.permissionMode === undefined && defaults.permissionMode === null) {
        return uiErr('PERMISSION_MODE_REQUIRED', '原默认权限档位已失效且未自动选中，请明确选择权限档位后再新建对话。')
      }
      const permCheck = validatePermissionMode(provider, input.permissionMode, defaults.permissionMode)
      if (!permCheck.ok) return permCheck.error
      const interCheck = validateInteractionMode(provider, input.interactionMode, defaults.interactionMode)
      if (!interCheck.ok) return interCheck.error
      const targetModel = provider.models.find((m) => m.id === modelCheck.modelId) ?? null
      const fastCheck = validateFastMode(provider, targetModel, input.fastMode, defaults.fastMode)
      if (!fastCheck.ok) return fastCheck.error

      sequence += 1
      const rev = lease.sessionRevision
      const conversationId = `conv-mock-r${rev}-${sequence}`
      const timestamp = nowIso()
      const detail: ChatConversationDetail = {
        conversationId,
        owner: { siteId: lease.siteId, userId: lease.userId },
        providerId: provider.id,
        billingSourceKind: matchedSource.kind,
        title: input.title?.trim() || `${provider.displayName} 新对话`,
        projectLabel: sanitizedProjectLabel !== undefined ? sanitizedProjectLabel : resolvedFolder.displayName,
        projectFolder: resolvedFolder,
        runState: 'idle',
        activeTurnId: null,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        fastMode: fastCheck.fastMode,
        contextUsage: { status: 'unknown', reason: 'before-first-reply' },
        hasPendingRequest: false,
        nativeAppAccess: provider.nativeAppAccess,
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: [],
        pendingRequest: null,
      }
      conversations.set(conversationId, { detail })
      emit({ type: 'conversation-created', sessionRevision: rev, conversation: toSummary(detail) })
      return uiOk(detail)
    },

    async updateConversation(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const title = input.title?.trim()
      if (title !== undefined && (!title || [...title].length > CHAT_CONVERSATION_TITLE_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(title))) {
        return uiErr('INVALID_INPUT', `请填写 1 到 ${CHAT_CONVERSATION_TITLE_MAX_LENGTH} 个字的名称。`)
      }
      const entry = lookup.entry
      entry.detail = {
        ...entry.detail,
        ...(title === undefined ? {} : { title }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      }
      const conversation = toSummary(entry.detail)
      emit({ type: 'conversation-updated', sessionRevision: lease.sessionRevision, conversation })
      return uiOk(conversation)
    },

    async removeConversation(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const { conversationId, activeTurnId } = lookup.entry.detail
      if (activeTurnId) return uiErr('TURN_ALREADY_RUNNING', '这段对话正在回答，请先停止再移除。')
      conversations.delete(conversationId)
      emit({ type: 'conversation-removed', sessionRevision: lease.sessionRevision, conversationId })
      return uiOk({ conversationId, removed: true as const })
    },

    async exportConversation(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      return lookup.ok ? uiOk({ canceled: false }) : lookup.error
    },

    async resetConversationRecords() {
      const lease = requireAuthenticated()
      return lease ? uiErr('INVALID_INPUT', '对话列表可以正常打开，不需要重新开始。') : unauthenticatedErr()
    },

    async updateConversationOptions(input: ChatUpdateConversationOptionsInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      const provider = findProvider(entry.detail.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '当前对话工具暂不可用。')

      const modelCheck = validateModelAndEffort(
        provider,
        input.modelId,
        input.reasoningEffort,
        entry.detail.modelId,
        entry.detail.reasoningEffort,
      )
      if (!modelCheck.ok) return modelCheck.error
      const permCheck = validatePermissionMode(provider, input.permissionMode, entry.detail.permissionMode)
      if (!permCheck.ok) return permCheck.error
      const interCheck = validateInteractionMode(provider, input.interactionMode, entry.detail.interactionMode)
      if (!interCheck.ok) return interCheck.error

      const attachmentInspect = inspectStagedAttachments(
        lease,
        entry.detail.conversationId,
        input.pendingAttachmentIds,
      )
      if (!attachmentInspect.ok) return attachmentInspect.error
      const nextModel = provider.models.find((m) => m.id === modelCheck.modelId) ?? null
      const fastCheck = validateFastMode(provider, nextModel, input.fastMode, entry.detail.fastMode)
      if (!fastCheck.ok) return fastCheck.error
      const modelChanged = modelCheck.modelId !== entry.detail.modelId
      const nextContextUsage = modelChanged
        ? buildModelSwitchedContextUsage(nextModel)
        : entry.detail.contextUsage

      entry.detail = {
        ...entry.detail,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        fastMode: fastCheck.fastMode,
        contextUsage: nextContextUsage,
        updatedAt: nowIso(),
      }
      const rev = lease.sessionRevision
      const isSameScope = (): boolean =>
        currentRevision() === rev &&
        requireAuthenticated()?.userId === lease.userId &&
        conversations.get(entry.detail.conversationId) === entry
      emitSequence(rev, [
        ...(modelChanged
          ? [
              {
                event: {
                  type: 'context-usage-updated' as const,
                  sessionRevision: rev,
                  conversationId: entry.detail.conversationId,
                  contextUsage: nextContextUsage,
                },
              },
            ]
          : []),
        {
          event: {
            type: 'conversation-updated',
            sessionRevision: rev,
            conversation: toSummary(entry.detail),
          },
          stillValid: isSameScope,
        },
      ])
      return uiOk<ChatProviderOptionsSnapshot>({
        providerId: provider.id,
        availability: provider.availability,
        models: provider.models,
        selectedModelId: entry.detail.modelId,
        selectedReasoningEffort: entry.detail.reasoningEffort,
        permissionSupport: provider.permissionSupport,
        selectedPermissionMode: entry.detail.permissionMode,
        interactionModeSupport: provider.interactionModeSupport,
        selectedInteractionMode: entry.detail.interactionMode,
        fastModeSupport: provider.fastModeSupport,
        selectedFastMode: entry.detail.fastMode,
        ...(provider.fastModeSupport.supported
          ? { fastModeState: (entry.detail.fastMode ? 'on' : 'off') as ChatFastModeState }
          : {}),
        compactionSupport: provider.compactionSupport,
        skillSupport: provider.skillSupport,
        attachmentLimits: DEFAULT_ATTACHMENT_LIMITS,
        attachmentWarnings: buildAttachmentWarnings(nextModel, attachmentInspect.items),
        nativeAppAccess: provider.nativeAppAccess,
      })
    },

    async sendMessage(input: ChatSendMessageInput): Promise<UiResult<ChatSendMessageResult, ChatErrorCode>> {
      if (!input || typeof input !== 'object') {
        return uiErr('INVALID_INPUT', '发送消息参数格式有误。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const injectedErr = takeNextFailure('sendMessage')
      if (injectedErr) return injectedErr
      const scenario = reader.getScenario()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      if (typeof input.clientRequestId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(input.clientRequestId)) {
        return uiErr('INVALID_INPUT', '发送编号格式有误。')
      }
      const fingerprint = buildSendFingerprint(input)
      const earlierSend = acceptedSends.get(entry)?.get(input.clientRequestId)
      if (earlierSend) {
        if (earlierSend.fingerprint !== fingerprint) {
          return uiErr('INVALID_INPUT', '这一条的内容与上一次发送时不同，请重新发送。')
        }
        return uiOk<ChatSendMessageResult>(earlierSend.result)
      }
      const provider = findProvider(entry.detail.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '当前对话工具暂不可用。')

      if (typeof input.text !== 'string') {
        return uiErr('INVALID_INPUT', '消息内容必须为文本字符串。')
      }
      if (input.attachments !== undefined && !Array.isArray(input.attachments)) {
        return uiErr('INVALID_INPUT', '附件列表格式有误，请传入附件数组。')
      }
      if (input.skillIds !== undefined && !Array.isArray(input.skillIds)) {
        return uiErr('INVALID_INPUT', '技能列表格式有误，请传入技能标识数组。')
      }

      if (scenario === 'tool-not-installed' || provider.availability === 'not-installed') {
        return uiOk<ChatSendMessageResult>({
          accepted: false,
          blocked: {
            code: 'TOOL_NOT_INSTALLED',
            customerMessage: '当前工具尚未安装，请先安装并完成配置后再发送。',
            actionHint: 'install-tool',
          },
        })
      }

      const boundSource = provider.billingSource.availableSources.find((s) => s.kind === entry.detail.billingSourceKind)
      if (!boundSource || !boundSource.available || !boundSource.configured) {
        return uiOk<ChatSendMessageResult>({
          accepted: false,
          blocked: {
            code: 'TOOL_NOT_CONFIGURED',
            customerMessage: '该对话绑定的计费来源当前不可用；已开始的对话不会自动切换工具或计费来源，请检查配置或新建对话。',
            actionHint: 'configure-tool',
          },
        })
      }

      if (entry.detail.billingSourceKind === 'xingmang-account') {
        const fundsStatus: MockBillingFundsStatus = reader.getFundsStatus
          ? reader.getFundsStatus()
          : {
              available: reader.hasAvailableFunds ? reader.hasAvailableFunds() : scenario !== 'zero-balance',
              billingPreference: null,
              hasWalletFunds: scenario !== 'zero-balance',
              hasUsableSubscription: false,
            }
        if (!fundsStatus.available) {
          let customerMessage = '当前账号可用余额不足且没有有效订阅，请先充值或购买订阅。'
          let actionHint: 'topup' | 'none' = 'topup'
          if (fundsStatus.billingPreference === 'subscription_only') {
            actionHint = 'none'
            customerMessage = fundsStatus.hasWalletFunds
              ? '当前账号已设置为「只用订阅」，暂无可用或未到期的订阅套餐（现有余额不会自动扣费）；请续购订阅套餐，或在订阅设置中更改扣费偏好后再发送。'
              : '当前账号已设置为「只用订阅」，暂无可用或未到期的订阅套餐；请先购买或续费订阅套餐，或在订阅设置中更改扣费偏好后再发送。'
          } else if (fundsStatus.billingPreference === 'wallet_only') {
            actionHint = 'topup'
            customerMessage = fundsStatus.hasUsableSubscription
              ? '当前账号已设置为「只用余额」，当前钱包余额不足（不会自动抵扣已有订阅）；请先充值，或在订阅设置中更改扣费偏好后再发送。'
              : '当前账号已设置为「只用余额」，当前钱包余额不足，请先充值后再发送。'
          }
          return uiOk<ChatSendMessageResult>({
            accepted: false,
            blocked: {
              code: 'INSUFFICIENT_BALANCE',
              customerMessage,
              actionHint,
            },
          })
        }
      }

      let attachments: ChatMessageAttachmentInput[] | undefined
      if (input.attachments && input.attachments.length > 0) {
        const ownerSlot = accountSlot(lease)
        const normalized: ChatMessageAttachmentInput[] = []
        const seenAttachmentIds = new Set<string>()
        for (const item of input.attachments) {
          if (!item || typeof item !== 'object') {
            return uiErr('INVALID_INPUT', '附件引用格式有误。')
          }
          const id = typeof item.attachmentId === 'string' ? item.attachmentId.trim() : ''
          if (!id) {
            return uiErr('INVALID_INPUT', '附件标识不能为空。')
          }
          if (seenAttachmentIds.has(id)) {
            return uiErr('INVALID_INPUT', '附件列表中存在重复的附件标识。')
          }
          seenAttachmentIds.add(id)
          if (retiredAttachments.has(id)) {
            return uiErr('ACCOUNT_SWITCHED', '当前账号会话状态已变更，原暂存附件已失效。', { actionHint: 'none' })
          }
          if (removedAttachments.has(id)) {
            return uiErr('ATTACHMENT_NOT_FOUND', '指定的附件已被移除，请重新选择或移出发送队列。')
          }
          if (typeof item.name === 'string' && item.name.trim() && validateSafeDisplayLabel(item.name) === null) {
            return uiErr('INVALID_INPUT', '附件名称不能包含本地目录位置、敏感凭据前缀或非法字符。')
          }
          if (item.mimeType !== undefined) {
            if (typeof item.mimeType !== 'string' || !SAFE_MIME_TYPE_PATTERN.test(item.mimeType.trim())) {
              return uiErr('INVALID_INPUT', '附件类型格式有误。')
            }
          }
          const staged = stagedAttachments.get(id)
          if (!staged) {
            return uiErr('ATTACHMENT_NOT_FOUND', '指定的附件不存在或已失效，请重新选择附件。')
          }
          if (staged.ownerSlot !== ownerSlot) {
            return uiErr('ACCOUNT_SWITCHED', '该附件属于其他账号会话，当前账号无权引用。', { actionHint: 'none' })
          }
          if (staged.conversationId !== null && staged.conversationId !== entry.detail.conversationId) {
            return uiErr('ATTACHMENT_NOT_FOUND', '该附件不属于当前对话，请重新选择附件。')
          }
          if (item.kind !== undefined && item.kind !== staged.ref.kind) {
            return uiErr('INVALID_INPUT', '附件类型与已暂存附件不一致，请重新选择附件。')
          }
          if (item.mimeType !== undefined && item.mimeType.trim() !== (staged.ref.mimeType ?? '')) {
            return uiErr('INVALID_INPUT', '附件媒体类型与已暂存附件不一致，请重新选择附件。')
          }
          const ref = toSafeAttachmentRef(staged.ref)
          const refMimeErr = validateAttachmentKindAndMime(ref.kind, ref.mimeType)
          if (refMimeErr) {
            return uiErr('INVALID_INPUT', refMimeErr)
          }
          if (!ref.name || !DEFAULT_ATTACHMENT_LIMITS.allowedKinds.includes(ref.kind)) {
            return uiErr('INVALID_INPUT', '附件名称或类型格式有误。')
          }
          if (!Number.isFinite(ref.sizeBytes) || ref.sizeBytes <= 0) {
            return uiErr('INVALID_INPUT', '附件大小必须大于 0 字节。')
          }
          if (ref.sizeBytes > DEFAULT_ATTACHMENT_LIMITS.maxSingleFileBytes) {
            return uiErr(
              'ATTACHMENT_LIMIT_EXCEEDED',
              `单个附件大小不能超过 ${DEFAULT_ATTACHMENT_LIMITS.maxSingleFileBytes} 字节。`,
            )
          }
          normalized.push(ref)
        }
        if (normalized.length > DEFAULT_ATTACHMENT_LIMITS.maxCount) {
          return uiErr(
            'ATTACHMENT_LIMIT_EXCEEDED',
            `单次最多可附带 ${DEFAULT_ATTACHMENT_LIMITS.maxCount} 个附件。`,
          )
        }
        const totalBytes = normalized.reduce((sum, item) => sum + item.sizeBytes, 0)
        if (totalBytes > DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes) {
          return uiErr(
            'ATTACHMENT_LIMIT_EXCEEDED',
            `附件总大小不能超过 ${DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes} 字节。`,
          )
        }
        attachments = normalized
      }

      let normalizedSkillIds: readonly string[] | undefined
      let skillPrefix: '/' | '$' | null = null
      if (input.skillIds && input.skillIds.length > 0) {
        const skillSupport = provider.skillSupport
        if (!skillSupport.supported) {
          return uiErr('SKILL_UNSUPPORTED', skillSupport.unsupportedReason)
        }
        skillPrefix = skillSupport.invocationPrefix
        const deduped: string[] = []
        const seen = new Set<string>()
        for (const rawSkillId of input.skillIds) {
          const clean = typeof rawSkillId === 'string' ? rawSkillId.trim() : ''
          if (!clean || !SKILL_ID_PATTERN.test(clean)) {
            return uiErr('INVALID_INPUT', '技能标识格式有误，请传入不含触发前缀与空白的有效技能标识。')
          }
          if (!seen.has(clean)) {
            seen.add(clean)
            deduped.push(clean)
          }
        }
        if (deduped.length > skillSupport.maxSkillsPerMessage) {
          return uiErr('INVALID_INPUT', `单次最多可附带 ${skillSupport.maxSkillsPerMessage} 个技能。`)
        }
        normalizedSkillIds = deduped
      }

      if (!input.text.trim() && !attachments && !normalizedSkillIds) {
        return uiErr('INVALID_INPUT', '请输入消息内容、选择技能或添加附件后再发送。')
      }
      if (
        entry.detail.runState === 'running' ||
        entry.detail.runState === 'awaiting-answer' ||
        entry.detail.runState === 'stopping' ||
        entry.detail.activeTurnId !== null
      ) {
        return uiErr('TURN_ALREADY_RUNNING', '上一轮回答尚未结束，请先等待完成或停止当前回答。')
      }

      const modelCheck = validateModelAndEffort(
        provider,
        input.modelId,
        input.reasoningEffort,
        entry.detail.modelId,
        entry.detail.reasoningEffort,
      )
      if (!modelCheck.ok) return modelCheck.error
      if (provider.permissionSupport.supported && input.permissionMode === undefined && entry.detail.permissionMode === null) {
        return uiErr('PERMISSION_MODE_REQUIRED', '当前对话权限档位未指定，请先选择权限档位后再发送消息。')
      }
      const permCheck = validatePermissionMode(provider, input.permissionMode, entry.detail.permissionMode)
      if (!permCheck.ok) return permCheck.error
      const interCheck = validateInteractionMode(provider, input.interactionMode, entry.detail.interactionMode)
      if (!interCheck.ok) return interCheck.error

      const targetModel = provider.models.find((m) => m.id === modelCheck.modelId) ?? null
      const fastCheck = validateFastMode(provider, targetModel, input.fastMode, entry.detail.fastMode)
      if (!fastCheck.ok) return fastCheck.error
      if (attachments?.some((item) => isImageAttachment(item)) && targetModel && !targetModel.supportsImages) {
        return uiErr(
          'ATTACHMENT_IMAGES_UNSUPPORTED',
          `当前所选模型（${targetModel.displayName}）不支持接收图片，请手动移除已选图片或切换到支持图片的模型后再发送。`,
        )
      }

      const guardConvId = scopedId('conv-failure-guard', lease.sessionRevision)
      if (scenario === 'failure' && (input.conversationId === guardConvId || input.conversationId === 'conv-failure-guard' || input.text.includes('拦截'))) {
        return uiOk<ChatSendMessageResult>({
          accepted: false,
          blocked: {
            code: 'BACKEND_GUARD_BLOCKED',
            customerMessage: '当前请求未通过账号安全额度校验，请前往账号中心查看可用余额或订阅状态。',
            actionHint: 'topup',
          },
        })
      }

      sequence += 1
      const rev = lease.sessionRevision
      const turnId = `turn-mock-r${rev}-${sequence}`
      const userMessageId = `msg-user-r${rev}-${sequence}`
      const timestamp = nowIso()
      const userMessage: ChatMessageRecord = {
        messageId: userMessageId,
        turnId,
        role: 'user',
        content: input.text,
        ...(normalizedSkillIds ? { skillIds: normalizedSkillIds } : {}),
        ...(attachments ? { attachments } : {}),
        createdAt: timestamp,
        status: 'completed',
      }

      const modelChanged = modelCheck.modelId !== entry.detail.modelId
      const switchedContextUsage = modelChanged
        ? buildModelSwitchedContextUsage(targetModel)
        : entry.detail.contextUsage

      entry.detail = {
        ...entry.detail,
        runState: 'running',
        activeTurnId: turnId,
        // 停下的原因只属于上一轮，开始新一轮就清掉。
        lastStopReason: null,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        fastMode: fastCheck.fastMode,
        contextUsage: switchedContextUsage,
        updatedAt: timestamp,
        lastMessagePreview: mockPreview(userMessage.content),
        messages: [...entry.detail.messages, userMessage],
      }

      if (attachments) {
        for (const sentAtt of attachments) {
          stagedAttachments.delete(sentAtt.attachmentId)
          consumedAttachments.set(sentAtt.attachmentId, rev)
        }
      }

      const handle: ActiveTurnHandle = {
        conversationId: entry.detail.conversationId,
        turnId,
        sessionRevision: rev,
        cancelled: false,
        scheduled: false,
        timers: [],
        steps: [],
        emittedProgress: false,
      }
      activeTurns.set(entry.detail.conversationId, handle)
      const accepted = acceptedSends.get(entry) ?? new Map<string, AcceptedSend>()
      accepted.set(input.clientRequestId, {
        fingerprint,
        result: { accepted: true, conversationId: entry.detail.conversationId, turnId, userMessageId },
      })
      acceptedSends.set(entry, accepted)

      const isStillActive = (): boolean =>
        !handle.cancelled &&
        activeTurns.get(entry.detail.conversationId) === handle &&
        currentRevision() === rev &&
        requireAuthenticated()?.userId === lease.userId &&
        conversations.get(entry.detail.conversationId) === entry &&
        entry.detail.activeTurnId === turnId &&
        entry.detail.runState === 'running'

      const isSameScope = (): boolean =>
        currentRevision() === rev &&
        requireAuthenticated()?.userId === lease.userId &&
        conversations.get(entry.detail.conversationId) === entry

      emitSequence(rev, [
        {
          event: {
            type: 'turn-started',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId,
            message: userMessage,
          },
        },
        ...(modelChanged
          ? [
              {
                event: {
                  type: 'context-usage-updated' as const,
                  sessionRevision: rev,
                  conversationId: entry.detail.conversationId,
                  contextUsage: switchedContextUsage,
                },
                stillValid: isSameScope,
              },
            ]
          : []),
        {
          event: {
            type: 'conversation-updated',
            sessionRevision: rev,
            conversation: toSummary(entry.detail),
          },
          stillValid: isStillActive,
        },
      ])
      if (!isStillActive()) {
        clearHandle(handle)
        return uiOk<ChatSendMessageResult>({
          accepted: true,
          conversationId: entry.detail.conversationId,
          turnId,
          userMessageId,
        })
      }

      if (scenario === 'failure') {
        clearHandle(handle)
        const netErr = {
          code: 'NETWORK_ERROR' as const,
          customerMessage: '网络连接超时，本次对话未能收到完整回复，请稍后重试。',
          retryable: true,
          actionHint: 'retry' as const,
        }
        const failMsg: ChatMessageRecord = {
          messageId: `msg-fail-r${rev}-${sequence}`,
          turnId,
          role: 'system',
          content: netErr.customerMessage,
          createdAt: nowIso(),
          status: 'failed',
          stopReason: 'network-disconnected',
          hasProgress: false,
          failure: netErr,
        }
        seededTurnFileChanges.delete(entry.detail.conversationId)
        entry.detail = {
          ...entry.detail,
          runState: 'failed',
          activeTurnId: null,
          lastStopReason: 'network-disconnected',
          lastStopHasProgress: false,
          updatedAt: nowIso(),
          messages: [...entry.detail.messages, failMsg],
        }
        emitSequence(rev, [
          {
            event: {
              type: 'turn-failed',
              sessionRevision: rev,
              conversationId: entry.detail.conversationId,
              turnId,
              error: netErr,
              stopReason: 'network-disconnected',
              hasProgress: false,
            },
          },
          {
            event: {
              type: 'conversation-updated',
              sessionRevision: rev,
              conversation: toSummary(entry.detail),
            },
            stillValid: isSameScope,
          },
        ])
        return uiErr('NETWORK_ERROR', netErr.customerMessage, { retryable: true, actionHint: 'retry' })
      }

      const assistantId = `msg-assistant-r${rev}-${sequence}`
      const reasoningId = `msg-reasoning-r${rev}-${sequence}`
      const translatedSkills =
        normalizedSkillIds && skillPrefix
          ? normalizedSkillIds.map((skillId) => `${skillPrefix}${skillId}`).join(' ')
          : ''
      const displayInput = [
        translatedSkills ? `已触发技能 ${translatedSkills}` : '',
        input.text.trim() || (!translatedSkills ? `附件（${attachments?.map((item) => item.name).join('、') ?? ''}）` : ''),
      ]
        .filter(Boolean)
        .join('；')
      const replyText = `已使用 ${modelCheck.modelId} 处理你的请求：${displayInput}`
      const partialDelta = replyText.slice(0, Math.max(1, Math.floor(replyText.length / 2)))
      const remainingDelta = replyText.slice(partialDelta.length)
      const nextContext = buildPostReplyContextUsage(scenario, targetModel, 28_500, '对话历史')

      const step1 = (): void => {
        if (!isStillActive()) return
        if (nextTurnFailure) {
          const turnErr = nextTurnFailure
          nextTurnFailure = null
          clearHandle(handle)
          const failAt = nowIso()
          const failMsg: ChatMessageRecord = {
            messageId: `msg-turn-fail-r${rev}-${sequence}`,
            turnId,
            role: 'system',
            content: turnErr.customerMessage,
            createdAt: failAt,
            status: 'failed',
            hasProgress: false,
            failure: turnErr,
          }
          seededTurnFileChanges.delete(entry.detail.conversationId)
          entry.detail = {
            ...entry.detail,
            runState: 'failed',
            activeTurnId: null,
            lastStopHasProgress: false,
            updatedAt: failAt,
            messages: [...entry.detail.messages, failMsg],
          }
          emitSequence(rev, [
            {
              event: {
                type: 'turn-failed',
                sessionRevision: rev,
                conversationId: entry.detail.conversationId,
                turnId,
                error: turnErr,
                hasProgress: false,
              },
              stillValid: isSameScope,
            },
            {
              event: {
                type: 'conversation-updated',
                sessionRevision: rev,
                conversation: toSummary(entry.detail),
              },
              stillValid: isSameScope,
            },
          ])
          return
        }
        if (modelCheck.reasoningEffort) {
          handle.emittedProgress = true
          emit({
            type: 'reasoning-delta',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId,
            messageId: reasoningId,
            delta: `思考强度(${modelCheck.reasoningEffort})分析中...`,
          })
          if (!isStillActive()) return
        }
        handle.emittedProgress = true
        const streamingMessage: ChatMessageRecord = {
          messageId: assistantId,
          turnId,
          role: 'assistant',
          content: partialDelta,
          createdAt: nowIso(),
          status: 'streaming',
        }
        entry.detail = {
          ...entry.detail,
          updatedAt: nowIso(),
          messages: [...entry.detail.messages, streamingMessage],
        }
        emit({
          type: 'message-delta',
          sessionRevision: rev,
          conversationId: entry.detail.conversationId,
          turnId,
          messageId: assistantId,
          delta: partialDelta,
        })
        if (!isStillActive()) return
      }

      const step2 = (): void => {
        if (!isStillActive()) return
        if (remainingDelta) {
          const deltaAt = nowIso()
          const hasStreaming = entry.detail.messages.some((m) => m.messageId === assistantId)
          entry.detail = {
            ...entry.detail,
            updatedAt: deltaAt,
            messages: hasStreaming
              ? entry.detail.messages.map((m) =>
                  m.messageId === assistantId ? { ...m, content: replyText, status: 'streaming' as const } : m,
                )
              : [
                  ...entry.detail.messages,
                  {
                    messageId: assistantId,
                    turnId,
                    role: 'assistant',
                    content: replyText,
                    createdAt: deltaAt,
                    status: 'streaming',
                  },
                ],
          }
          emit({
            type: 'message-delta',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId,
            messageId: assistantId,
            delta: remainingDelta,
          })
          if (!isStillActive()) return
        }
        clearHandle(handle)
        const doneAt = nowIso()
        const assistantMessage: ChatMessageRecord = {
          messageId: assistantId,
          turnId,
          role: 'assistant',
          content: replyText,
          createdAt: doneAt,
          status: 'completed',
        }
        if (hasCompletedChatAnswer(assistantMessage)) recordAnswer(entry, doneAt)
        const withoutStreaming = entry.detail.messages.filter((m) => m.messageId !== assistantId)
        const modelUnchanged = entry.detail.modelId === modelCheck.modelId
        const finalContext = modelUnchanged ? nextContext : entry.detail.contextUsage
        seededTurnFileChanges.delete(entry.detail.conversationId)
        entry.detail = {
          ...entry.detail,
          runState: 'idle',
          activeTurnId: null,
          contextUsage: finalContext,
          updatedAt: doneAt,
          lastMessagePreview: mockPreview(assistantMessage.content),
          messages: [...withoutStreaming, assistantMessage],
        }
        emitSequence(rev, [
          ...(modelUnchanged
            ? [
                {
                  event: {
                    type: 'context-usage-updated' as const,
                    sessionRevision: rev,
                    conversationId: entry.detail.conversationId,
                    contextUsage: finalContext,
                  },
                },
              ]
            : []),
          {
            event: {
              type: 'turn-completed',
              sessionRevision: rev,
              conversationId: entry.detail.conversationId,
              turnId,
              message: assistantMessage,
              contextUsage: finalContext,
            },
            stillValid: isSameScope,
          },
          {
            event: {
              type: 'conversation-updated',
              sessionRevision: rev,
              conversation: toSummary(entry.detail),
            },
            stillValid: isSameScope,
          },
        ])
      }

      handle.steps.push(step1, step2)
      handle.scheduled = true
      const delayMs = reader.getTurnStepDelayMs ? Math.max(1, reader.getTurnStepDelayMs()) : 20
      handle.timers.push(
        setTimeout(() => {
          if (handle.cancelled || activeTurns.get(entry.detail.conversationId) !== handle) return
          handle.steps.shift()?.()
        }, delayMs),
      )
      handle.timers.push(
        setTimeout(() => {
          if (handle.cancelled || activeTurns.get(entry.detail.conversationId) !== handle) return
          handle.steps.shift()?.()
        }, delayMs * 2),
      )

      return uiOk<ChatSendMessageResult>({
        accepted: true,
        conversationId: entry.detail.conversationId,
        turnId,
        userMessageId,
      })
    },

    async stopTurn(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      const activeTurnId = entry.detail.activeTurnId
      const stoppable =
        activeTurnId !== null &&
        (entry.detail.runState === 'running' || entry.detail.runState === 'awaiting-answer' || entry.detail.runState === 'stopping')

      if (!stoppable) {
        return uiErr('TURN_NOT_RUNNING', '当前对话没有正在进行的回答。')
      }
      if (input.turnId !== undefined && input.turnId !== activeTurnId) {
        return uiErr('TURN_MISMATCH', '指定的回答轮次与当前进行中的轮次不一致，无法停止。')
      }

      const handle = activeTurns.get(entry.detail.conversationId)
      if (handle) {
        handle.cancelled = true
        clearHandle(handle)
      }

      if (entry.detail.pendingRequest) {
        retiredRequests.set(entry.detail.pendingRequest.requestId, entry.detail.pendingRequest.sessionRevision)
      }

      const hasProgress = computeTurnHasProgress(entry.detail, activeTurnId, 'user-stopped', handle)
      const turnFileChanges = seededTurnFileChanges.get(entry.detail.conversationId)
      if (turnFileChanges) {
        seededTurnFileChanges.delete(entry.detail.conversationId)
      }
      const attachedFileChanges = turnFileChanges
        ? { ...turnFileChanges, turnId: activeTurnId }
        : undefined

      let partialMessageId: string | undefined
      let stoppedMessageMarked = false
      const updatedMessages = entry.detail.messages.map((message) => {
        if (message.turnId === activeTurnId && message.status === 'streaming') {
          partialMessageId = message.messageId
          stoppedMessageMarked = true
          return {
            ...message,
            status: 'stopped' as const,
            stopReason: 'user-stopped' as const,
            hasProgress,
            ...(attachedFileChanges ? { fileChanges: attachedFileChanges } : {}),
          }
        }
        return message
      })
      const finalMessages =
        attachedFileChanges && !stoppedMessageMarked
          ? [
              ...updatedMessages,
              {
                messageId: `msg-stop-files-r${lease.sessionRevision}-${++sequence}`,
                turnId: activeTurnId,
                role: 'assistant' as const,
                content: '',
                createdAt: nowIso(),
                status: 'stopped' as const,
                stopReason: 'user-stopped' as const,
                hasProgress,
                fileChanges: attachedFileChanges,
              },
            ]
          : updatedMessages

      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        activeTurnId: null,
        hasPendingRequest: false,
        pendingRequest: null,
        lastStopReason: 'user-stopped',
        lastStopHasProgress: hasProgress,
        updatedAt: nowIso(),
        messages: finalMessages,
      }

      const rev = lease.sessionRevision
      emitSequence(rev, [
        {
          event: {
            type: 'turn-stopped',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId: activeTurnId,
            ...(partialMessageId ? { partialMessageId } : {}),
            reason: 'user-stopped',
            ...(attachedFileChanges ? { fileChanges: attachedFileChanges } : {}),
            hasProgress,
          },
        },
        {
          event: {
            type: 'conversation-updated',
            sessionRevision: rev,
            conversation: toSummary(entry.detail),
          },
          stillValid: () =>
            currentRevision() === rev &&
            requireAuthenticated()?.userId === lease.userId &&
            conversations.get(entry.detail.conversationId) === entry,
        },
      ])
      return uiOk<ChatStopTurnResult>({
        conversationId: entry.detail.conversationId,
        stoppedTurnId: activeTurnId,
        runState: 'idle',
      })
    },

    async respondInteractiveRequest(input: ChatInteractiveResponseInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (input.sessionRevision !== undefined && input.sessionRevision !== lease.sessionRevision) {
        return uiErr('ACCOUNT_SWITCHED', '账号会话已切换，原待确认事项已失效。')
      }
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      const pending = entry.detail.pendingRequest

      const retiredRev = retiredRequests.get(input.requestId)
      if (retiredRev !== undefined && retiredRev !== lease.sessionRevision) {
        return uiErr('ACCOUNT_SWITCHED', '账号会话已切换，原待确认事项已失效。')
      }
      if (
        !pending ||
        pending.requestId !== input.requestId ||
        pending.sessionRevision !== lease.sessionRevision ||
        entry.detail.activeTurnId !== pending.turnId ||
        entry.detail.runState !== 'awaiting-answer'
      ) {
        return uiErr('INTERACTIVE_REQUEST_EXPIRED', '该确认请求已过期或已被处理。')
      }

      if (input.kind === 'permission') {
        if (pending.kind !== 'permission') {
          return uiErr('INTERACTIVE_REQUEST_EXPIRED', '请求类型不匹配。')
        }
        if (input.decision !== 'allow-once' && input.decision !== 'allow-always' && input.decision !== 'deny') {
          return uiErr('INVALID_INPUT', '无效的权限确认选项。')
        }
        if (input.decision !== 'deny') {
          const approval = (pending as { readonly approval?: ChatApprovalDetails }).approval
          if (!approval || approval.complete !== true) {
            return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前操作审批信息不完整，为保障安全不允许批准，仅可选择拒绝。')
          }
          if ((approval.kind === 'delete-file' || approval.kind === 'edit-file') && approval.files.length === 0) {
            return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前文件操作缺少涉事文件清单，为保障安全不允许批准，仅可选择拒绝。')
          }
          if (approval.kind === 'ambiguous-delete' && approval.files.length === 0 && !approval.command?.trim()) {
            return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前删除操作既缺少文件清单又缺少完整命令，不允许批准，仅可选择拒绝。')
          }
          if (approval.kind === 'network' && !approval.networkHost?.trim()) {
            return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前联网请求未提供目标主机名，为保障安全不允许批准，仅可选择拒绝。')
          }
        }
        if (input.decision === 'allow-always' && !pending.allowAlwaysSupported) {
          return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前操作不支持“始终允许”，请选择单次允许或拒绝。')
        }
      } else if (input.kind === 'question') {
        if (pending.kind !== 'question') {
          return uiErr('INTERACTIVE_REQUEST_EXPIRED', '请求类型不匹配。')
        }
        const validationError = validateQuestionAnswers(pending, {
          answers: input.answers,
          ...(input.unanswered !== undefined ? { unanswered: input.unanswered } : {}),
          ...(input.freeTextAnswers !== undefined ? { freeTextAnswers: input.freeTextAnswers } : {}),
        })
        if (validationError) {
          return uiErr('INVALID_INPUT', validationError)
        }
      } else if (input.kind === 'plan') {
        if (pending.kind !== 'plan') {
          return uiErr('INTERACTIVE_REQUEST_EXPIRED', '请求类型不匹配。')
        }
        if (!CHAT_PLAN_DECISIONS.includes(input.decision as ChatPlanDecision)) {
          return uiErr('INVALID_INPUT', '计划确认选择无效，仅支持继续完善或开始执行。')
        }
      } else {
        return uiErr('INVALID_INPUT', '不支持的交互响应类型。')
      }

      retiredRequests.set(pending.requestId, pending.sessionRevision)
      sequence += 1
      const rev = lease.sessionRevision
      const timestamp = nowIso()
      const turnId = pending.turnId
      const isSameScope = (): boolean =>
        currentRevision() === rev &&
        requireAuthenticated()?.userId === lease.userId &&
        conversations.get(entry.detail.conversationId) === entry

      if (input.kind === 'plan' && pending.kind === 'plan' && input.decision === 'continue-refining') {
        const existingAssistant = [...entry.detail.messages]
          .reverse()
          .find((m) => m.turnId === turnId && m.role === 'assistant')
        const updatedMessages = existingAssistant
          ? entry.detail.messages.map((m) =>
              m.messageId === existingAssistant.messageId ? { ...m, status: 'completed' as const } : m,
            )
          : entry.detail.messages
        const completedPlanMessage: ChatMessageRecord = existingAssistant
          ? { ...existingAssistant, status: 'completed' }
          : {
              messageId: `msg-plan-r${rev}-${sequence}`,
              turnId,
              role: 'assistant',
              content: pending.planMarkdown,
              createdAt: timestamp,
              status: 'completed',
            }
        if (hasCompletedChatAnswer(completedPlanMessage)) recordAnswer(entry, timestamp)
        seededTurnFileChanges.delete(entry.detail.conversationId)
        entry.detail = {
          ...entry.detail,
          runState: 'idle',
          activeTurnId: null,
          hasPendingRequest: false,
          pendingRequest: null,
          updatedAt: timestamp,
          lastMessagePreview: mockPreview(completedPlanMessage.content),
          messages: existingAssistant ? updatedMessages : [...updatedMessages, completedPlanMessage],
        }
        emitSequence(rev, [
          {
            event: {
              type: 'interactive-request-resolved',
              sessionRevision: rev,
              conversationId: entry.detail.conversationId,
              requestId: input.requestId,
            },
          },
          {
            event: {
              type: 'turn-completed',
              sessionRevision: rev,
              conversationId: entry.detail.conversationId,
              turnId,
              message: completedPlanMessage,
              contextUsage: entry.detail.contextUsage,
            },
            stillValid: isSameScope,
          },
          {
            event: {
              type: 'conversation-updated',
              sessionRevision: rev,
              conversation: toSummary(entry.detail),
            },
            stillValid: isSameScope,
          },
        ])
        return uiOk<ChatInteractiveResponseResult>({
          conversationId: entry.detail.conversationId,
          requestId: input.requestId,
          accepted: true,
          runState: 'idle',
        })
      }

      // 若题目带遮罩私密输入标记，仅记录固定确认文案，绝不将自由输入内容写入对话记录或事件。
      const allQuestionsUnanswered =
        input.kind === 'question'
        && (Boolean(input.unanswered)
          || (!Object.values(input.answers).some((selection) => selection.length > 0)
            && !Object.values(input.freeTextAnswers ?? {}).some((text) => text.trim().length > 0)))
      const replyText =
        input.kind === 'permission'
          ? input.decision === 'deny'
            ? '已按你的要求取消该操作。'
            : '已获得你的授权，操作执行完成。'
          : input.kind === 'plan'
            ? '已按既定计划开始执行并完成本轮处理。'
            : allQuestionsUnanswered
              ? '已按未回答跳过该问题，将继续后续步骤。'
              : '已收到你的选择，将继续执行后续步骤。'
      const assistantMessage: ChatMessageRecord = {
        messageId: `msg-resolved-r${rev}-${sequence}`,
        turnId,
        role: 'assistant',
        content: replyText,
        createdAt: timestamp,
        status: 'completed',
      }

      if (hasCompletedChatAnswer(assistantMessage)) recordAnswer(entry, timestamp)
      const prevCtx = entry.detail.contextUsage
      const contextChanged = prevCtx.status === 'unknown' && prevCtx.reason === 'before-first-reply'
      const targetProvider = findProvider(entry.detail.providerId)
      const targetModel = targetProvider?.models.find((m) => m.id === entry.detail.modelId) ?? null
      const nextContextUsage = contextChanged
        ? buildPostReplyContextUsage(reader.getScenario(), targetModel, 16_200, '对话正文')
        : prevCtx

      seededTurnFileChanges.delete(entry.detail.conversationId)
      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        activeTurnId: null,
        hasPendingRequest: false,
        pendingRequest: null,
        contextUsage: nextContextUsage,
        updatedAt: timestamp,
        lastMessagePreview: mockPreview(assistantMessage.content),
        messages: [...entry.detail.messages, assistantMessage],
      }

      emitSequence(rev, [
        {
          event: {
            type: 'interactive-request-resolved',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            requestId: input.requestId,
          },
        },
        ...(contextChanged
          ? [
              {
                event: {
                  type: 'context-usage-updated' as const,
                  sessionRevision: rev,
                  conversationId: entry.detail.conversationId,
                  contextUsage: nextContextUsage,
                },
                stillValid: isSameScope,
              },
            ]
          : []),
        {
          event: {
            type: 'turn-completed',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId,
            message: assistantMessage,
            contextUsage: nextContextUsage,
          },
          stillValid: isSameScope,
        },
        {
          event: {
            type: 'conversation-updated',
            sessionRevision: rev,
            conversation: toSummary(entry.detail),
          },
          stillValid: isSameScope,
        },
      ])

      return uiOk<ChatInteractiveResponseResult>({
        conversationId: entry.detail.conversationId,
        requestId: input.requestId,
        accepted: true,
        runState: 'idle',
      })
    },

    async openInNativeApp(input: { readonly conversationId: string }) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      const provider = findProvider(entry.detail.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '当前对话工具暂不可用。')
      if (provider.availability === 'not-installed') {
        return uiOk<ChatOpenInNativeAppResult>({
          opened: false,
          reasonCode: 'NOT_INSTALLED',
          customerMessage: provider.nativeAppAccess.nativeDesktopUnavailableReason ?? '请先安装并配置该工具后，再在原生桌面端中打开。',
        })
      }
      if (!provider.nativeAppAccess.canOpenNativeDesktopApp) {
        return uiOk<ChatOpenInNativeAppResult>({
          opened: false,
          reasonCode: 'UNSUPPORTED',
          customerMessage:
            provider.nativeAppAccess.nativeDesktopUnavailableReason ?? '当前平台或该工具暂不支持从桌面端直接打开该对话。',
        })
      }
      return uiOk<ChatOpenInNativeAppResult>({
        opened: true,
        target: 'native-desktop-app',
        nativeSessionRef: entry.detail.conversationId,
      })
    },

    async forkConversationToCli(input: { readonly conversationId: string; readonly replacementId?: string }) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if ('replacementId' in input) return uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到新的项目文件夹，请重新选择。')
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      const provider = findProvider(entry.detail.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '当前对话工具暂不可用。')
      if (provider.availability === 'not-installed') {
        return uiOk<ChatForkToCliResult>({
          forked: false,
          reasonCode: 'NOT_INSTALLED',
          customerMessage: provider.nativeAppAccess.forkToCliUnavailableReason ?? '请先安装并配置该工具后再复制到命令行继续。',
        })
      }
      if (!provider.nativeAppAccess.canForkToCli) {
        return uiOk<ChatForkToCliResult>({
          forked: false,
          reasonCode: 'UNSUPPORTED',
          customerMessage:
            provider.nativeAppAccess.forkToCliUnavailableReason ?? '当前工具暂不支持复制到命令行中继续对话。',
        })
      }
      forkSequence += 1
      return uiOk<ChatForkToCliResult>({
        forked: true,
        forkedSessionRef: `${provider.id}-fork-${entry.detail.conversationId}-${forkSequence}`,
        originalConversationId: entry.detail.conversationId,
        originalUnchanged: true,
        note: '已在命令行中复制一份继续对话，原星芒对话记录与配置保持不变。',
      })
    },

    async compactContext(input: ChatCompactContextInput): Promise<UiResult<ChatCompactContextResult, ChatErrorCode>> {
      if (!input || typeof input !== 'object' || typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
        return uiErr('INVALID_INPUT', '请指定要压缩上下文的对话。')
      }
      if (input.instructions !== undefined && typeof input.instructions !== 'string') {
        return uiErr('INVALID_INPUT', '压缩指令格式有误，请输入文本。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('compactContext', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('compactContext')
      if (injectedErr) return injectedErr

      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
      const provider = findProvider(entry.detail.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '当前对话工具暂不可用。')
      if (!provider.compactionSupport.supported) {
        return uiErr('COMPACTION_UNSUPPORTED', `${provider.displayName} 暂不支持手动压缩上下文。`)
      }
      const trimmedInstructions = typeof input.instructions === 'string' ? input.instructions.trim() : ''
      if (trimmedInstructions.length > 0 && !provider.compactionSupport.supportsCustomInstructions) {
        return uiErr(
          'COMPACTION_INSTRUCTIONS_UNSUPPORTED',
          `${provider.displayName} 暂不支持在压缩上下文时附带自定义指令，请清空指令后再试。`,
        )
      }
      if (
        entry.detail.runState === 'running' ||
        entry.detail.runState === 'awaiting-answer' ||
        entry.detail.runState === 'stopping' ||
        entry.detail.activeTurnId !== null
      ) {
        return uiErr('TURN_ALREADY_RUNNING', '当前对话正在执行中，请等待本轮结束或停止后再压缩上下文。')
      }
      if (reader.getScenario() === 'failure') {
        return uiErr('COMPACTION_FAILED', '上下文压缩失败，请稍后重试。', { retryable: true, actionHint: 'retry' })
      }

      const prevUsage = entry.detail.contextUsage
      const tokensBefore = prevUsage.status === 'known' ? prevUsage.usedTokens : null
      const tokensAfter = tokensBefore !== null ? Math.max(800, Math.round(tokensBefore * 0.35)) : null
      const nextContextUsage: ChatContextUsage =
        prevUsage.status === 'known' && tokensAfter !== null
          ? (() => {
              const pct = Math.round((tokensAfter / prevUsage.windowTokens) * 1000) / 10
              return {
                status: 'known',
                usedTokens: tokensAfter,
                windowTokens: prevUsage.windowTokens,
                percentage: pct,
                estimated: false,
                critical: pct >= 85,
                breakdown: [{ name: '压缩后上下文摘要', tokens: tokensAfter, percentage: pct }],
              }
            })()
          : prevUsage

      sequence += 1
      const summaryMessageId = `msg-compact-r${revBefore}-${sequence}`
      const summaryTurnId = `turn-compact-r${revBefore}-${sequence}`
      const timestamp = nowIso()
      const customerMessage = trimmedInstructions
        ? `已按你的重点要求完成上下文压缩：${trimmedInstructions}`
        : '已完成历史上下文压缩，保留关键结论以便继续对话。'
      const summaryMessage: ChatMessageRecord = {
        messageId: summaryMessageId,
        turnId: summaryTurnId,
        role: 'system',
        content: customerMessage,
        createdAt: timestamp,
        status: 'completed',
      }

      entry.detail = {
        ...entry.detail,
        contextUsage: nextContextUsage,
        updatedAt: timestamp,
        messages: [...entry.detail.messages, summaryMessage],
      }

      const isSameScope = (): boolean =>
        currentRevision() === revBefore &&
        requireAuthenticated()?.userId === lease.userId &&
        conversations.get(entry.detail.conversationId) === entry

      emitSequence(revBefore, [
        {
          event: {
            type: 'context-usage-updated',
            sessionRevision: revBefore,
            conversationId: entry.detail.conversationId,
            contextUsage: nextContextUsage,
          },
          stillValid: isSameScope,
        },
        {
          event: {
            type: 'conversation-updated',
            sessionRevision: revBefore,
            conversation: toSummary(entry.detail),
          },
          stillValid: isSameScope,
        },
      ])

      return uiOk<ChatCompactContextResult>({
        conversationId: entry.detail.conversationId,
        compacted: true,
        tokensBefore,
        tokensAfter,
        contextUsage: nextContextUsage,
        summaryMessageId,
        customerMessage,
      })
    },

    async getVoiceInputState(): Promise<UiResult<ChatVoiceInputSnapshot, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('getVoiceInputState', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('getVoiceInputState')
      if (injectedErr) return injectedErr
      return uiOk(buildVoiceSnapshot())
    },

    async downloadVoiceModel(): Promise<UiResult<ChatDownloadVoiceModelResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('downloadVoiceModel', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('downloadVoiceModel')
      if (injectedErr) return injectedErr

      if (voiceState === 'downloading') {
        return uiErr('VOICE_MODEL_DOWNLOADING', '本地离线语音模型正在下载中，请等待下载完成。')
      }
      if (reader.getScenario() === 'failure' && voiceState === 'not-downloaded') {
        return uiErr('VOICE_INPUT_UNAVAILABLE', '本地离线语音模型下载失败，请检查网络后重试。', {
          retryable: true,
          actionHint: 'retry',
        })
      }
      if (voiceState !== 'not-downloaded') {
        return uiOk<ChatDownloadVoiceModelResult>({ snapshot: buildVoiceSnapshot() })
      }

      voiceState = 'downloading'
      voiceDownloadPercent = 50
      const downloadingSnapshot = buildVoiceSnapshot()
      voiceState = 'ready'
      voiceDownloadPercent = undefined
      const readySnapshot = buildVoiceSnapshot()

      emitSequence(revBefore, [
        {
          event: { type: 'voice-input-state-changed', sessionRevision: revBefore, snapshot: downloadingSnapshot },
          stillValid: () => currentRevision() === revBefore && requireAuthenticated()?.userId === lease.userId,
        },
        {
          event: { type: 'voice-input-state-changed', sessionRevision: revBefore, snapshot: readySnapshot },
          stillValid: () => currentRevision() === revBefore && requireAuthenticated()?.userId === lease.userId,
        },
      ])

      return uiOk<ChatDownloadVoiceModelResult>({ snapshot: readySnapshot })
    },

    async cancelVoiceModelDownload(): Promise<UiResult<ChatCancelVoiceModelDownloadResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('cancelVoiceModelDownload', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('cancelVoiceModelDownload')
      if (injectedErr) return injectedErr

      if (voiceState !== 'downloading') {
        return uiOk<ChatCancelVoiceModelDownloadResult>({
          cancelled: false,
          snapshot: buildVoiceSnapshot(),
        })
      }

      voiceState = 'not-downloaded'
      voiceDownloadPercent = undefined
      const snapshot = buildVoiceSnapshot()
      emitSequence(revBefore, [
        {
          event: { type: 'voice-input-state-changed', sessionRevision: revBefore, snapshot },
          stillValid: () => currentRevision() === revBefore && requireAuthenticated()?.userId === lease.userId,
        },
      ])
      return uiOk<ChatCancelVoiceModelDownloadResult>({
        cancelled: true,
        snapshot,
      })
    },

    async openSystemMicrophoneSettings(): Promise<UiResult<ChatOpenSystemMicrophoneSettingsResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('openSystemMicrophoneSettings', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('openSystemMicrophoneSettings')
      if (injectedErr) return injectedErr

      if (reader.getScenario() === 'failure') {
        return uiErr('VOICE_INPUT_UNAVAILABLE', '无法打开系统麦克风权限设置，请手动前往系统隐私与安全设置中开启。', {
          retryable: true,
          actionHint: 'retry',
        })
      }
      const platform = reader.getPlatform()
      const customerMessage =
        platform === 'linux'
          ? '已尝试打开系统音频与麦克风权限设置；如桌面环境未自动跳转，请在系统隐私或音频设置中允许麦克风访问。'
          : '已打开系统麦克风权限设置，请在系统设置中允许星芒访问麦克风后再试。'
      return uiOk<ChatOpenSystemMicrophoneSettingsResult>({
        opened: true,
        platform,
        customerMessage,
      })
    },

    async startVoiceInput(input?: ChatStartVoiceInputInput): Promise<UiResult<ChatStartVoiceInputResult, ChatErrorCode>> {
      if (input !== undefined && (input === null || typeof input !== 'object')) {
        return uiErr('INVALID_INPUT', '语音输入参数格式有误。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      if (input?.conversationId !== undefined) {
        if (typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
          return uiErr('INVALID_INPUT', '指定的对话标识无效。')
        }
        const lookup = resolveOwnedConversation(input.conversationId, lease)
        if (!lookup.ok) return lookup.error
      }
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('startVoiceInput', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('startVoiceInput')
      if (injectedErr) return injectedErr

      if (voiceState === 'not-downloaded') {
        return uiErr('VOICE_MODEL_NOT_DOWNLOADED', '本地离线语音模型尚未下载，请先下载模型后再开始语音输入。')
      }
      if (voiceState === 'downloading') {
        return uiErr('VOICE_MODEL_DOWNLOADING', '语音模型正在下载中，请稍候完成后再试。')
      }
      if (voiceState === 'no-microphone-permission') {
        return uiErr('MICROPHONE_PERMISSION_DENIED', '未获得麦克风访问权限，请先开启权限后再使用语音输入。')
      }
      if (voiceState === 'listening') {
        return uiErr('VOICE_ALREADY_LISTENING', '当前已在语音输入中，请先结束本轮听写。')
      }
      if (reader.getScenario() === 'failure') {
        return uiErr('VOICE_INPUT_UNAVAILABLE', '当前无法启动语音输入，请稍后重试。', {
          retryable: true,
          actionHint: 'retry',
        })
      }

      voiceState = 'listening'
      voiceListeningRevision = revBefore
      voicePartialTranscript = voiceSimulatedTranscript
      const snapshot = buildVoiceSnapshot()

      emitSequence(revBefore, [
        {
          event: { type: 'voice-input-state-changed', sessionRevision: revBefore, snapshot },
          stillValid: () => currentRevision() === revBefore && requireAuthenticated()?.userId === lease.userId,
        },
        {
          event: {
            type: 'voice-input-transcript',
            sessionRevision: revBefore,
            text: voicePartialTranscript,
            final: false,
          },
          stillValid: () => currentRevision() === revBefore && requireAuthenticated()?.userId === lease.userId,
        },
      ])

      return uiOk<ChatStartVoiceInputResult>({ snapshot })
    },

    async stopVoiceInput(input?: ChatStopVoiceInputInput): Promise<UiResult<ChatStopVoiceInputResult, ChatErrorCode>> {
      if (input !== undefined && (input === null || typeof input !== 'object')) {
        return uiErr('INVALID_INPUT', '停止语音输入参数格式有误。')
      }
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const revBefore = lease.sessionRevision
      const gateErr = await passAsyncGate('stopVoiceInput', revBefore, lease.userId)
      if (gateErr) return gateErr
      const injectedErr = takeNextFailure('stopVoiceInput')
      if (injectedErr) return injectedErr

      if (voiceState !== 'listening') {
        return uiErr('VOICE_NOT_LISTENING', '当前未在进行语音输入。')
      }
      const cancelled = Boolean(input?.cancel)
      const transcript = cancelled ? '' : voicePartialTranscript || voiceSimulatedTranscript
      voiceState = 'ready'
      voicePartialTranscript = ''
      voiceListeningRevision = null
      const snapshot = buildVoiceSnapshot()

      const isSameScope = (): boolean => currentRevision() === revBefore && requireAuthenticated()?.userId === lease.userId
      emitSequence(revBefore, [
        ...(!cancelled
          ? [
              {
                event: {
                  type: 'voice-input-transcript' as const,
                  sessionRevision: revBefore,
                  text: transcript,
                  final: true,
                },
                stillValid: isSameScope,
              },
            ]
          : []),
        {
          event: { type: 'voice-input-state-changed', sessionRevision: revBefore, snapshot },
          stillValid: isSameScope,
        },
      ])

      return uiOk<ChatStopVoiceInputResult>({
        snapshot,
        transcript,
        cancelled,
      })
    },

    subscribe(listener): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  function resetStateForStateChangeImpl(): void {
    seedScenarioRecords(false, currentRevision())
  }

  function broadcastProvidersChangedImpl(lease: UiAccountLease | null, targetRevision: number): void {
    if (currentRevision() !== targetRevision) return
    emit({
      type: 'providers-changed',
      sessionRevision: targetRevision,
      snapshot: buildCatalogSnapshot(lease, false),
    })
  }

  function resetStateForAccountSwitchImpl(previousRevision: number): void {
    if (voiceState === 'listening') {
      voiceState = 'ready'
      voicePartialTranscript = ''
      voiceListeningRevision = null
    }
    seedScenarioRecords(false, previousRevision)
  }

  function broadcastAccountResetImpl(lease: UiAccountLease | null, targetRevision: number): void {
    if (currentRevision() !== targetRevision) return
    emitSequence(targetRevision, [
      {
        event: { type: 'account-scope-reset', sessionRevision: targetRevision, lease },
      },
      {
        event: {
          type: 'providers-changed',
          sessionRevision: targetRevision,
          snapshot: buildCatalogSnapshot(lease, false),
        },
      },
    ])
  }

  return {
    service,
    getProvidersSnapshot(includeUnverified = true) {
      return currentCatalog(includeUnverified)
    },
    resolveStagedAttachmentInputs(attachmentIds) {
      const lease = requireAuthenticated()
      if (!lease) return []
      const ownerSlot = accountSlot(lease)
      const collected: ChatMessageAttachmentInput[] = []
      for (const id of attachmentIds) {
        const staged = stagedAttachments.get(id)
        if (staged && staged.ownerSlot === ownerSlot) {
          collected.push({ ...staged.ref })
        }
      }
      return collected
    },
    inspectStagedAttachmentsStrict(attachmentIds) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const res = inspectStagedAttachments(lease, null, attachmentIds)
      if (!res.ok) return res.error
      return uiOk(res.items)
    },
    hasStagedFolder(folderId) {
      const lease = requireAuthenticated()
      if (!lease) return false
      const staged = stagedFolders.get(folderId)
      return Boolean(staged && staged.ownerSlot === accountSlot(lease))
    },
    simulateProjectFolderRemoval(folderId) {
      const lease = requireAuthenticated()
      if (lease && selectedFolder(lease, folderId)) stagedFolders.delete(folderId)
    },
    hasValidProjectFolder(folderId) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const cleanFolderId = typeof folderId === 'string' ? folderId.trim() : ''
      if (!cleanFolderId) {
        return uiErr('INVALID_INPUT', '所选项目文件夹标识无效，请重新选择文件夹。')
      }
      if (retiredFolders.has(cleanFolderId)) {
        return uiErr('ACCOUNT_SWITCHED', '当前账号会话状态已变更，原项目文件夹选择已失效。', { actionHint: 'none' })
      }
      if (cleanFolderId === DEFAULT_PROJECT_FOLDER.folderId) {
        return uiOk(true)
      }
      const staged = stagedFolders.get(cleanFolderId)
      if (!staged) {
        return uiErr('INVALID_INPUT', '指定的项目文件夹已失效或不存在，请重新选择文件夹后再发送。')
      }
      if (staged.ownerSlot !== accountSlot(lease)) {
        return uiErr('ACCOUNT_SWITCHED', '该项目文件夹选择属于其他账号会话，当前账号无权使用。', { actionHint: 'none' })
      }
      return uiOk(true)
    },
    getEffectiveOptionsSnapshot(providerId) {
      const lease = requireAuthenticated()
      if (!lease) return null
      const provider = findProvider(providerId)
      if (!provider) return null
      const defaults = resolveProviderDefaults(lease, provider)
      return {
        modelId: defaults.modelId,
        reasoningEffort: defaults.reasoningEffort,
        permissionMode: defaults.permissionMode,
        interactionMode: defaults.interactionMode,
        fastMode: defaults.fastMode,
      }
    },
    syncDefaultProviderFromFirstRun(providerId) {
      const lease = requireAuthenticated()
      if (!lease) return
      const provider = findProvider(providerId)
      if (!provider || provider.availability === 'unavailable' || provider.availability === 'unsupported-on-platform') {
        return
      }
      savedDefaultProvider.set(accountSlot(lease), { providerId: provider.id, updatedAt: nowIso() })
    },
    discardEmptyConversation(conversationId) {
      const entry = conversations.get(conversationId)
      if (entry && entry.detail.messages.length === 0 && entry.detail.activeTurnId === null) {
        conversations.delete(conversationId)
      }
    },
    resetStateForStateChange: resetStateForStateChangeImpl,
    broadcastProvidersChanged: broadcastProvidersChangedImpl,
    resetStateForAccountSwitch: resetStateForAccountSwitchImpl,
    broadcastAccountReset: broadcastAccountResetImpl,
    resetForStateChange() {
      const targetRev = currentRevision()
      const targetLease = reader.getLease()
      resetStateForStateChangeImpl()
      broadcastProvidersChangedImpl(targetLease, targetRev)
    },
    refreshCatalog() {
      const lease = reader.getLease()
      const rev = currentRevision()
      emit({
        type: 'providers-changed',
        sessionRevision: rev,
        snapshot: buildCatalogSnapshot(lease, false),
      })
    },
    refreshCatalogWithDefault() {
      const lease = reader.getLease()
      const rev = currentRevision()
      if (lease) {
        const all = currentCatalog(true)
        const visible = all.filter((p) => p.homepageFeatured)
        emitSequence(rev, [
          {
            event: {
              type: 'default-provider-changed',
              sessionRevision: rev,
              snapshot: resolveDefaultProviderState(lease, all, visible),
            },
          },
          {
            event: {
              type: 'providers-changed',
              sessionRevision: rev,
              snapshot: buildCatalogSnapshot(lease, false),
            },
          },
        ])
        return
      }
      emit({
        type: 'providers-changed',
        sessionRevision: rev,
        snapshot: buildCatalogSnapshot(lease, false),
      })
    },
    emitAccountReset(lease) {
      const targetRev = currentRevision()
      const prevRev = lease ? Math.max(1, lease.sessionRevision - 1) : targetRev
      resetStateForAccountSwitchImpl(prevRev)
      broadcastAccountResetImpl(lease, targetRev)
    },
    setVoiceInputState(state, options) {
      if (!CHAT_VOICE_INPUT_STATES.includes(state)) {
        throw new Error(`Invalid voice state: ${String(state)}`)
      }
      voiceState = state
      voiceDownloadPercent = state === 'downloading' ? (options?.downloadProgressPercent ?? 45) : undefined
      voicePartialTranscript = state === 'listening' ? (options?.partialTranscript ?? '') : ''
      voiceListeningRevision = state === 'listening' ? currentRevision() : null
      if (options?.modelSizeBytes !== undefined) {
        voiceModelSizeBytes = options.modelSizeBytes
      }
      if (options?.modelSizeLabel !== undefined) {
        voiceModelSizeLabel = options.modelSizeLabel
      }
    },
    setVoiceSimulatedTranscript(text) {
      voiceSimulatedTranscript = text
    },
    setAsyncGate(hook) {
      asyncGate = hook
    },
    setNextFailure(operation, error) {
      if (error === null) {
        nextFailures.delete(operation)
      } else {
        nextFailures.set(operation, error)
      }
    },
    setNextTurnFailure(error) {
      nextTurnFailure = error
    },
    injectPendingRequest(conversationId, request) {
      const entry = conversations.get(conversationId)
      if (!entry) return
      const existingHandle = activeTurns.get(conversationId)
      if (existingHandle) {
        clearHandle(existingHandle)
      }
      const normalizedRequest =
        request.kind === 'permission' && (request as { readonly approval?: ChatApprovalDetails }).approval
          ? {
              ...request,
              approval: {
                ...request.approval,
                files: request.approval.files.map((fileItem) => {
                  if (typeof fileItem.previewDiff !== 'string') return fileItem
                  const truncated = buildTruncatedDiffResult(fileItem.previewDiff)
                  return {
                    ...fileItem,
                    previewDiff: truncated.text,
                    previewDiffTruncated: fileItem.previewDiffTruncated === true || truncated.truncated,
                  }
                }),
              },
            }
          : request
      entry.detail = {
        ...entry.detail,
        runState: 'awaiting-answer',
        activeTurnId: request.turnId,
        hasPendingRequest: true,
        pendingRequest: normalizedRequest,
        updatedAt: nowIso(),
      }
    },
    seedMessagesAndFileChanges(conversationId, messages, fileDiffs) {
      const entry = conversations.get(conversationId)
      if (!entry) return
      entry.detail = {
        ...entry.detail,
        messages: [...messages],
        updatedAt: nowIso(),
      }
      indexSeedMessages(entry)
      if (fileDiffs) {
        const diffMap = new Map<string, SeededFileDiffEntry>()
        for (const [changeId, val] of Object.entries(fileDiffs)) {
          diffMap.set(changeId, val)
        }
        seededFileDiffs.set(conversationId, diffMap)
      }
    },
    setTurnFileChanges(conversationId, fileChanges) {
      if (fileChanges === null) {
        seededTurnFileChanges.delete(conversationId)
      } else {
        seededTurnFileChanges.set(conversationId, fileChanges)
      }
    },
    simulateTurnInterruption(conversationId, reason, error, options) {
      const entry = conversations.get(conversationId)
      if (!entry) return
      const rev = currentRevision()
      const handle = activeTurns.get(conversationId)
      const turnId = handle?.turnId ?? entry.detail.activeTurnId ?? `turn-interrupt-r${rev}-${++sequence}`
      const computedProgress = computeTurnHasProgress(entry.detail, turnId, reason, handle)
      const hasProgress = reason === 'app-restarted' ? true : (options?.hasProgress ?? computedProgress)
      const attachedFileChanges = options?.fileChanges
      if (handle) {
        clearHandle(handle)
      }
      if (entry.detail.pendingRequest) {
        retiredRequests.set(entry.detail.pendingRequest.requestId, entry.detail.pendingRequest.sessionRevision)
      }
      const timestamp = nowIso()
      const isFailure = Boolean(error)
      let attachedToMessage = false
      const updatedMessages = entry.detail.messages.map((msg) => {
        if (msg.turnId === turnId && msg.status === 'streaming') {
          attachedToMessage = true
          return {
            ...msg,
            status: (isFailure ? 'failed' : 'stopped') as 'failed' | 'stopped',
            stopReason: reason,
            hasProgress,
            ...(attachedFileChanges ? { fileChanges: attachedFileChanges } : {}),
          }
        }
        return msg
      })
      const extraMessages = error
        ? [
            ...updatedMessages,
            {
              messageId: `msg-interrupt-r${rev}-${++sequence}`,
              turnId,
              role: 'system' as const,
              content: error.customerMessage,
              createdAt: timestamp,
              status: 'failed' as const,
              stopReason: reason,
              hasProgress,
              ...(attachedFileChanges && !attachedToMessage ? { fileChanges: attachedFileChanges } : {}),
              failure: error,
            },
          ]
        : attachedFileChanges && !attachedToMessage
          ? [
              ...updatedMessages,
              {
                messageId: `msg-interrupt-files-r${rev}-${++sequence}`,
                turnId,
                role: 'assistant' as const,
                content: '',
                createdAt: timestamp,
                status: 'stopped' as const,
                stopReason: reason,
                hasProgress,
                fileChanges: attachedFileChanges,
              },
            ]
          : updatedMessages
      seededTurnFileChanges.delete(conversationId)
      entry.detail = {
        ...entry.detail,
        runState: isFailure ? 'failed' : 'idle',
        activeTurnId: null,
        hasPendingRequest: false,
        pendingRequest: null,
        lastStopReason: reason,
        lastStopHasProgress: hasProgress,
        updatedAt: timestamp,
        messages: extraMessages,
      }
      emitSequence(rev, [
        error
          ? {
              event: {
                type: 'turn-failed',
                sessionRevision: rev,
                conversationId,
                turnId,
                error,
                stopReason: reason,
                ...(attachedFileChanges ? { fileChanges: attachedFileChanges } : {}),
                hasProgress,
              },
            }
          : {
              event: {
                type: 'turn-stopped',
                sessionRevision: rev,
                conversationId,
                turnId,
                reason,
                ...(attachedFileChanges ? { fileChanges: attachedFileChanges } : {}),
                hasProgress,
              },
            },
        {
          event: {
            type: 'conversation-updated',
            sessionRevision: rev,
            conversation: toSummary(entry.detail),
          },
        },
      ])
    },
    async flushTurns() {
      const handles = [...activeTurns.values()]
      if (activeDispatchRevision !== null) {
        await Promise.resolve()
      }
      for (const handle of handles) {
        if (handle.cancelled || activeTurns.get(handle.conversationId) !== handle) {
          continue
        }
        if (!handle.scheduled && handle.steps.length === 0) {
          continue
        }
        while (
          !handle.cancelled &&
          activeTurns.get(handle.conversationId) === handle &&
          handle.steps.length > 0
        ) {
          const step = handle.steps.shift()
          step?.()
        }
        if (activeTurns.get(handle.conversationId) === handle && handle.scheduled) {
          clearHandle(handle)
        }
      }
    },
  }
}
