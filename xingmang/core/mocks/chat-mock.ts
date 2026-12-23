import type {
  ChatConversationDetail,
  ChatConversationDefaultsSnapshot,
  ChatConversationListPage,
  ChatConversationSummary,
  ChatCreateConversationInput,
  ChatDefaultProviderSnapshot,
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
  ChatQuestionPromptRequest,
  ChatSendMessageInput,
  ChatSendMessageResult,
  ChatStopTurnResult,
  ChatUpdateConversationOptionsInput,
  ChatUpdateDefaultsInput,
} from '../chat-contract'
import {
  uiErr,
  uiOk,
  type UiAccountLease,
  type UiPlatformId,
  type UiResult,
  type UiSiteId,
  type UiUnsubscribe,
} from '../common'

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
  getSessionRevision(): number
  getRemovedProviders?(): readonly string[]
  now?(): Date
  getTurnStepDelayMs?(): number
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

interface StoredDefaultProvider {
  providerId: string
  updatedAt: string
}

interface ActiveTurnHandle {
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  cancelled: boolean
  readonly timers: ReturnType<typeof setTimeout>[]
  readonly steps: Array<() => void>
}

const CONSERVATIVE_MAX_PERMISSION: ChatPermissionMode = 'ask'

function buildProviderCatalog(
  scenario: MockChatScenarioId,
  platform: UiPlatformId,
  removedProviders: readonly string[] = [],
): readonly ChatProviderOption[] {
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

  const catalog: ChatProviderOption[] = [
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
  const { messages: _messages, pendingRequest: _pendingRequest, ...summary } = detail
  return summary
}

function scopedId(base: string, sessionRevision: number): string {
  return sessionRevision === 1 ? base : `${base}-r${sessionRevision}`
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
          title: '首条回复前（上下文未知）',
          projectLabel: 'workspace-demo',
          runState: 'running',
          activeTurnId: runningTurnId,
          modelId: claude.models[0]?.id ?? null,
          reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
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
          title: '仅已知上下文窗口上限（待统计用量）',
          projectLabel: 'workspace-demo',
          runState: 'idle',
          activeTurnId: null,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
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
          title: '底层未上报上下文窗口（状态未知）',
          projectLabel: null,
          runState: 'idle',
          activeTurnId: null,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'plan',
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
    const permissionReq: ChatInteractiveRequest = {
      kind: 'permission',
      requestId: `req-perm-r${rev}-1`,
      conversationId: permConvId,
      turnId: permTurnId,
      sessionRevision: rev,
      toolName: 'Bash',
      summary: '运行本地只读状态检查命令',
      allowAlwaysSupported: false,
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
      ],
      createdAt: nowIso,
    }

    return [
      {
        detail: {
          conversationId: permConvId,
          owner,
          providerId: claude.id,
          title: '等待权限确认的对话',
          projectLabel: 'workspace-demo',
          runState: 'awaiting-answer',
          activeTurnId: permTurnId,
          modelId: claude.models[0]?.id ?? null,
          reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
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
          title: '等待用户选择的对话',
          projectLabel: null,
          runState: 'awaiting-answer',
          activeTurnId: qTurnId,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: 'high',
          permissionMode: 'auto',
          interactionMode: 'plan',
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
          title: '最近一轮响应失败',
          projectLabel: 'workspace-demo',
          runState: 'failed',
          activeTurnId: null,
          modelId: claude.models[0]?.id ?? null,
          reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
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
          title: '后台安全拦截示例对话',
          projectLabel: null,
          runState: 'idle',
          activeTurnId: null,
          modelId: codex.models[0]?.id ?? null,
          reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
          permissionMode: 'ask',
          interactionMode: 'default',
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
        title: '首页示例：梳理本周发布清单',
        projectLabel: 'workspace-demo',
        runState: 'idle',
        activeTurnId: null,
        modelId: claude.models[0]?.id ?? null,
        reasoningEffort: claude.models[0] ? resolveDefaultEffort(claude.models[0]) : null,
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
        title: '代码分析：接口契约检查',
        projectLabel: 'workspace-demo',
        runState: 'idle',
        activeTurnId: null,
        modelId: codex.models[0]?.id ?? null,
        reasoningEffort: codex.models[0] ? resolveDefaultEffort(codex.models[0]) : null,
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
        createdAt: nowIso,
        updatedAt: nowIso,
        pendingRequest: null,
        messages: [],
      },
    },
  ]
}

