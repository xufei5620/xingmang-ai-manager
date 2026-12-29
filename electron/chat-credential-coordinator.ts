import { buildCliKeyName, ChatKeyDisabledError, isChatKeyName } from './new-api-client'
import { chatKeyQuotaExhaustedMessage, findAccountKeyById, isKeyQuotaExhaustedMessage } from './account-key-quota'
import { isCappedKeyUsedUp } from './connection-check'
import { selectAiChatModelsForGroup } from './ai-chat-protocol'
import { carryModelProbeFailure, modelProbeFailure } from './ai-request-quota'
import { loadAccountGroupHints, type AccountGroupHints } from './managed-cli-groups'
import type { RelayBackendClient } from './relay-backend'
import type { StoredChatKey } from './chat-key-store'

export interface ChatKeyStoreLike {
  read(userId: number): Promise<StoredChatKey[]>
  captureRevision(): number
  upsert(entry: StoredChatKey, expectedRevision?: number): Promise<boolean>
  remove(userId: number, group: string): Promise<void>
}

export interface ChatModelServiceLike {
  fetchAvailableModels(apiKey: string, options?: { bypassCache?: boolean }): Promise<string[]>
}

export interface PreparedChatGroup {
  group: string
  models: string[]
  keyCreated: boolean
  storageWarning?: string
}

export interface ResolvedChatCredential extends PreparedChatGroup {
  userId: number
  apiKey: string
  keyId: number
  keyName: string
}

export interface ChatCredentialCoordinator {
  listGroups(): ReturnType<RelayBackendClient['listUsableGroups']>
  prepareGroup(group: string, options?: { readonly readOnly: true }): Promise<PreparedChatGroup>
  resolveCredential(group: string): Promise<ResolvedChatCredential>
}

class ChatAccountChangedError extends Error {
  constructor() {
    super('账号已切换，已停止本次 AI 聊天初始化')
    this.name = 'ChatAccountChangedError'
  }
}

function requiredGroup(value: string): string {
  const group = value.trim()
  if (!group || group.length > 128 || /[\x00-\x1F\x7F]/.test(group)) {
    throw new Error('AI聊天分组格式错误')
  }
  return group
}

type ChatAccountService = Pick<RelayBackendClient, 'getSessionState' | 'getSessionRevision'>

function sessionRevision(accountService: Pick<RelayBackendClient, 'getSessionRevision'>): number {
  const revision = accountService.getSessionRevision?.() ?? 0
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0
}

function authenticatedSession(accountService: ChatAccountService): { userId: number; revision: number } {
  const session = accountService.getSessionState()
  const userId = session.account?.userId
  if (!session.authenticated || !userId) throw new Error('请先登录账号')
  return { userId, revision: sessionRevision(accountService) }
}

function assertSameSession(
  accountService: ChatAccountService,
  expectedUserId: number,
  expectedRevision: number,
): void {
  const current = authenticatedSession(accountService)
  if (current.userId !== expectedUserId || current.revision !== expectedRevision) throw new ChatAccountChangedError()
}

// Match the four visible characters in the settings list. Never use a short
// or malformed credential itself as the label when its tail is unavailable.
export function chatKeyDisplayTail(key: string): string | undefined {
  return key.length >= 16 && /^[a-zA-Z0-9_-]{4}$/.test(key.slice(-4)) ? key.slice(-4) : undefined
}

export class ChatKeyQuotaExhaustedError extends Error {
  constructor(readonly keyTail?: string) {
    super(chatKeyQuotaExhaustedMessage)
    this.name = 'ChatKeyQuotaExhaustedError'
  }
}

export const chatKeyStatusUnknownMessage = '未能查询该聊天密钥的当前额度，暂未更换新密钥。请稍后重试。'

export class ChatGroupPreparationRequiredError extends Error {
  constructor() {
    super('当前账号需要先准备绘图密钥。请点「生成」读取模型，不会直接出图。')
  }
}

const inFlightByService = new WeakMap<object, Map<string, Promise<ResolvedChatCredential>>>()

