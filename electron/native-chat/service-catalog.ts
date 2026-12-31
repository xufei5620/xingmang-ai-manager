import {
  availableProvider,
  buildOptions,
  buildPreferences,
  catalogAttachmentLimits,
  CatalogFault,
  deepSeekResumeFor,
  displayNames,
  emptyProvider,
  isCatalogId,
  isCatalogModel,
  offeredModels,
  resolvePreferences,
  sameChatModel,
} from './service-catalog-options'
import type {
  ChatDefaultProviderSnapshot,
  ChatDomainEvent,
  ChatDomainService,
  ChatErrorCode,
  ChatProjectFolderRef,
  ChatProviderCatalogSnapshot,
  ChatProviderOption,
  ChatProviderOptionsSnapshot,
  ChatUpdateDefaultsInput,
} from '../ui-bridge/core/chat-contract'
import { networkFailureMessages } from '../network-failure'
import { chatKeyDisabledMessage } from '../new-api-client'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { deepSeekOffMessage } from '../remote-features'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import type { NativeChatAttachments } from './service-attachments'
import type { DeepSeekResume, IndexedConversation, NativeChatIndexStore, ServicePreferences, ServiceProviderId } from './service-model'
import {
  chatGroupUnavailableMessage,
  isChatErrorCode,
  isInteractionMode,
  isPermissionMode,
  mapErrorToNativeChatError,
  NativeChatAdapterError,
  toChatUiError,
  type NativeChatProviderOptions,
  type NativeChatResult,
} from './types'

export interface NativeChatCatalogDeps {
  store: NativeChatIndexStore
  getLease(): UiAccountLease | null
  isCurrent(lease: UiAccountLease): boolean
  emit(event: ChatDomainEvent): void
  now(): string
  defaultProjectFolder(lease: UiAccountLease): ChatProjectFolderRef
  verifyProject(lease: UiAccountLease, conversation: IndexedConversation): Promise<boolean>
  readOptions(lease: UiAccountLease, provider: ServiceProviderId, folder?: string, resume?: DeepSeekResume): Promise<NativeChatResult<NativeChatProviderOptions>>
  listAccountModels(lease: UiAccountLease, provider: ServiceProviderId, resume?: DeepSeekResume): Promise<readonly string[]>
  /** Switched off for everyone from the status file. The account then lists no DeepSeek model. */
  isDeepSeekOff?(): Promise<boolean>
  attachments?: Pick<NativeChatAttachments, 'limits' | 'warnings'>
  /** Why the models of the account could not be read. Only safe text. */
  log?: (event: string, detail: { readonly providerId: string; readonly reason: string }) => void
  /** Also drops what is kept about the tools below this level. */
  forgetTool?(providerId?: ServiceProviderId): void
  /** A tool that the list had given up waiting for can be used after all. */
  answeredLate?(): void
}

type CatalogResult<T> = Promise<UiResult<T, ChatErrorCode>>

export interface NativeChatCatalog extends Pick<ChatDomainService,
  'listProviders' | 'getDefaultProvider' | 'setDefaultProvider' | 'getProviderOptions' | 'getDefaults' | 'updateDefaults'> {
  resolve(
    lease: UiAccountLease, providerId: ServiceProviderId, base: ServicePreferences | null,
    changes: ChatUpdateDefaultsInput, projectFolder?: string, context?: DeepSeekResume | 'automation',
  ): CatalogResult<ChatProviderOptionsSnapshot>
  /** Drop what is known about one tool, or about all of them. */
  forget(providerId?: ServiceProviderId): void
  /** Keep what the tools have answered, but do not wait for the ones being asked right now: ask those anew. */
  forgetUnanswered(): void
  /** The list lacks the models of the account: it was read while the site could not be reached. */
  lacksAccountModels(): boolean
  /** Whether the account names its models now. Starts no tool. */
  accountAnswers(lease: UiAccountLease): Promise<boolean>
}