function validateQuestionAnswers(
  request: ChatQuestionPromptRequest,
  answers: Readonly<Record<string, readonly string[]>>,
): string | null {
  for (const question of request.questions) {
    const rawSelection = answers[question.id]
    if (rawSelection !== undefined && !Array.isArray(rawSelection)) {
      return `问题“${question.question}”的回答格式有误。`
    }
    const selection = rawSelection ?? []
    if (question.required && selection.length === 0) {
      return `请先完成必选项“${question.question}”。`
    }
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
  }
  return null
}

export interface MockChatController {
  readonly service: ChatDomainService
  resetForStateChange(): void
  refreshCatalog(): void
  emitAccountReset(lease: UiAccountLease | null): void
  flushTurns(): Promise<void>
}

export function createMockChatService(reader: MockChatStateReader): MockChatController {
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  let sequence = 10
  let forkSequence = 0
  let conversations = new Map<string, MutableConversationState>()
  let savedDefaults = new Map<string, StoredProviderDefaults>()
  let savedDefaultProvider = new Map<string, StoredDefaultProvider>()
  const activeTurns = new Map<string, ActiveTurnHandle>()
  const retiredConversations = new Map<string, number>()
  const retiredRequests = new Map<string, number>()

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

  function emit(event: ChatDomainEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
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
  }

  function seedScenarioRecords(clearStoredUserOverrides: boolean, previousRevision: number): void {
    cancelAllActiveTurns()
    retireExistingScope(previousRevision)

    const scenario = reader.getScenario()
    const lease = reader.getLease()
    const providers = buildProviderCatalog(scenario, reader.getPlatform(), currentRemovedProviders())
    conversations = new Map()

    if (clearStoredUserOverrides) {
      savedDefaults = new Map()
      savedDefaultProvider = new Map()
    }

    if (scenario !== 'unauthenticated' && lease) {
      for (const item of buildSeedConversations(scenario, lease, providers, nowIso())) {
        conversations.set(item.detail.conversationId, item)
      }
      if (scenario === 'stale-defaults') {
        const defaultTime = new Date(nowDate().getTime() - 86_400_000).toISOString()
        savedDefaultProvider.set(accountSlot(lease), {
          providerId: 'legacy-provider',
          updatedAt: defaultTime,
        })
        savedDefaults.set(defaultsSlot(lease, 'claude'), {
          modelId: 'claude-retired-legacy',
          reasoningEffort: 'retired-max',
          permissionMode: 'retired-bypass',
          interactionMode: 'retired-mode',
          updatedAt: defaultTime,
        })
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
    const all = buildProviderCatalog(reader.getScenario(), reader.getPlatform(), currentRemovedProviders())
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
    const fallbackProvider = visibleProviders[0] ?? allProviders[0] ?? null
    if (!stored) {
      return {
        defaultProviderId: fallbackProvider?.id ?? null,
        missingNotice: null,
        updatedAt: nowIso(),
      }
    }
    const matched = allProviders.find((p) => p.id === stored.providerId)
    if (matched) {
      return {
        defaultProviderId: matched.id,
        missingNotice: null,
        updatedAt: stored.updatedAt,
      }
    }
    return {
      defaultProviderId: fallbackProvider?.id ?? null,
      missingNotice: {
        field: 'provider',
        previousValue: stored.providerId,
        fallbackValue: fallbackProvider?.id ?? null,
        customerMessage: '原默认对话工具在本次更新后已不可用，已自动回落到当前默认工具。',
      },
      updatedAt: stored.updatedAt,
    }
  }

  function buildCatalogSnapshot(lease: UiAccountLease | null, includeUnverified: boolean): ChatProviderCatalogSnapshot {
    const all = currentCatalog(true)
    const providers = includeUnverified ? all : all.filter((p) => p.homepageFeatured)
    const defaultState = lease
      ? resolveDefaultProviderState(lease, all, providers)
      : { defaultProviderId: providers[0]?.id ?? null, missingNotice: null, updatedAt: nowIso() }
    return {
      lease,
      providers,
      defaultProviderId: defaultState.defaultProviderId,
      missingDefaultProviderNotice: defaultState.missingNotice,
      refreshedAt: nowIso(),
    }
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

    return {
      providerId: provider.id,
      modelId: resolvedModel?.id ?? null,
      reasoningEffort: resolvedEffort,
      permissionMode: resolvedPermission,
      interactionMode: resolvedInteraction,
      missingNotices: notices,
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
    for (const timer of handle.timers) {
      clearTimeout(timer)
    }
    activeTurns.delete(handle.conversationId)
  }

  const service: ChatDomainService = {
    async listProviders(input) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      return uiOk<ChatProviderCatalogSnapshot>(buildCatalogSnapshot(lease, Boolean(input?.includeUnverified)))
    },

    async getDefaultProvider() {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
      const all = currentCatalog(true)
      const visible = all.filter((p) => p.homepageFeatured)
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
      if (!provider) {
        return uiErr('PROVIDER_UNAVAILABLE', '指定的默认对话工具不存在或暂不可用。')
      }
      const updatedAt = nowIso()
      savedDefaultProvider.set(accountSlot(lease), { providerId: provider.id, updatedAt })
      const snapshot: ChatDefaultProviderSnapshot = {
        defaultProviderId: provider.id,
        missingNotice: null,
        updatedAt,
      }
      const rev = lease.sessionRevision
      emit({ type: 'default-provider-changed', sessionRevision: rev, snapshot })
      emit({ type: 'providers-changed', sessionRevision: rev, snapshot: buildCatalogSnapshot(lease, false) })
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

      // 2. 解析并校验思考强度变更（未传时仅在模型变更不兼容的情况下按新模型恢复默认，否则原样保留未改动存储值）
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
      } else if ('modelId' in input && input.modelId !== undefined && nextStoredEffort !== null) {
        const stillValidForNewModel =
          Boolean(targetModel?.supportsReasoningEffort) &&
          Boolean(targetModel?.reasoningEfforts?.some((e) => e.id === nextStoredEffort))
        if (!stillValidForNewModel) {
          nextStoredEffort = null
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

      const updatedAt = nowIso()
      savedDefaults.set(slot, {
        modelId: nextStoredModelId,
        reasoningEffort: nextStoredEffort,
        permissionMode: nextStoredPermission,
        interactionMode: nextStoredInteraction,
        updatedAt,
      })

      const nextSnapshot = resolveProviderDefaults(lease, provider)
      emit({ type: 'defaults-changed', sessionRevision: lease.sessionRevision, defaults: nextSnapshot })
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
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      return uiOk(lookup.entry.detail)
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
      const rev = lease.sessionRevision
      const conversationId = `conv-mock-r${rev}-${sequence}`
      const timestamp = nowIso()
      const detail: ChatConversationDetail = {
        conversationId,
        owner: { siteId: lease.siteId, userId: lease.userId },
        providerId: provider.id,
        title: input.title?.trim() || `${provider.displayName} 新对话`,
        projectLabel: input.projectLabel ?? null,
        runState: 'idle',
        activeTurnId: null,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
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

      entry.detail = {
        ...entry.detail,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        updatedAt: nowIso(),
      }
      emit({ type: 'conversation-updated', sessionRevision: lease.sessionRevision, conversation: toSummary(entry.detail) })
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
      const lookup = resolveOwnedConversation(input.conversationId, lease)
      if (!lookup.ok) return lookup.error
      const entry = lookup.entry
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
      const permCheck = validatePermissionMode(provider, input.permissionMode, entry.detail.permissionMode)
      if (!permCheck.ok) return permCheck.error
      const interCheck = validateInteractionMode(provider, input.interactionMode, entry.detail.interactionMode)
      if (!interCheck.ok) return interCheck.error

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
        createdAt: timestamp,
        status: 'completed',
      }

      entry.detail = {
        ...entry.detail,
        runState: 'running',
        activeTurnId: turnId,
        modelId: modelCheck.modelId,
        reasoningEffort: modelCheck.reasoningEffort,
        permissionMode: permCheck.mode,
        interactionMode: interCheck.mode,
        updatedAt: timestamp,
        messages: [...entry.detail.messages, userMessage],
      }

      const handle: ActiveTurnHandle = {
        conversationId: entry.detail.conversationId,
        turnId,
        sessionRevision: rev,
        cancelled: false,
        timers: [],
        steps: [],
      }
      activeTurns.set(entry.detail.conversationId, handle)

      emit({
        type: 'turn-started',
        sessionRevision: rev,
        conversationId: entry.detail.conversationId,
        turnId,
        message: userMessage,
      })
      emit({
        type: 'conversation-updated',
        sessionRevision: rev,
        conversation: toSummary(entry.detail),
      })

      if (handle.cancelled || currentRevision() !== rev || entry.detail.activeTurnId !== turnId) {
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
          failure: netErr,
        }
        entry.detail = {
          ...entry.detail,
          runState: 'failed',
          activeTurnId: null,
          updatedAt: nowIso(),
          messages: [...entry.detail.messages, failMsg],
        }
        emit({ type: 'turn-failed', sessionRevision: rev, conversationId: entry.detail.conversationId, turnId, error: netErr })
        emit({ type: 'conversation-updated', sessionRevision: rev, conversation: toSummary(entry.detail) })
        return uiErr('NETWORK_ERROR', netErr.customerMessage, { retryable: true, actionHint: 'retry' })
      }

      const assistantId = `msg-assistant-r${rev}-${sequence}`
      const reasoningId = `msg-reasoning-r${rev}-${sequence}`
      const replyText = `已使用 ${modelCheck.modelId} 处理你的请求：${input.text}`
      const partialDelta = replyText.slice(0, Math.max(1, Math.floor(replyText.length / 2)))
      const remainingDelta = replyText.slice(partialDelta.length)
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

      const isStillActive = (): boolean =>
        !handle.cancelled &&
        currentRevision() === rev &&
        requireAuthenticated()?.userId === lease.userId &&
        entry.detail.activeTurnId === turnId &&
        entry.detail.runState === 'running'

      const step1 = (): void => {
        if (!isStillActive()) return
        if (modelCheck.reasoningEffort) {
          emit({
            type: 'reasoning-delta',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId,
            messageId: reasoningId,
            delta: `思考强度(${modelCheck.reasoningEffort})分析中...`,
          })
        }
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
      }

      const step2 = (): void => {
        if (!isStillActive()) return
        clearHandle(handle)
        if (remainingDelta) {
          emit({
            type: 'message-delta',
            sessionRevision: rev,
            conversationId: entry.detail.conversationId,
            turnId,
            messageId: assistantId,
            delta: remainingDelta,
          })
        }
        const doneAt = nowIso()
        const assistantMessage: ChatMessageRecord = {
          messageId: assistantId,
          turnId,
          role: 'assistant',
          content: replyText,
          createdAt: doneAt,
          status: 'completed',
        }
        const withoutStreaming = entry.detail.messages.filter((m) => m.messageId !== assistantId)
        entry.detail = {
          ...entry.detail,
          runState: 'idle',
          activeTurnId: null,
          contextUsage: nextContext,
          updatedAt: doneAt,
          messages: [...withoutStreaming, assistantMessage],
        }
        emit({
          type: 'context-usage-updated',
          sessionRevision: rev,
          conversationId: entry.detail.conversationId,
          contextUsage: nextContext,
        })
        emit({
          type: 'turn-completed',
          sessionRevision: rev,
          conversationId: entry.detail.conversationId,
          turnId,
          message: assistantMessage,
          contextUsage: nextContext,
        })
        emit({
          type: 'conversation-updated',
          sessionRevision: rev,
          conversation: toSummary(entry.detail),
        })
      }

      handle.steps.push(step1, step2)
      const delayMs = reader.getTurnStepDelayMs ? Math.max(1, reader.getTurnStepDelayMs()) : 20
      handle.timers.push(
        setTimeout(() => {
          handle.steps.shift()?.()
        }, delayMs),
      )
      handle.timers.push(
        setTimeout(() => {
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

      let partialMessageId: string | undefined
      const updatedMessages = entry.detail.messages.map((message) => {
        if (message.turnId === activeTurnId && message.status === 'streaming') {
          partialMessageId = message.messageId
          return { ...message, status: 'stopped' as const }
        }
        return message
      })

      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        activeTurnId: null,
        hasPendingRequest: false,
        pendingRequest: null,
        updatedAt: nowIso(),
        messages: updatedMessages,
      }

      const rev = lease.sessionRevision
      emit({
        type: 'turn-stopped',
        sessionRevision: rev,
        conversationId: entry.detail.conversationId,
        turnId: activeTurnId,
        ...(partialMessageId ? { partialMessageId } : {}),
      })
      emit({
        type: 'conversation-updated',
        sessionRevision: rev,
        conversation: toSummary(entry.detail),
      })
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
        if (input.decision === 'allow-always' && !pending.allowAlwaysSupported) {
          return uiErr('PERMISSION_MODE_UNSUPPORTED', '当前操作不支持“始终允许”，请选择单次允许或拒绝。')
        }
      } else {
        if (pending.kind !== 'question') {
          return uiErr('INTERACTIVE_REQUEST_EXPIRED', '请求类型不匹配。')
        }
        const validationError = validateQuestionAnswers(pending, input.answers)
        if (validationError) {
          return uiErr('INVALID_INPUT', validationError)
        }
      }

      retiredRequests.set(pending.requestId, pending.sessionRevision)
      sequence += 1
      const rev = lease.sessionRevision
      const timestamp = nowIso()
      const turnId = pending.turnId
      const replyText =
        input.kind === 'permission'
          ? input.decision === 'deny'
            ? '已按你的要求取消该操作。'
            : '已获得你的授权，操作执行完成。'
          : '已收到你的选择，将继续执行后续步骤。'
      const assistantMessage: ChatMessageRecord = {
        messageId: `msg-resolved-r${rev}-${sequence}`,
        turnId,
        role: 'assistant',
        content: replyText,
        createdAt: timestamp,
        status: 'completed',
      }

      const prevCtx = entry.detail.contextUsage
      const contextChanged = prevCtx.status === 'unknown' && prevCtx.reason === 'before-first-reply'
      const nextContextUsage = contextChanged
        ? reader.getScenario() === 'context-unknown'
          ? ({ status: 'window-only', windowTokens: 200_000, reason: 'usage-unreported' } as const)
          : ({
              status: 'known',
              usedTokens: 16_200,
              windowTokens: 200_000,
              percentage: 8.1,
              estimated: false,
              critical: false,
              breakdown: [{ name: '对话正文', tokens: 16_200, percentage: 8.1 }],
            } as const)
        : prevCtx

      entry.detail = {
        ...entry.detail,
        runState: 'idle',
        activeTurnId: null,
        hasPendingRequest: false,
        pendingRequest: null,
        contextUsage: nextContextUsage,
        updatedAt: timestamp,
        messages: [...entry.detail.messages, assistantMessage],
      }

      emit({
        type: 'interactive-request-resolved',
        sessionRevision: rev,
        conversationId: entry.detail.conversationId,
        requestId: input.requestId,
      })
      if (contextChanged) {
        emit({
          type: 'context-usage-updated',
          sessionRevision: rev,
          conversationId: entry.detail.conversationId,
          contextUsage: nextContextUsage,
        })
      }
      emit({
        type: 'turn-completed',
        sessionRevision: rev,
        conversationId: entry.detail.conversationId,
        turnId,
        message: assistantMessage,
        contextUsage: nextContextUsage,
      })
      emit({
        type: 'conversation-updated',
        sessionRevision: rev,
        conversation: toSummary(entry.detail),
      })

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

    async forkConversationToCli(input: { readonly conversationId: string }) {
      const lease = requireAuthenticated()
      if (!lease) return unauthenticatedErr()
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
      seedScenarioRecords(false, currentRevision())
      const lease = reader.getLease()
      const rev = currentRevision()
      emit({
        type: 'providers-changed',
        sessionRevision: rev,
        snapshot: buildCatalogSnapshot(lease, false),
      })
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
    emitAccountReset(lease) {
      const prevRev = lease ? Math.max(1, lease.sessionRevision - 1) : currentRevision()
      seedScenarioRecords(true, prevRev)
      const rev = currentRevision()
      emit({ type: 'account-scope-reset', sessionRevision: rev, lease })
      emit({
        type: 'providers-changed',
        sessionRevision: rev,
        snapshot: buildCatalogSnapshot(lease, false),
      })
    },
    async flushTurns() {
      const handles = [...activeTurns.values()]
      for (const handle of handles) {
        while (!handle.cancelled && handle.steps.length > 0) {
          const step = handle.steps.shift()
          step?.()
        }
        clearHandle(handle)
      }
    },
  }
}
