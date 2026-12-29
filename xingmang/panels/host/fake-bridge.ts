import type {
  AccountDomainEvent,
  AccountDomainService,
  AccountSessionSnapshot,
  BillingBalanceSnapshot,
  BillingDomainEvent,
  BillingDomainService,
  ChatConversationDetail,
  ChatDomainEvent,
  ChatBridgeService,
  ChatMessageRecord,
  ChatProviderCatalogSnapshot,
  ChatProviderOption,
} from '../../core/index'
import type { UiRecoveryService, UiWindowEvent, UiWindowService, UiWindowState, XingmangUiBridgeApi } from './bridge'

function uiOk<T>(data: T): { readonly ok: true; readonly data: T } {
  return { ok: true, data }
}

/** 只给用例用的假主程序：没写的方法一律说“不支持”，事件由用例自己发。 */
export interface FakeBridge {
  readonly bridge: XingmangUiBridgeApi
  readonly emit: {
    window(event: UiWindowEvent): void
    account(event: AccountDomainEvent): void
    billing(event: BillingDomainEvent): void
    chat(event: ChatDomainEvent): void
  }
  listenerCount(): number
}

export interface FakeBridgeParts {
  readonly window?: Partial<UiWindowService>
  readonly account?: Partial<AccountDomainService>
  readonly billing?: Partial<BillingDomainService>
  readonly chat?: Partial<ChatBridgeService>
}

function createChannel<TEvent>() {
  const listeners = new Set<(event: TEvent) => void>()
  return {
    listeners,
    emit(event: TEvent) {
      for (const listener of [...listeners]) listener(event)
    },
    subscribe(listener: (event: TEvent) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** 契约加了新方法时不用来补：没写的都在这里回“不支持”。 */
function fillUnsupported<TService extends object>(known: Partial<TService>): TService {
  return new Proxy(known, {
    get: (target, name) => Reflect.get(target, name) ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })),
  }) as TService
}

export const fakeWindowState: UiWindowState = { platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }

export function createFakeBridge(parts: FakeBridgeParts = {}): FakeBridge {
  const window = createChannel<UiWindowEvent>()
  const account = createChannel<AccountDomainEvent>()
  const billing = createChannel<BillingDomainEvent>()
  const chat = createChannel<ChatDomainEvent>()
  return {
    bridge: {
      window: fillUnsupported<UiWindowService>({ getState: async () => uiOk(fakeWindowState), reportReady: async () => uiOk({ recorded: true }), subscribe: window.subscribe, ...parts.window }),
      account: fillUnsupported<AccountDomainService>({ getSession: async () => uiOk(createFakeSession()), subscribe: account.subscribe, ...parts.account }),
      recovery: fillUnsupported<UiRecoveryService>({}),
      billing: fillUnsupported<BillingDomainService>({ getBalance: async () => uiOk(createFakeBalance(2.5)), subscribe: billing.subscribe, ...parts.billing }),
      chat: fillUnsupported<ChatBridgeService>({ subscribe: chat.subscribe, ...parts.chat }),
      domains: { list: async () => uiOk({ ready: [], failed: [] }), forSession: () => ({}) as ReturnType<XingmangUiBridgeApi['domains']['forSession']> },
    },
    emit: { window: window.emit, account: account.emit, billing: billing.emit, chat: chat.emit },
    listenerCount: () => window.listeners.size + account.listeners.size + billing.listeners.size + chat.listeners.size,
  }
}

export function createFakeBalance(displayAmount: number): BillingBalanceSnapshot {
  return { siteId: 'xm', quota: displayAmount * 500_000, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 1, displayAmount } as BillingBalanceSnapshot
}

