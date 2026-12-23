import type {
  ChatConversationDetail,
  ChatConversationDefaultsSnapshot,
  ChatConversationListPage,
  ChatConversationSummary,
  ChatCreateConversationInput,
  ChatDomainEvent,
  ChatDomainService,
  ChatErrorCode,
  ChatForkToCliResult,
  ChatInteractionMode,
  ChatInteractiveRequest,
  ChatInteractiveResponseInput,
  ChatInteractiveResponseResult,
  ChatMessageRecord,
  ChatMissingDefaultNotice,
  ChatModelOption,
  ChatOpenInNativeAppResult,
  ChatPermissionMode,
  ChatProviderCatalogSnapshot,
  ChatProviderOption,
  ChatProviderOptionsSnapshot,
  ChatSendMessageInput,
  ChatSendMessageResult,
  ChatStopTurnResult,
  ChatUpdateConversationOptionsInput,
  ChatUpdateDefaultsInput,
} from '../chat-contract'
import { uiErr, uiOk, type UiAccountLease, type UiPlatformId, type UiResult, type UiSiteId, type UiUnsubscribe } from '../common'

export type MockChatScenarioId =
  | 'ready'
  | 'unauthenticated'
  | 'zero-balance'
  | 'no-subscription'
  | 'unsubscribed'
  | 'stale-defaults'
  | 'tool-not-installed'
  | 'context-unknown'
  | 'awaiting-answer'
  | 'failure'

export interface MockChatStateReader {
  getScenario(): MockChatScenarioId
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getPlatform(): UiPlatformId
}

interface MutableConversationState {
  detail: ChatConversationDetail
}

interface StoredProviderDefaults {
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: string | null
  interactionMode: string | null
  updatedAt: string
}

const CONSERVATIVE_MAX_PERMISSION: ChatPermissionMode = 'ask'