const providers: readonly ServiceProviderId[] = ['dsh', 'codex', 'claude']
// Asking a tool means starting it, which takes a second or two on Windows. The
// home page alone asks several times, and every message once more.
const knownFor = 5 * 60_000

// One slow tool must not hold back the list of the others. It is announced once it answers.
const listWaitMs = 15_000
/** Failures that are an answer: asking again changes nothing until the customer does something. */
const accountAnswered: ReadonlySet<string> = new Set(['UNAUTHENTICATED', 'ACCOUNT_SWITCHED', 'INSUFFICIENT_BALANCE', 'TOOL_NOT_CONFIGURED'])
const preferenceFields = [
  'providerId', 'modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode', 'pendingAttachmentIds',
]

function invalid(): never {
  throw new CatalogFault('INVALID_INPUT')
}

function request<T extends object>(input: T, allowed: readonly string[]): T {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) invalid()
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !allowed.includes(key) || !field?.enumerable || !('value' in field)) invalid()
  }
  // Snapshot the request before any async dependency can yield or re-enter.
  return Object.assign(Object.create(null), input)
}

function providerId(value: unknown): ServiceProviderId {
  if (!isCatalogId(value)) invalid()
  if (value === 'dsh' || value === 'codex' || value === 'claude') return value
  throw new CatalogFault('UNSUPPORTED', '暂不支持这个对话工具。')
}

function attachmentIds(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 32 || !value.every(isCatalogId)) invalid()
  return value
}

function parseChanges(input: ChatUpdateDefaultsInput): ChatUpdateDefaultsInput {
  const changes = request(input, preferenceFields)
  attachmentIds(changes.pendingAttachmentIds)
  if (changes.modelId != null && !isCatalogModel(changes.modelId)) invalid()
  if (changes.reasoningEffort != null && (!isCatalogId(changes.reasoningEffort) || changes.reasoningEffort.length > 64)) invalid()
  if (changes.fastMode != null && typeof changes.fastMode !== 'boolean') invalid()
  if (changes.permissionMode != null && !isPermissionMode(changes.permissionMode)) invalid()
  if (changes.interactionMode != null && !isInteractionMode(changes.interactionMode)) invalid()
  return changes
}

function selectDefault(
  entries: readonly ChatProviderOption[],
  saved: ServiceProviderId | null,
  updatedAt: string,
): ChatDefaultProviderSnapshot {
  const ready = entries.find((entry) => entry.availability === 'ready') ?? null
  if (!saved) {
    // Nobody chose anything yet, so nothing went missing either. With no
    // usable tool, point at the first one that only needs to be installed.
    const target = ready ?? entries.find((entry) => entry.availability === 'not-installed') ?? null
    return { defaultProviderId: target?.id ?? null, missingNotice: null, updatedAt }
  }
  const target = entries.find((entry) => entry.id === saved)
  if (target && ['ready', 'not-installed', 'not-configured'].includes(target.availability)) {
    return { defaultProviderId: target.id, missingNotice: null, updatedAt }
  }
  return {
    defaultProviderId: ready?.id ?? null, updatedAt,
    missingNotice: {
      field: 'provider', previousValue: saved, fallbackValue: ready?.id ?? null,
      customerMessage: ready
        ? '原默认工具暂不可用，已为你选择' + ready.displayName + '。'
        : '当前暂无可用的默认对话工具，请检查账号和工具状态。',
    },
  }
}

// Only our own wording goes out, never what the tool said.
function toolFault(id: ServiceProviderId, code: ChatErrorCode, actionHint: unknown): CatalogFault {
  return code === 'PROVIDER_UNAVAILABLE' && actionHint === 'install-tool'
    ? new CatalogFault(code, `请在星芒里重新安装 ${displayNames[id]}。`, true)
    : new CatalogFault(code)
}