/** 登录着的客户甲；给 `userId: null` 就是没登录。 */
export function createFakeSession({ userId = 7, revision = 1, ...change }: Partial<AccountSessionSnapshot> & { userId?: number | null; revision?: number } = {}): AccountSessionSnapshot {
  return {
    authenticated: userId !== null,
    sessionRevision: revision,
    lease: userId === null ? null : { siteId: 'xm', userId, sessionRevision: revision },
    account: userId === null ? null : { userId, username: `member-${userId}`, displayName: userId === 7 ? '客户甲' : '客户乙', group: 'default' },
    restoring: null,
    expiredNotice: null,
    pendingTwoFactor: null,
    pendingNewPasswordSetup: false,
    sessionOnly: false,
    capabilities: {
      accountKind: 'xingmang',
      supportsPasswordLogin: true,
      supportsVerificationCodeLogin: false,
      supportsRegistration: true,
      requiresRegistrationEmailCode: true,
      supportsPasswordReset: true,
      supportsTwoFactorLogin: true,
      supportsSavedAccountSwitch: false,
      supportsDisplayNameUpdate: true,
      supportsChangePassword: true,
      supportsPersistentSession: true,
      supportsRememberLogin: true,
      supportsLoginDevices: true,
      passwordMinLength: 8,
      passwordMaxLength: 64,
    },
    ...change,
  }
}

export function createFakeProvider(id: string, change: Partial<ChatProviderOption> = {}): ChatProviderOption {
  return {
    id,
    displayName: id === 'codex' ? 'Codex' : 'Claude Code',
    homepageFeatured: true,
    availability: 'ready',
    models: [
      { id: `${id}-large`, displayName: 'Large', isDefault: true, supportsImages: true, supportsReasoningEffort: true, reasoningEfforts: [{ id: 'medium', displayName: '中', isDefault: true }, { id: 'high', displayName: '高', isDefault: false }], defaultReasoningEffort: 'medium', contextWindowTokens: 400_000 },
      { id: `${id}-small`, displayName: 'Small', isDefault: false, supportsImages: false, supportsReasoningEffort: false },
    ],
    permissionSupport: { supported: true, modes: ['ask', 'auto', 'full-access'], defaultMode: 'ask' },
    interactionModeSupport: { supported: true, modes: ['default', 'plan'], defaultMode: 'default' },
    fastModeSupport: { supported: false },
    compactionSupport: { supported: false },
    skillSupport: { supported: false, unsupportedReason: '暂不支持' },
    billingSource: { activeSource: 'xingmang-account', ownCredentialConfigured: false, availableSources: [] },
    nativeAppAccess: { storageDirectoryKind: 'tool-native-home', nativeDesktopVisibility: 'visible', nativeCliResumeVisibility: 'visible', canForkToCli: false, canOpenNativeDesktopApp: false },
    ...change,
  } as ChatProviderOption
}

export function createFakeCatalog(providers: readonly ChatProviderOption[], defaultProviderId = providers[0]?.id ?? null): ChatProviderCatalogSnapshot {
  return {
    lease: null,
    defaultProviderId,
    missingDefaultProviderNotice: null,
    attachmentLimits: { maxCount: 5, maxSingleFileBytes: 1024, maxTotalBytes: 4096, allowedKinds: ['image'] },
    defaultProjectFolder: { folderId: 'default', displayName: '默认工作区', isDefaultWorkspace: true },
    refreshedAt: '2026-12-26T00:00:00.000Z',
    providers,
  } as ChatProviderCatalogSnapshot
}

export function createFakeMessage(messageId: string, turnId: string, role: ChatMessageRecord['role'], content: string): ChatMessageRecord {
  return { messageId, turnId, role, content, createdAt: '2026-12-26T00:00:00.000Z', status: 'completed' }
}

export function createFakeConversation(conversationId: string, change: Partial<ChatConversationDetail> = {}): ChatConversationDetail {
  return {
    conversationId,
    owner: { siteId: 'xm', userId: 7 },
    providerId: 'codex',
    billingSourceKind: 'xingmang-account',
    title: '整理订单',
    projectLabel: null,
    projectFolder: { folderId: 'default', displayName: '默认工作区', isDefaultWorkspace: true },
    runState: 'idle',
    activeTurnId: null,
    modelId: 'codex-large',
    reasoningEffort: 'medium',
    permissionMode: 'ask',
    interactionMode: 'default',
    fastMode: null,
    contextUsage: { status: 'unknown', reason: 'before-first-reply' },
    hasPendingRequest: false,
    nativeAppAccess: createFakeProvider('codex').nativeAppAccess,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    messages: [],
    pendingRequest: null,
    ...change,
  }
}

/** 等已经排上的 Promise 都走完。 */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}