export function createChatCredentialCoordinator(options: {
  accountService: Pick<RelayBackendClient,
    'getSessionState' | 'listUsableGroups' | 'provisionCliKey' | 'getSessionRevision' | 'getActiveSiteId' | 'listKeys' | 'listGroupModels'>
  modelService: ChatModelServiceLike
  keyStore: ChatKeyStoreLike
  /**
   * 服务状态文件里的分组对照（managed-cli-groups.ts）。「画图」那一项列的分组按图片分组挑模型，
   * 站上改了图片分组的本名也认得出。缺省或读不到 = 只认 ai-chat-protocol.ts 里写死的名字。
   */
  loadAccountGroupHints?: () => Promise<AccountGroupHints | null>
}): ChatCredentialCoordinator {
  const { accountService, modelService, keyStore } = options

  async function loadImageGroupNames(): Promise<readonly string[]> {
    const hints = await loadAccountGroupHints({
      getAccountGroupHints: options.loadAccountGroupHints,
      getActiveSiteId: accountService.getActiveSiteId?.bind(accountService),
    })
    return hints?.image ?? []
  }

  async function listGroups(): ReturnType<RelayBackendClient['listUsableGroups']> {
    const { userId, revision } = authenticatedSession(accountService)
    const groups = await accountService.listUsableGroups()
    assertSameSession(accountService, userId, revision)
    return groups.filter((entry) => requiredGroup(entry.name) === entry.name)
  }

  async function resolveOperation(userId: number, revision: number, group: string, readOnly = false): Promise<ResolvedChatCredential> {
    assertSameSession(accountService, userId, revision)
    const [usableGroups, imageGroups] = await Promise.all([
      accountService.listUsableGroups(),
      loadImageGroupNames(),
    ])
    assertSameSession(accountService, userId, revision)
    if (!usableGroups.some((entry) => entry.name === group)) {
      throw new Error(`当前账号不可使用分组「${group}」`)
    }

    const username = accountService.getSessionState().account?.username ?? ''
    // 以前对话按分组复用，缓存里可能是同组工具那把（#1077）：不再用它，下面签一把对话自己的，存回去时顶掉这条。
    const cached = (await keyStore.read(userId)).find((entry) => (
      entry.group === group && isChatKeyName(entry.keyName, username, group)
    ))
    assertSameSession(accountService, userId, revision)
    if (cached) {
      try {
        const models = selectAiChatModelsForGroup(
          group,
          await modelService.fetchAvailableModels(cached.key, { bypassCache: true }),
          imageGroups,
        )
        assertSameSession(accountService, userId, revision)
        return {
          userId,
          group,
          models,
          keyCreated: false,
          apiKey: cached.key,
          keyId: cached.keyId,
          keyName: cached.keyName,
        }
      } catch (error) {
        assertSameSession(accountService, userId, revision)
        const backend = accountService.getActiveSiteId?.() === 'solov-api' ? 'sub2api' : 'new-api'
        const failure = modelProbeFailure(error, backend, 'model-service')
        if (failure && failure.kind !== 'keyInvalid' && failure.kind !== 'keyLimit') throw error
        const message = error instanceof Error ? error.message : String(error)
        // 这把聊天 Key 自己设的上限用完了：换一把新的会悄悄绕过它，所以停在这里。
        if (failure?.kind === 'keyLimit' || isKeyQuotaExhaustedMessage(message)) {
          const limit = new ChatKeyQuotaExhaustedError(chatKeyDisplayTail(cached.key))
          throw failure?.kind === 'keyLimit' ? carryModelProbeFailure(error, limit) : limit
        }
        const invalid = failure?.kind === 'keyInvalid'
        if (readOnly && invalid) throw new ChatGroupPreparationRequiredError()
        // 403 也可能只是权限不够。只认账号里同一把的状态，不能靠报错原文决定停用或补签。
        if (!invalid && !/(?:服务返回|返回)\s*403\b|停用|禁用|disabled/i.test(message)) throw error
        // new-api 用到 0 之后回的 401 和 Key 被删一样，只能去密钥列表里认一下。
        // 列表查不了就分不清是用完还是被删：不能当成「没用完」去换新的（#475），
        // 保留本机这把，让用户稍后再试。
        const record = await findAccountKeyById((query) => {
          assertSameSession(accountService, userId, revision)
          return accountService.listKeys(query)
        }, cached.keyId)
          .catch((cause) => {
            if (cause instanceof ChatAccountChangedError) throw cause
            if (!invalid) throw error
            throw new Error(chatKeyStatusUnknownMessage)
          })
        assertSameSession(accountService, userId, revision)
        if (record?.status === 2) throw new ChatKeyDisabledError()
        if (!invalid) throw error
        if (record && isCappedKeyUsedUp(record)) throw new ChatKeyQuotaExhaustedError(chatKeyDisplayTail(cached.key))
        // 停用提示和账号列表冲突时保留原密钥。只有确实已删或已到期才继续补签。
        if (failure.stopped && record && record.status !== 3) throw error
        // A revoked/expired server key must not poison the local cache. The
        // normal provision flow below reuses another usable key or creates a
        // replacement, and the new secret is encrypted back into the store.
        await keyStore.remove(userId, group)
        assertSameSession(accountService, userId, revision)
      }
    }

    if (readOnly) throw new ChatGroupPreparationRequiredError()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const expectedRevision = keyStore.captureRevision()
      const provisioned = await accountService.provisionCliKey({
        // Sub2API reuses exact name + group. Stable names also recover a key
        // when model probing or local persistence failed after its creation.
        name: accountService.getActiveSiteId?.() === 'solov-api' ? 'xingmang-chat' : buildCliKeyName('xingmang-chat'),
        group,
        purpose: 'chat',
      })
      assertSameSession(accountService, userId, revision)
      const models = selectAiChatModelsForGroup(
        group,
        await modelService.fetchAvailableModels(provisioned.key, { bypassCache: true }),
        imageGroups,
      )
      assertSameSession(accountService, userId, revision)

      let storageWarning: string | undefined
      try {
        const saved = await keyStore.upsert({
          userId,
          group,
          keyId: provisioned.id,
          keyName: provisioned.name,
          key: provisioned.key,
        }, expectedRevision)
        assertSameSession(accountService, userId, revision)
        if (!saved) continue
      } catch (error) {
        if (error instanceof ChatAccountChangedError) throw error
        storageWarning = error instanceof Error ? error.message : '本地分组密钥保存失败'
      }

      return {
        userId,
        group,
        models,
        keyCreated: true,
        apiKey: provisioned.key,
        keyId: provisioned.id,
        keyName: provisioned.name,
        ...(storageWarning ? { storageWarning } : {}),
      }
    }
    throw new Error('AI聊天分组密钥在初始化期间发生变更，请重试')
  }

  function resolveCredential(groupInput: string): Promise<ResolvedChatCredential> {
    const group = requiredGroup(groupInput)
    const { userId, revision } = authenticatedSession(accountService)
    const serviceKey = accountService as object
    let inFlight = inFlightByService.get(serviceKey)
    if (!inFlight) {
      inFlight = new Map()
      inFlightByService.set(serviceKey, inFlight)
    }
    const operationKey = `${userId}:${revision}:${group}`
    const existing = inFlight.get(operationKey)
    if (existing) return existing
    const operation = resolveOperation(userId, revision, group)
    const tracked = operation.finally(() => {
      const current = inFlightByService.get(serviceKey)
      if (current?.get(operationKey) !== tracked) return
      current.delete(operationKey)
      if (current.size === 0) inFlightByService.delete(serviceKey)
    })
    inFlight.set(operationKey, tracked)
    return tracked
  }

  // 菜单要列出每个分组的模型（#1399），但这一步不签密钥（0.2.22 回归审查第 1 条）：new-api 上签一把
  // 要取一次明文，那个接口按出口 IP 20 分钟只给 20 次，和登录、续登录、充值下单共用，十来个分组一起签
  // 就可能把它用光，连登录和余额一起报错。这里用登录态读分组的模型，密钥等客户在这个分组真发第一句话、
  // 出第一张图时由 resolveCredential 签，跟 0.2.21 一样只签用到的那几把。历史账号（Sub2API）没有这个
  // 接口，照旧靠分组的密钥列模型。
  async function prepareGroup(groupInput: string, request?: { readonly readOnly: true }): Promise<PreparedChatGroup> {
    const group = requiredGroup(groupInput)
    if (typeof accountService.listGroupModels !== 'function') {
      // 画布开页和重连只读，不能加入正在补签的那一份，也不能删掉失效缓存。
      if (request?.readOnly) {
        const { userId, revision } = authenticatedSession(accountService)
        const { models } = await resolveOperation(userId, revision, group, true)
        return { group, models, keyCreated: false }
      }
      const { userId: _userId, apiKey: _apiKey, keyId: _keyId, keyName: _keyName, ...safe } = (
        await resolveCredential(group)
      )
      return safe
    }
    const { userId, revision } = authenticatedSession(accountService)
    const [listed, imageGroups] = await Promise.all([
      accountService.listGroupModels(group),
      loadImageGroupNames(),
    ])
    assertSameSession(accountService, userId, revision)
    // GetUserModels answers an empty list for a group the account cannot use:
    // tell that apart from a group that simply has no models, as before.
    if (!listed.length) {
      const usableGroups = await accountService.listUsableGroups()
      assertSameSession(accountService, userId, revision)
      if (!usableGroups.some((entry) => entry.name === group)) throw new Error(`当前账号不可使用分组「${group}」`)
    }
    return { group, models: selectAiChatModelsForGroup(group, listed, imageGroups), keyCreated: false }
  }

  return { listGroups, prepareGroup, resolveCredential }
}