function failure(fault: CatalogFault): UiResult<never, ChatErrorCode> {
  const safe = toChatUiError(mapErrorToNativeChatError({ code: fault.code }))
  return {
    ok: false,
    error: { ...safe, customerMessage: fault.message, ...(fault.reinstall ? { retryable: false, actionHint: 'install-tool' } : {}) },
  }
}

export function createNativeChatCatalog(deps: NativeChatCatalogDeps): NativeChatCatalog {
  function current(lease: UiAccountLease): boolean {
    try { return deps.isCurrent(lease) } catch { return false }
  }

  function withFiles(lease: UiAccountLease, options: ChatProviderOptionsSnapshot, ids: readonly string[] = []): ChatProviderOptionsSnapshot {
    if (!deps.attachments) return options
    const model = options.models.find(item => item.id === options.selectedModelId)
    return { ...options, attachmentLimits: deps.attachments.limits(), attachmentWarnings: deps.attachments.warnings(lease, model, ids) }
  }

  function check(lease: UiAccountLease): void {
    if (!current(lease)) throw new CatalogFault('ACCOUNT_SWITCHED')
  }

  async function scoped<T>(work: (lease: UiAccountLease) => Promise<T>, expected?: UiAccountLease): CatalogResult<T> {
    let lease: UiAccountLease | null = null
    try {
      const active = expected === undefined ? deps.getLease() : expected
      if (!active || (active.siteId !== 'xm' && active.siteId !== 'api')
        || !Number.isSafeInteger(active.userId) || active.userId <= 0
        || !Number.isSafeInteger(active.sessionRevision) || active.sessionRevision < 0) {
        throw new CatalogFault('UNAUTHENTICATED')
      }
      lease = Object.isFrozen(active) ? active : Object.freeze({ siteId: active.siteId, userId: active.userId, sessionRevision: active.sessionRevision })
      check(lease)
      const data = await work(lease)
      check(lease)
      return { ok: true, data }
    } catch (error) {
      if (lease && !current(lease)) return failure(new CatalogFault('ACCOUNT_SWITCHED'))
      return failure(error instanceof CatalogFault ? error : new CatalogFault('CONVERSATION_READ_FAILED'))
    }
  }

  const known = new Map<string, { readonly id: ServiceProviderId; readonly at: number; readonly answer: Promise<ChatProviderOption>; answered: boolean }>()

  const unread = new Set<ServiceProviderId>()

  function forget(id?: ServiceProviderId): void {
    for (const [key, entry] of known) {
      if (!id || entry.id === id) known.delete(key)
    }
    deps.forgetTool?.(id)
    if (id) unread.delete(id)
    else unread.clear()
  }

  function probe(
    lease: UiAccountLease, id: ServiceProviderId, folder?: string, selection?: ServicePreferences, resume?: DeepSeekResume,
  ): Promise<ChatProviderOption> {
    // Only a previous session may offer its own model while its payer still
    // needs confirmation. Never share that answer with a new conversation.
    const key = JSON.stringify([lease.siteId, lease.userId, lease.sessionRevision, id, folder ?? null, resume ?? null])
    const now = Date.now()
    const previous = known.get(key)
    if (previous && now >= previous.at && now - previous.at < knownFor) {
      if ((!selection && !resume) || id !== 'dsh') return previous.answer
      // Reuse the installed tool's capabilities, never the account's choice of
      // payer or wire spelling for a new turn. Do not restart the tool to check a rename.
      return previous.answer.then(async provider => {
        check(lease)
        const offered = await accountModels(lease, id, resume)
        const models = offeredModels(id, provider.models, offered)
        // The account may have resolved an ambiguity since the last probe.
        // A newly available model needs its own capabilities before we can send.
        const requested = selection?.modelId ?? resume?.modelId
        if (requested && offered.some(name => sameChatModel(id, name, requested))
          && !models.some(model => sameChatModel(id, model.id, requested))) {
          if (known.get(key) === previous) known.delete(key)
          return probe(lease, id, folder, undefined, resume)
        }
        if (!models.length) throw new CatalogFault('MODEL_UNAVAILABLE')
        return { ...provider, models }
      })
    }
    const entry = { id, at: now, answer: ask(lease, id, folder, resume), answered: false }
    known.set(key, entry)
    // A tool that could not answer is asked again next time.
    entry.answer.then(() => { entry.answered = true }, () => { if (known.get(key) === entry) known.delete(key) })
    for (const [other, { at }] of known) {
      if (now - at >= knownFor) known.delete(other)
    }
    return entry.answer
  }

  async function assertDeepSeekOn(lease: UiAccountLease, id: ServiceProviderId): Promise<void> {
    if (id !== 'dsh' || !await deps.isDeepSeekOff?.()) return
    check(lease)
    throw new CatalogFault('MODEL_UNAVAILABLE', deepSeekOffMessage)
  }

  async function ask(lease: UiAccountLease, id: ServiceProviderId, folder?: string, resume?: DeepSeekResume): Promise<ChatProviderOption> {
    check(lease)
    // Before the tool is asked: a broken tool must not hide that DeepSeek is off for everyone.
    await assertDeepSeekOn(lease, id)
    let native: NativeChatResult<NativeChatProviderOptions>
    try {
      native = await (resume ? deps.readOptions(lease, id, folder, resume) : deps.readOptions(lease, id, folder))
    } catch (error) {
      if (error instanceof NativeChatAdapterError && isChatErrorCode(error.code)) throw toolFault(id, error.code, error.actionHint)
      throw new CatalogFault('PROVIDER_UNAVAILABLE')
    }
    check(lease)
    if (!native.ok) {
      const code = isChatErrorCode(native.error.code) ? native.error.code : 'PROVIDER_UNAVAILABLE'
      if (code !== 'TOOL_NOT_INSTALLED') throw toolFault(id, code, native.error.actionHint)
    }
    const models = await accountModels(lease, id, resume)
    // Checked last: do not send the customer to install a tool this account cannot use.
    if (!native.ok) throw new CatalogFault('TOOL_NOT_INSTALLED')
    return availableProvider(id, native.data, models)
  }

  // The page can only say that it failed. Whoever helps the customer has to see why.
  function noteUnread(providerId: ServiceProviderId, error: unknown): void {
    const reason = error instanceof NativeChatAdapterError ? `${error.code} ${error.message}` : 'UNKNOWN'
    try { deps.log?.('native-chat.account-models.failed', { providerId, reason }) } catch { /* Keep the original error. */ }
  }

  async function accountModels(lease: UiAccountLease, id: ServiceProviderId, resume?: DeepSeekResume): Promise<readonly string[]> {
    let models: readonly string[]
    try {
      models = await (resume ? deps.listAccountModels(lease, id, resume) : deps.listAccountModels(lease, id))
      unread.delete(id)
    } catch (error) {
      if (current(lease) && !(error instanceof NativeChatAdapterError && accountAnswered.has(error.code))) unread.add(id)
      else unread.delete(id)
      if (current(lease)) noteUnread(id, error)
      // Also when the tool is missing: until the account answers, nobody knows whether
      // installing it would be of any use.
      if (error instanceof NativeChatAdapterError && isChatErrorCode(error.code)) {
        const { code, message } = error
        const known = (code === 'NETWORK_ERROR' && message === networkFailureMessages.offline)
          || (code === 'MODEL_UNAVAILABLE' && message === chatGroupUnavailableMessage)
          || (code === 'TOOL_NOT_CONFIGURED' && (message === chatKeyDisabledMessage || message === relayQuotaFailureMessages.keyInvalid))
        throw new CatalogFault(code, known ? message : undefined)
      }
      throw new CatalogFault('NETWORK_ERROR', '暂时无法读取当前账号的可用模型，请稍后重试。')
    }
    check(lease)
    if (!Array.isArray(models) || models.some((entry) => typeof entry !== 'string')) {
      throw new CatalogFault('PROVIDER_RESPONSE_FAILED', '暂时无法读取当前账号的可用模型，请稍后重试。')
    }
    if (models.length === 0) {
      noteUnread(id, new NativeChatAdapterError('MODEL_UNAVAILABLE', '账号答复里没有这个工具能用的型号'))
      await assertDeepSeekOn(lease, id)
      if (id === 'dsh') throw new CatalogFault('MODEL_UNAVAILABLE', '当前无法确认 DeepSeek 模型的付款分组，请重新选择可用模型。')
      throw new CatalogFault('TOOL_NOT_CONFIGURED', '当前账号没有可供这个工具使用的模型。')
    }
    return models
  }

  async function probeForList(lease: UiAccountLease, id: ServiceProviderId): Promise<ChatProviderOption> {
    const answer = probe(lease, id)
    let timer: ReturnType<typeof setTimeout> | undefined
    const tooLong = new Promise<null>((resolve) => { timer = setTimeout(resolve, listWaitMs, null) })
    try {
      const first = await Promise.race([answer, tooLong])
      if (first) return first
    } finally {
      clearTimeout(timer)
    }
    answer.then(() => { if (current(lease)) deps.answeredLate?.() }, () => undefined)
    throw new CatalogFault('PROVIDER_UNAVAILABLE')
  }

  async function entries(lease: UiAccountLease): Promise<ChatProviderOption[]> {
    return Promise.all(providers.map(async (id) => {
      try {
        return await probeForList(lease, id)
      } catch (error) {
        check(lease)
        const fault = error instanceof CatalogFault ? error : new CatalogFault('PROVIDER_UNAVAILABLE')
        if (fault.code === 'ACCOUNT_SWITCHED' || fault.code === 'UNAUTHENTICATED') throw fault
        return emptyProvider(id, fault)
      }
    }))
  }

  function snapshot(
    lease: UiAccountLease,
    items: readonly ChatProviderOption[],
    selection: ChatDefaultProviderSnapshot,
  ): ChatProviderCatalogSnapshot {
    const { folderId, displayName, isDefaultWorkspace } = deps.defaultProjectFolder(lease)
    return {
      lease, providers: items, defaultProviderId: selection.defaultProviderId,
      missingDefaultProviderNotice: selection.missingNotice, refreshedAt: selection.updatedAt,
      attachmentLimits: deps.attachments?.limits() ?? catalogAttachmentLimits(), defaultProjectFolder: { folderId, displayName, isDefaultWorkspace },
    }
  }

  async function catalog(lease: UiAccountLease, input?: { readonly includeUnverified?: boolean }) {
    const view = request(input === undefined ? { includeUnverified: false } : input, ['includeUnverified'])
    if (view.includeUnverified !== undefined && typeof view.includeUnverified !== 'boolean') invalid()
    const items = (await entries(lease)).filter((entry) => view.includeUnverified || entry.homepageFeatured)
    check(lease)
    const index = await deps.store.read(lease)
    check(lease)
    return { items, selection: selectDefault(items, index.defaultProviderId, deps.now()) }
  }

  return {
    forget,
    forgetUnanswered() {
      for (const [key, { answered }] of known) if (!answered) known.delete(key)
    },
    lacksAccountModels: () => unread.size > 0,
    async accountAnswers(lease) {
      const [id] = unread
      if (!id) return true
      return deps.listAccountModels(lease, id).then(() => true, () => false)
    },
    listProviders(input) {
      return scoped(async (lease) => {
        const { items, selection } = await catalog(lease, input)
        check(lease)
        return snapshot(lease, items, selection)
      })
    },
    getDefaultProvider(input) {
      return scoped(async (lease) => (await catalog(lease, input)).selection)
    },
    setDefaultProvider(input) {
      return scoped(async (lease) => {
        const id = providerId(request(input, ['providerId']).providerId)
        const items = await entries(lease)
        check(lease)
        const selected = selectDefault(items, id, deps.now())
        if (selected.defaultProviderId !== id) throw new CatalogFault('PROVIDER_UNAVAILABLE')
        const next = snapshot(lease, items, selected)
        await deps.store.update(lease, (draft) => {
          check(lease)
          draft.defaultProviderId = id
        })
        check(lease)
        deps.emit({ type: 'default-provider-changed', sessionRevision: lease.sessionRevision, snapshot: selected })
        check(lease)
        deps.emit({ type: 'providers-changed', sessionRevision: lease.sessionRevision, snapshot: next })
        return selected
      })
    },
    getProviderOptions(input) {
      return scoped(async (lease) => {
        const query = request(input, ['providerId', 'conversationId', 'pendingAttachmentIds'])
        const id = providerId(query.providerId)
        if (query.conversationId !== undefined && !isCatalogId(query.conversationId)) invalid()
        attachmentIds(query.pendingAttachmentIds)
        const index = await deps.store.read(lease)
        check(lease)
        const conversation = query.conversationId === undefined ? undefined
          : index.conversations.find((entry) => entry.conversationId === query.conversationId)
        if (query.conversationId !== undefined) {
          // A stored path alone is never authorization to run a capability probe there.
          if (!conversation || conversation.providerId !== id || !await deps.verifyProject(lease, conversation)) {
            throw new CatalogFault('CONVERSATION_NOT_FOUND')
          }
          check(lease)
          if (conversation.billingSourceKind !== 'xingmang-account') throw new CatalogFault('UNSUPPORTED')
        }
        const provider = await probe(lease, id, conversation?.projectPath, undefined, deepSeekResumeFor(conversation))
        const saved = conversation ?? index.defaults[id] ?? buildPreferences(null, query, deps.now())
        const selected = resolvePreferences(provider, saved, query, 'preview')
        const options = id === 'dsh' && conversation?.modelId === null
          ? { ...selected, modelId: null, reasoningEffort: null } : selected
        return withFiles(lease, buildOptions(provider, options), query.pendingAttachmentIds)
      })
    },
    getDefaults(input) {
      return scoped(async (lease) => {
        const id = providerId(request(input, ['providerId']).providerId)
        const provider = await probe(lease, id)
        check(lease)
        const index = await deps.store.read(lease)
        const changes = { providerId: id }
        const saved = index.defaults[id] ?? buildPreferences(null, changes, deps.now())
        return resolvePreferences(provider, saved, changes, 'preview')
      })
    },
    updateDefaults(input) {
      return scoped(async (lease) => {
        const changes = parseChanges(input)
        const id = providerId(changes.providerId)
        const provider = await probe(lease, id)
        check(lease)
        // Merge against the latest draft inside the account store's serialized update.
        const defaults = await deps.store.update(lease, (draft) => {
          check(lease)
          const saved = buildPreferences(draft.defaults[id] ?? null, changes, deps.now())
          const result = resolvePreferences(provider, saved, changes, 'preview')
          draft.defaults[id] = saved
          return result
        })
        check(lease)
        deps.emit({ type: 'defaults-changed', sessionRevision: lease.sessionRevision, defaults })
        return defaults
      })
    },
    resolve(lease, id, base, input, folder, context) {
      return scoped(async (owner) => {
        const changes = parseChanges(input)
        if (providerId(changes.providerId) !== id) invalid()
        const saved = buildPreferences(base, changes, deps.now())
        if (changes.modelId !== undefined && !sameChatModel(id, base?.modelId ?? null, changes.modelId) && changes.reasoningEffort === undefined) {
          saved.reasoningEffort = null
        }
        const automation = context === 'automation'
        const provider = await probe(owner, id, folder, saved, automation ? undefined : context)
        const selected = resolvePreferences(provider, saved, changes, automation ? 'automation' : 'execute')
        return withFiles(owner, buildOptions(provider, selected), changes.pendingAttachmentIds)
      }, lease)
    },
  }
}