function buildProviderCatalog(scenario: MockChatScenarioId, platform: UiPlatformId): readonly ChatProviderOption[] {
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

  const claudeModels: readonly ChatModelOption[] = [
    {
      id: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中', isDefault: true },
        { id: 'high', displayName: '高' },
        { id: 'max', displayName: '最高' },
      ],
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      isDefault: false,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中' },
        { id: 'high', displayName: '高', isDefault: true },
      ],
      defaultReasoningEffort: 'high',
    },
    {
      id: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      isDefault: false,
      supportsReasoningEffort: false,
    },
  ]

  const codexModels: readonly ChatModelOption[] = [
    {
      id: 'gpt-5.4',
      displayName: 'GPT-5.4',
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中', isDefault: true },
        { id: 'high', displayName: '高' },
        { id: 'xhigh', displayName: '超高' },
      ],
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'gpt-5.3-codex',
      displayName: 'GPT-5.3 Codex',
      isDefault: false,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中' },
        { id: 'high', displayName: '高', isDefault: true },
      ],
      defaultReasoningEffort: 'high',
    },
    {
      id: 'gpt-4.1-mini',
      displayName: 'GPT-4.1 Mini',
      isDefault: false,
      supportsReasoningEffort: false,
    },
  ]

  const grokModels: readonly ChatModelOption[] = [
    {
      id: 'grok-4',
      displayName: 'Grok 4',
      isDefault: true,
      supportsReasoningEffort: false,
    },
  ]

  const dshModels: readonly ChatModelOption[] = [
    {
      id: 'deepseek-chat',
      displayName: 'DeepSeek Chat',
      isDefault: true,
      supportsReasoningEffort: false,
    },
    {
      id: 'deepseek-reasoner',
      displayName: 'DeepSeek Reasoner',
      isDefault: false,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'medium', displayName: '标准' },
        { id: 'high', displayName: '深度', isDefault: true },
      ],
      defaultReasoningEffort: 'high',
    },
  ]

  const crossAccountNote = '工具自身的桌面端与命令行不区分星芒账号，切换星芒账号后原生端仍会列出本机全部记录。'

  return [
    {
      id: 'claude',
      displayName: 'Claude Code',
      homepageFeatured: true,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      models: claudeModels,
      permissionSupport: {
        supported: true,
        modes: ['ask', 'accept-edits', 'auto', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: true,
        modes: ['default', 'plan'],
        defaultMode: 'default',
      },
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
      id: 'codex',
      displayName: 'Codex',
      homepageFeatured: true,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      models: codexModels,
      permissionSupport: {
        supported: true,
        modes: ['ask', 'auto', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: true,
        modes: ['default', 'plan'],
        defaultMode: 'default',
      },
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
      id: 'grok',
      displayName: 'Grok',
      homepageFeatured: false,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      models: grokModels,
      permissionSupport: {
        supported: true,
        modes: ['ask', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: false,
      },
      nativeAppAccess: {
        storageDirectoryKind: 'source-isolated',
        nativeDesktopVisibility: 'not-visible',
        nativeCliResumeVisibility: 'unverified',
        canForkToCli: scenario !== 'tool-not-installed',
        canOpenNativeDesktopApp: false,
        nativeDesktopUnavailableReason: '当前工具仅支持在命令行中使用，无独立桌面应用。',
        ...(cliForkUnavailableReason ? { forkToCliUnavailableReason: cliForkUnavailableReason } : {}),
      },
    },
    {
      id: 'dsh',
      displayName: 'DeepSeek Harness',
      homepageFeatured: false,
      availability,
      ...(unavailableReason ? { unavailableReason } : {}),
      models: dshModels,
      permissionSupport: {
        supported: true,
        modes: ['ask', 'full-access'],
        defaultMode: 'ask',
      },
      interactionModeSupport: {
        supported: false,
      },
      nativeAppAccess: {
        storageDirectoryKind: 'source-isolated',
        nativeDesktopVisibility: 'not-visible',
        nativeCliResumeVisibility: 'unverified',
        canForkToCli: false,
        canOpenNativeDesktopApp: false,
        nativeDesktopUnavailableReason: '当前工具无独立桌面应用，请在当前界面继续对话。',
        forkToCliUnavailableReason: '当前工具暂不支持从界面复制到命令行继续对话。',
      },
    },
  ]
}

function resolveDefaultEffort(model: ChatModelOption): string | null {
  if (!model.supportsReasoningEffort) return null
  if (model.defaultReasoningEffort) return model.defaultReasoningEffort
  return model.reasoningEfforts?.[0]?.id ?? null
}

function toSummary(detail: ChatConversationDetail): ChatConversationSummary {
  const { messages: _messages, pendingRequest: _pendingRequest, ...summary } = detail
  return summary
}

function buildSeedConversations(
  scenario: MockChatScenarioId,
  lease: UiAccountLease,
  providers: readonly ChatProviderOption[],
): MutableConversationState[] {
  const claude = providers.find((p) => p.id === 'claude')!
  const codex = providers.find((p) => p.id === 'codex')!
  const owner = { siteId: lease.siteId, userId: lease.userId }
  const now = '2026-12-24T01:20:00.000Z'

  if (scenario === 'context-unknown') {
    return [
      {
        detail: {
          conversationId: 'conv-ctx-before-reply',
          owner,
          providerId: 'claude',
          title: '首条回复前（上下文未知）',
          projectLabel: 'workspace-demo',
          runState: 'running',
          modelId: 'claude-sonnet-4-6',
          reasoningEffort: 'medium',
          permissionMode: 'ask',
          interactionMode: 'default',
          contextUsage: { status: 'unknown', reason: 'before-first-reply' },
          hasPendingRequest: false,
          nativeAppAccess: claude.nativeAppAccess,
          createdAt: now,
          updatedAt: now,
          pendingRequest: null,
          messages: [
            {
              messageId: 'msg-ctx-1',
              turnId: 'turn-ctx-1',
              role: 'user',
              content: '请帮我梳理今天的工作目录结构。',
              createdAt: now,
              status: 'completed',
            },
          ],
        },
      },
      {
        detail: {
          conversationId: 'conv-ctx-window-only',
          owner,
          providerId: 'codex',
          title: '仅已知上下文窗口上限（待统计用量）',
          projectLabel: 'workspace-demo',
          runState: 'idle',
          modelId: 'gpt-5.4',
          reasoningEffort: 'medium',
          permissionMode: 'ask',
          interactionMode: 'default',
          contextUsage: { status: 'window-only', windowTokens: 200_000, reason: 'usage-unreported' },
          hasPendingRequest: false,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: now,
          updatedAt: now,
          pendingRequest: null,
          messages: [
            {
              messageId: 'msg-ctx-2',
              turnId: 'turn-ctx-2',
              role: 'assistant',
              content: '已获取上下文总容量上限，等待首轮用量统计回报。',
              createdAt: now,
              status: 'completed',
            },
          ],
        },
      },
      {
        detail: {
          conversationId: 'conv-ctx-provider-unreported',
          owner,
          providerId: 'codex',
          title: '底层未上报上下文窗口（状态未知）',
          projectLabel: null,
          runState: 'idle',
          modelId: 'gpt-5.4',
          reasoningEffort: 'medium',
          permissionMode: 'ask',
          interactionMode: 'plan',
          contextUsage: { status: 'unknown', reason: 'provider-unreported' },
          hasPendingRequest: false,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: now,
          updatedAt: now,
          pendingRequest: null,
          messages: [],
        },
      },
    ]
  }

  if (scenario === 'awaiting-answer') {
    const permissionReq: ChatInteractiveRequest = {
      kind: 'permission',
      requestId: 'req-perm-1',
      conversationId: 'conv-await-permission',
      toolName: 'Bash',
      summary: '运行本地只读状态检查命令',
      allowAlwaysSupported: false,
      createdAt: now,
    }
    const questionReq: ChatInteractiveRequest = {
      kind: 'question',
      requestId: 'req-q-1',
      conversationId: 'conv-await-question',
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
      ],
      createdAt: now,
    }
    return [
      {
        detail: {
          conversationId: 'conv-await-permission',
          owner,
          providerId: 'claude',
          title: '等待权限确认的对话',
          projectLabel: 'workspace-demo',
          runState: 'awaiting-answer',
          modelId: 'claude-sonnet-4-6',
          reasoningEffort: 'medium',
          permissionMode: 'ask',
          interactionMode: 'default',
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
          createdAt: now,
          updatedAt: now,
          pendingRequest: permissionReq,
          messages: [
            {
              messageId: 'msg-perm-1',
              turnId: 'turn-perm-1',
              role: 'user',
              content: '请帮我检查当前目录变更。',
              createdAt: now,
              status: 'completed',
            },
          ],
        },
      },
      {
        detail: {
          conversationId: 'conv-await-question',
          owner,
          providerId: 'codex',
          title: '等待用户选择的对话',
          projectLabel: null,
          runState: 'awaiting-answer',
          modelId: 'gpt-5.4',
          reasoningEffort: 'high',
          permissionMode: 'auto',
          interactionMode: 'plan',
          contextUsage: { status: 'unknown', reason: 'before-first-reply' },
          hasPendingRequest: true,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: now,
          updatedAt: now,
          pendingRequest: questionReq,
          messages: [
            {
              messageId: 'msg-q-1',
              turnId: 'turn-q-1',
              role: 'user',
              content: '协助规划下一步实施顺序。',
              createdAt: now,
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
    return [
      {
        detail: {
          conversationId: 'conv-failure-network',
          owner,
          providerId: 'claude',
          title: '最近一轮响应失败',
          projectLabel: 'workspace-demo',
          runState: 'failed',
          modelId: 'claude-sonnet-4-6',
          reasoningEffort: 'medium',
          permissionMode: 'ask',
          interactionMode: 'default',
          contextUsage: { status: 'unknown', reason: 'provider-unreported' },
          hasPendingRequest: false,
          nativeAppAccess: claude.nativeAppAccess,
          createdAt: now,
          updatedAt: now,
          pendingRequest: null,
          messages: [
            {
              messageId: 'msg-fail-1',
              turnId: 'turn-fail-1',
              role: 'user',
              content: '总结最近一次分析结果。',
              createdAt: now,
              status: 'completed',
            },
            {
              messageId: 'msg-fail-2',
              turnId: 'turn-fail-1',
              role: 'system',
              content: failedErr.customerMessage,
              createdAt: now,
              status: 'failed',
              failure: failedErr,
            },
          ],
        },
      },
      {
        detail: {
          conversationId: 'conv-failure-guard',
          owner,
          providerId: 'codex',
          title: '后台安全拦截示例对话',
          projectLabel: null,
          runState: 'idle',
          modelId: 'gpt-5.4',
          reasoningEffort: 'medium',
          permissionMode: 'ask',
          interactionMode: 'default',
          contextUsage: { status: 'unknown', reason: 'before-first-reply' },
          hasPendingRequest: false,
          nativeAppAccess: codex.nativeAppAccess,
          createdAt: now,
          updatedAt: now,
          pendingRequest: null,
          messages: [],
        },
      },
    ]
  }

  return [
    {
      detail: {
        conversationId: 'conv-ready-claude',
        owner,
        providerId: 'claude',
        title: '首页示例：梳理本周发布清单',
        projectLabel: 'workspace-demo',
        runState: 'idle',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'medium',
        permissionMode: 'ask',
        interactionMode: 'default',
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
        createdAt: now,
        updatedAt: now,
        pendingRequest: null,
        messages: [
          {
            messageId: 'msg-ready-1',
            turnId: 'turn-ready-1',
            role: 'user',
            content: '请帮我整理一份结构清晰的发布检查清单。',
            createdAt: now,
            status: 'completed',
          },
          {
            messageId: 'msg-ready-2',
            turnId: 'turn-ready-1',
            role: 'assistant',
            content: '已为你整理好检查清单，包含版本核对、配置检查与回归测试三部分。',
            createdAt: now,
            status: 'completed',
          },
        ],
      },
    },
    {
      detail: {
        conversationId: 'conv-ready-codex',
        owner,
        providerId: 'codex',
        title: '代码分析：接口契约检查',
        projectLabel: 'workspace-demo',
        runState: 'idle',
        modelId: 'gpt-5.4',
        reasoningEffort: 'medium',
        permissionMode: 'ask',
        interactionMode: 'default',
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
        createdAt: now,
        updatedAt: now,
        pendingRequest: null,
        messages: [],
      },
    },
  ]
}

export interface MockChatController {
  readonly service: ChatDomainService
  resetForStateChange(): void
  emitAccountReset(lease: UiAccountLease | null): void
}

export function createMockChatService(reader: MockChatStateReader): MockChatController {
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  let sequence = 10
  let conversations = new Map<string, MutableConversationState>()
  let savedDefaults = new Map<string, StoredProviderDefaults>()

  function emit(event: ChatDomainEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  function defaultsKey(lease: UiAccountLease, providerId: string): string {
    return `${lease.siteId}:${lease.userId}:${providerId}`
  }

  function rebuildSeedState(): void {
    const scenario = reader.getScenario()
    const lease = reader.getLease()
    const providers = buildProviderCatalog(scenario, reader.getPlatform())
    conversations = new Map()
    savedDefaults = new Map()
    if (scenario !== 'unauthenticated' && lease) {
      for (const item of buildSeedConversations(scenario, lease, providers)) {
        conversations.set(item.detail.conversationId, item)
      }
      if (scenario === 'stale-defaults') {
        savedDefaults.set(defaultsKey(lease, 'claude'), {
          modelId: 'claude-retired-legacy',
          reasoningEffort: 'retired-max',
          permissionMode: 'retired-bypass',
          interactionMode: 'retired-mode',
          updatedAt: '2026-12-23T00:00:00.000Z',
        })
      }
    }
  }

  rebuildSeedState()

  function requireAuthenticated(): UiAccountLease | null {
    const scenario = reader.getScenario()
    const lease = reader.getLease()
    if (scenario === 'unauthenticated' || !lease) return null
    return lease
  }

  function unauthenticatedErr(): UiResult<never, ChatErrorCode> {
    return uiErr('UNAUTHENTICATED', '请先登录当前账号后再使用对话功能。', { actionHint: 'sign-in' })
  }

  function findProvider(providerId: string): ChatProviderOption | undefined {
    return buildProviderCatalog(reader.getScenario(), reader.getPlatform()).find((p) => p.id === providerId)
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
      reasoningEffort !== undefined
        ? reasoningEffort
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

  function resolveProviderDefaults(lease: UiAccountLease, provider: ChatProviderOption): ChatConversationDefaultsSnapshot {
    const stored = savedDefaults.get(defaultsKey(lease, provider.id))
    const defaultModel = provider.models.find((m) => m.isDefault) ?? provider.models[0] ?? null
    const notices: ChatMissingDefaultNotice[] = []

    let resolvedModel = defaultModel
    if (stored?.modelId) {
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
    if (stored?.reasoningEffort) {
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
    if (stored?.permissionMode) {
      if (
        provider.permissionSupport.supported &&
        provider.permissionSupport.modes.includes(stored.permissionMode as ChatPermissionMode)
      ) {
        resolvedPermission = stored.permissionMode as ChatPermissionMode
      } else {
        const conservative = provider.permissionSupport.supported
          ? provider.permissionSupport.modes.includes(CONSERVATIVE_MAX_PERMISSION)
            ? CONSERVATIVE_MAX_PERMISSION
            : provider.permissionSupport.defaultMode
          : null
        resolvedPermission = conservative
        notices.push({
          field: 'permissionMode',
          previousValue: stored.permissionMode,
          fallbackValue: conservative,
          customerMessage: '原默认权限档位在工具更新后不可用，为保障安全已自动回落至“每次询问”。',
        })
      }
    }

    let resolvedInteraction: ChatInteractionMode | null = provider.interactionModeSupport.supported
      ? provider.interactionModeSupport.defaultMode
      : null
    if (stored?.interactionMode) {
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

    return {
      providerId: provider.id,
      modelId: resolvedModel?.id ?? null,
      reasoningEffort: resolvedEffort,
      permissionMode: resolvedPermission,
      interactionMode: resolvedInteraction,
      missingNotices: notices,
      updatedAt: stored?.updatedAt ?? '2026-12-24T01:20:00.000Z',
    }
  }

  function ownedConversation(conversationId: string, lease: UiAccountLease): MutableConversationState | null {
    const entry = conversations.get(conversationId)
    if (!entry) return null
    if (entry.detail.owner.siteId !== lease.siteId || entry.detail.owner.userId !== lease.userId) return null
    return entry
  }

  const service: ChatDomainService = {
    async listProviders(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const all = buildProviderCatalog(reader.getScenario(), reader.getPlatform())
      const providers = input?.includeUnverified ? all : all.filter((p) => p.homepageFeatured)
      return uiOk<ChatProviderCatalogSnapshot>({
        lease,
        providers,
        defaultProviderId: providers[0]?.id ?? null,
        refreshedAt: new Date().toISOString(),
      })
    },

    async getProviderOptions(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const provider = findProvider(input.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')
      const existing = input.conversationId ? ownedConversation(input.conversationId, lease) : null
      if (input.conversationId && !existing) {
        return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
      }
      const sameProvider = existing && existing.detail.providerId === provider.id
      const defaults = resolveProviderDefaults(lease, provider)
      const selectedModelId = sameProvider ? existing.detail.modelId : defaults.modelId
      const selectedReasoningEffort = sameProvider ? existing.detail.reasoningEffort : defaults.reasoningEffort
      const selectedPermissionMode = sameProvider ? existing.detail.permissionMode : defaults.permissionMode
      const selectedInteractionMode = sameProvider ? existing.detail.interactionMode : defaults.interactionMode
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
      const current = resolveProviderDefaults(lease, provider)

      const modelCheck = validateModelAndEffort(
        provider,
        input.modelId,
        input.reasoningEffort,
        current.modelId,
        current.reasoningEffort,
      )
      if (!modelCheck.ok) return modelCheck.error

      const permCheck = validatePermissionMode(
        provider,
        input.permissionMode === null ? undefined : input.permissionMode,
        current.permissionMode,
      )
      if (!permCheck.ok) return permCheck.error

      const interCheck = validateInteractionMode(
        provider,
        input.interactionMode === null ? undefined : input.interactionMode,
        current.interactionMode,
      )
      if (!interCheck.ok) return interCheck.error

      const updatedAt = new Date().toISOString()
      savedDefaults.set(defaultsKey(lease, provider.id), {
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        updatedAt,
      })
      const nextSnapshot: ChatConversationDefaultsSnapshot = {
        providerId: provider.id,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        missingNotices: [],
        updatedAt,
      }
      emit({ type: 'defaults-changed', defaults: nextSnapshot })
      return uiOk(nextSnapshot)
    },

    async listConversations(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const limit = Math.min(Math.max(input?.limit ?? 20, 1), 100)
      const filtered = [...conversations.values()]
        .map((c) => toSummary(c.detail))
        .filter((c) => c.owner.siteId === lease.siteId && c.owner.userId === lease.userId)
        .filter((c) => !input?.providerId || c.providerId === input.providerId)
      const offset = input?.cursor ? Number(input.cursor) || 0 : 0
      const items = filtered.slice(offset, offset + limit)
      const hasMore = offset + items.length < filtered.length
      return uiOk<ChatConversationListPage>({
        items,
        nextCursor: hasMore ? String(offset + items.length) : null,
        hasMore,
      })
    },

    async getConversation(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const found = ownedConversation(input.conversationId, lease)
      if (!found) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
      return uiOk(found.detail)
    },

    async createConversation(input: ChatCreateConversationInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const provider = findProvider(input.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '未找到指定的对话工具。')
      if (provider.availability === 'not-installed') {
        return uiErr('TOOL_NOT_INSTALLED', '该工具尚未安装，请先安装并完成配置后再发起对话。', {
          actionHint: 'install-tool',
        })
      }
      if (provider.availability !== 'ready') {
        return uiErr('PROVIDER_UNAVAILABLE', provider.unavailableReason ?? '当前工具暂不可用。')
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
      const permCheck = validatePermissionMode(provider, input.permissionMode, defaults.permissionMode)
      if (!permCheck.ok) return permCheck.error
      const interCheck = validateInteractionMode(provider, input.interactionMode, defaults.interactionMode)
      if (!interCheck.ok) return interCheck.error

      sequence += 1
      const conversationId = `conv-mock-${sequence}`
      const now = new Date().toISOString()
      const detail: ChatConversationDetail = {
        conversationId,
        owner: { siteId: lease.siteId, userId: lease.userId },
        providerId: provider.id,
        title: input.title?.trim() || `${provider.displayName} 新对话`,
        projectLabel: input.projectLabel ?? null,
        runState: 'idle',
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        contextUsage: { status: 'unknown', reason: 'before-first-reply' },
        hasPendingRequest: false,
        nativeAppAccess: provider.nativeAppAccess,
        createdAt: now,
        updatedAt: now,
        messages: [],
        pendingRequest: null,
      }
      conversations.set(conversationId, { detail })
      emit({ type: 'conversation-created', conversation: toSummary(detail) })
      return uiOk(detail)
    },

    async updateConversationOptions(input: ChatUpdateConversationOptionsInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const entry = ownedConversation(input.conversationId, lease)
      if (!entry) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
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

      entry.detail = {
        ...entry.detail,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        updatedAt: new Date().toISOString(),
      }
      emit({ type: 'conversation-updated', conversation: toSummary(entry.detail) })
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
        nativeAppAccess: provider.nativeAppAccess,
      })
    },

    async sendMessage(input: ChatSendMessageInput): Promise<UiResult<ChatSendMessageResult, ChatErrorCode>> {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const scenario = reader.getScenario()
      const entry = ownedConversation(input.conversationId, lease)
      if (!entry) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
      const provider = findProvider(entry.detail.providerId)
      if (!provider) return uiErr('PROVIDER_UNAVAILABLE', '当前对话工具暂不可用。')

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
      if (scenario === 'zero-balance') {
        return uiOk<ChatSendMessageResult>({
          accepted: false,
          blocked: {
            code: 'INSUFFICIENT_BALANCE',
            customerMessage: '当前账号可用余额不足且没有有效订阅，请先充值或购买订阅。',
            actionHint: 'topup',
          },
        })
      }
      if (entry.detail.runState === 'running' || entry.detail.runState === 'awaiting-answer') {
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
      const permCheck = validatePermissionMode(provider, input.permissionMode, entry.detail.permissionMode)
      if (!permCheck.ok) return permCheck.error
      const interCheck = validateInteractionMode(provider, input.interactionMode, entry.detail.interactionMode)
      if (!interCheck.ok) return interCheck.error

      if (scenario === 'failure' && (input.conversationId === 'conv-failure-guard' || input.text.includes('拦截'))) {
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
      const turnId = `turn-mock-${sequence}`
      const userMessageId = `msg-user-${sequence}`
      const now = new Date().toISOString()
      const userMessage: ChatMessageRecord = {
        messageId: userMessageId,
        turnId,
        role: 'user',
        content: input.text,
        createdAt: now,
        status: 'completed',
      }

      if (scenario === 'failure') {
        const netErr = {
          code: 'NETWORK_ERROR' as const,
          customerMessage: '网络连接超时，本次对话未能收到完整回复，请稍后重试。',
          retryable: true,
          actionHint: 'retry' as const,
        }
        const failMsg: ChatMessageRecord = {
          messageId: `msg-fail-${sequence}`,
          turnId,
          role: 'system',
          content: netErr.customerMessage,
          createdAt: now,
          status: 'failed',
          failure: netErr,
        }
        entry.detail = {
          ...entry.detail,
          runState: 'failed',
          modelId: modelCheck.modelId,
          reasoningEffort: modelCheck.reasoningEffort,
          permissionMode: permCheck.mode,
          interactionMode: interCheck.mode,
          updatedAt: now,
          messages: [...entry.detail.messages, userMessage, failMsg],
        }
        emit({ type: 'turn-started', conversationId: entry.detail.conversationId, turnId, message: userMessage })
        emit({ type: 'turn-failed', conversationId: entry.detail.conversationId, turnId, error: netErr })
        emit({ type: 'conversation-updated', conversation: toSummary(entry.detail) })
        return uiErr('NETWORK_ERROR', netErr.customerMessage, { retryable: true, actionHint: 'retry' })
      }

      const assistantId = `msg-assistant-${sequence}`
      const reasoningId = `msg-reasoning-${sequence}`
      const replyText = `已使用 ${modelCheck.modelId} 处理你的请求：${input.text}`
      const assistantMessage: ChatMessageRecord = {
        messageId: assistantId,
        turnId,
        role: 'assistant',
        content: replyText,
        createdAt: now,
        status: 'completed',
      }
      const nextContext =
        scenario === 'context-unknown'
          ? ({ status: 'window-only', windowTokens: 200_000, reason: 'usage-unreported' } as const)
          : ({
              status: 'known',
              usedTokens: 28_500,
              windowTokens: 200_000,
              percentage: 14.3,
              estimated: false,
              critical: false,
              breakdown: [{ name: '对话历史', tokens: 28_500, percentage: 14.3 }],
            } as const)

      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        contextUsage: nextContext,
        updatedAt: now,
        messages: [...entry.detail.messages, userMessage, assistantMessage],
      }

      emit({ type: 'turn-started', conversationId: entry.detail.conversationId, turnId, message: userMessage })
      if (modelCheck.reasoningEffort) {
        emit({
          type: 'reasoning-delta',
          conversationId: entry.detail.conversationId,
          turnId,
          messageId: reasoningId,
          delta: `思考强度(${modelCheck.reasoningEffort})分析中...`,
        })
      }
      emit({
        type: 'message-delta',
        conversationId: entry.detail.conversationId,
        turnId,
        messageId: assistantId,
        delta: replyText,
      })
      emit({
        type: 'context-usage-updated',
        conversationId: entry.detail.conversationId,
        contextUsage: nextContext,
      })
      emit({
        type: 'turn-completed',
        conversationId: entry.detail.conversationId,
        turnId,
        message: assistantMessage,
        contextUsage: nextContext,
      })
      emit({ type: 'conversation-updated', conversation: toSummary(entry.detail) })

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
      const entry = ownedConversation(input.conversationId, lease)
      if (!entry) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
      const stoppedTurnId = input.turnId ?? entry.detail.messages.at(-1)?.turnId ?? null
      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        updatedAt: new Date().toISOString(),
      }
      if (stoppedTurnId) {
        emit({ type: 'turn-stopped', conversationId: entry.detail.conversationId, turnId: stoppedTurnId })
      }
      emit({ type: 'conversation-updated', conversation: toSummary(entry.detail) })
      return uiOk<ChatStopTurnResult>({
        conversationId: entry.detail.conversationId,
        stoppedTurnId,
        runState: 'idle',
      })
    },

    async respondInteractiveRequest(input: ChatInteractiveResponseInput) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const entry = ownedConversation(input.conversationId, lease)
      if (!entry) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
      const pending = entry.detail.pendingRequest
      if (!pending || pending.requestId !== input.requestId) {
        return uiErr('INTERACTIVE_REQUEST_EXPIRED', '该确认请求已过期或已被处理。')
      }
      if (input.kind === 'permission') {
        if (pending.kind !== 'permission') {
          return uiErr('INTERACTIVE_REQUEST_EXPIRED', '请求类型不匹配。')
        }
        if (input.decision === 'allow-always' && !pending.allowAlwaysSupported) {
          return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前操作不支持“始终允许”，请选择单次允许或拒绝。')
        }
      } else if (pending.kind !== 'question') {
        return uiErr('INTERACTIVE_REQUEST_EXPIRED', '请求类型不匹配。')
      }

      sequence += 1
      const now = new Date().toISOString()
      const turnId = entry.detail.messages.at(-1)?.turnId ?? `turn-resolved-${sequence}`
      const replyText =
        input.kind === 'permission'
          ? input.decision === 'deny'
            ? '已按你的要求取消该操作。'
            : '已获得你的授权，操作执行完成。'
          : '已收到你的选择，将继续执行后续步骤。'
      const assistantMessage: ChatMessageRecord = {
        messageId: `msg-resolved-${sequence}`,
        turnId,
        role: 'assistant',
        content: replyText,
        createdAt: now,
        status: 'completed',
      }

      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        hasPendingRequest: false,
        pendingRequest: null,
        updatedAt: now,
        messages: [...entry.detail.messages, assistantMessage],
      }

      emit({
        type: 'interactive-request-resolved',
        conversationId: entry.detail.conversationId,
        requestId: input.requestId,
      })
      emit({
        type: 'turn-completed',
        conversationId: entry.detail.conversationId,
        turnId,
        message: assistantMessage,
        contextUsage: entry.detail.contextUsage,
      })
      emit({ type: 'conversation-updated', conversation: toSummary(entry.detail) })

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
      const entry = ownedConversation(input.conversationId, lease)
      if (!entry) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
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

    async forkConversationToCli(input: { readonly conversationId: string }) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const entry = ownedConversation(input.conversationId, lease)
      if (!entry) return uiErr('CONVERSATION_NOT_FOUND', '未找到对应的对话记录，或账号已切换。')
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
      return uiOk<ChatForkToCliResult>({
        forked: true,
        forkedSessionRef: `${provider.id}-fork-${entry.detail.conversationId}`,
        originalConversationId: entry.detail.conversationId,
        originalUnchanged: true,
        note: '已在命令行中复制一份继续对话，原星芒对话记录与配置保持不变。',
      })
    },

    subscribe(listener): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    service,
    resetForStateChange() {
      rebuildSeedState()
      emit({
        type: 'providers-changed',
        snapshot: {
          lease: reader.getLease(),
          providers: buildProviderCatalog(reader.getScenario(), reader.getPlatform()).filter((p) => p.homepageFeatured),
          defaultProviderId: 'claude',
          refreshedAt: new Date().toISOString(),
        },
      })
    },
    emitAccountReset(lease) {
      rebuildSeedState()
      emit({ type: 'account-scope-reset', lease })
    },
  }
}
