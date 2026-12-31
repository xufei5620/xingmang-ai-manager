import type { AiChatMessage } from '../ai-chat-protocol'
import { AiAnswerCutOffError } from '../ai-answer-cut-off'
import { AiChatOnceError, usualClaudeAnswerTokens, type AiChatService } from '../ai-chat-service'
import { ChatKeyQuotaExhaustedError } from '../chat-credential-coordinator'
import type { AccountGroupHints } from '../managed-cli-groups'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { deepSeekOffMessage } from '../remote-features'
import { modelFamilies, modelFamilyName, orderFamilyGroups, pickFamilyModel, type ModelFamily } from './families'

export interface ModelFamilyOption {
  readonly family: ModelFamily
  readonly displayName: string
  readonly available: boolean
  readonly unavailableReason: string | null
}

/**
 * not-sent：确定没发出去，不会扣费。rejected：对方明确拒绝，不会扣费。
 * unknown：发出去了，结果不明，可能已经扣费，不能自动再发。
 */
export type UnattendedModelFailureKind = 'not-sent' | 'rejected' | 'unknown'
export type UnattendedModelFailureReason = 'insufficient-balance' | 'subscription-limit' | 'unavailable' | 'signed-out' | 'canceled' | 'other'

export class UnattendedModelError extends Error {
  readonly kind: UnattendedModelFailureKind
  readonly reason: UnattendedModelFailureReason

  constructor(kind: UnattendedModelFailureKind, reason: UnattendedModelFailureReason, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UnattendedModelError'
    this.kind = kind
    this.reason = reason
  }
}

export interface ModelTarget {
  readonly group: string
  readonly model: string
}

export interface UnattendedModelRequest {
  readonly family: ModelFamily
  readonly messages: readonly AiChatMessage[]
  readonly signal: AbortSignal
  /** 回答估计要写多长（含思考）。只有 Claude 平时的上限不够写时才用得上。 */
  readonly answerTokens?: number
  /** 请求真正发出去之前等它做完，抛错就不发。在这里把「已交出」和用的型号、分组写进硬盘。 */
  onHandedOver(target: ModelTarget): Promise<void>
}

export interface UnattendedModelClient {
  /** 只查有没有型号，不请求模型，不扣费。 */
  listOptions(): Promise<readonly ModelFamilyOption[]>
  /** 只发一次，不带工具，不自动重试。 */
  complete(request: UnattendedModelRequest): Promise<string>
}

interface ModelAccount {
  readonly userId: number
  readonly epoch: number
  /** 正在切换时不开始新的读写。同一人已付过费的回答仍可接收。 */
  readonly transitioning?: boolean
}

export interface UnattendedModelClientOptions {
  readonly chat: Pick<AiChatService, 'completeOnce'>
  readonly listGroups: () => Promise<readonly { readonly name: string }[]>
  readonly listModels: (group: string) => Promise<readonly string[]>
  readonly loadGroupHints?: () => Promise<AccountGroupHints | null>
  readonly siteId?: () => string | undefined
  /** 状态文件把 DeepSeek 关了：它不列在能选的里，也不发给它。 */
  readonly isDeepSeekOff?: () => Promise<boolean>
  /**
   * 当前登录的账号，没登录是 null。epoch 换了人才加一（换到别人再换回来也加），旧请求的结果随之作废；
   * 同一个人重新登录、续期、输错一次密码都不加，正在等的回答还要用。不要直接传登录代次。
   */
  readonly currentAccount: () => ModelAccount | null
  readonly now?: () => number
}

/** 没人看着的请求自己的字数上限。不能比聊天那一层大，client.test.ts 钉住。 */
export const unattendedModelLimits = { messages: 100, messageLength: 40_000, totalLength: 120_000 } as const

/** 上限写得越高，账号站先占住的余额越多，不能一律往大了写。 */
const maximumClaudeAnswerTokens = 32_000

const unreadReason = '暂时没读到，请重试'
const firstCharacterTimeoutMs = 180_000
const catalogLifetimeMs = 10 * 60_000

interface Catalog {
  readonly key: string
  readonly loadedAt: number
  readonly found: Promise<{
    readonly targets: ReadonlyMap<ModelFamily, ModelTarget>
    /** 每个系列读不到首选分组时的本地提示，不保留服务端原文。 */
    readonly unread: ReadonlyMap<ModelFamily, string>
  }>
}

export function createUnattendedModelClient(options: UnattendedModelClientOptions): UnattendedModelClient {
  const now = options.now ?? Date.now
  let catalog: Catalog | null = null

  function isCurrent(account: ModelAccount, acceptingAnswer = false): boolean {
    const current = options.currentAccount()
    return current?.userId === account.userId && current.epoch === account.epoch && (acceptingAnswer || !current.transitioning)
  }

  function assertActive(account: ModelAccount, signal?: AbortSignal): void {
    if (signal?.aborted || !isCurrent(account)) throw new UnattendedModelError('not-sent', 'canceled', '已停止')
  }

  async function findTargets(account: ModelAccount) {
    async function readHints() {
      assertActive(account)
      return options.loadGroupHints?.().catch(() => null) ?? null
    }
    assertActive(account)
    const [groups, hints] = await Promise.all([options.listGroups(), readHints()])
    assertActive(account)
    const siteId = options.siteId?.()
    const unread = new Map<ModelFamily, string>()
    const listed = new Map<string, Promise<readonly string[]>>()
    function modelsOf(group: string): Promise<readonly string[]> {
      const models = listed.get(group) ?? options.listModels(group)
      listed.set(group, models)
      return models
    }
    const targets = new Map<ModelFamily, ModelTarget>()
    for (const family of modelFamilies) {
      for (const group of orderFamilyGroups(groups, family, siteId, hints)) {
        // 上一组可能等了很久。历史站列型号时还可能签发密钥，必须在取下一组之前拦住旧账号。
        assertActive(account)
        let models: readonly string[]
        try {
          models = await modelsOf(group)
        } catch (error) {
          assertActive(account)
          // 历史账号列模型就要用聊天密钥。保留这把的额度提示，不能换到价格可能不同的分组。
          unread.set(family, error instanceof ChatKeyQuotaExhaustedError ? relayQuotaFailureMessages.keyLimit : unreadReason)
          break
        }
        const model = pickFamilyModel(models, family)
        if (!model) continue
        targets.set(family, { group, model })
        break
      }
    }
    assertActive(account)
    return { targets, unread }
  }

  function requireAccount() {
    const account = options.currentAccount()
    if (!account) throw new UnattendedModelError('not-sent', 'signed-out', '请先登录')
    if (account.transitioning) throw new UnattendedModelError('not-sent', 'canceled', '已停止')
    return account
  }

  async function loadTargets(account: ModelAccount) {
    const { userId, epoch } = account
    const key = `${userId}:${epoch}`
    if (catalog?.key === key && now() - catalog.loadedAt < catalogLifetimeMs) return catalog.found
    const loading: Catalog = { key, loadedAt: now(), found: findTargets(account) }
    catalog = loading
    loading.found.then(
      // 有该用的分组没读出来，或者一家都没有，都不记着，下次再问。
      ({ targets, unread }) => { if ((unread.size > 0 || targets.size === 0) && catalog === loading) catalog = null },
      () => { if (catalog === loading) catalog = null },
    )
    return loading.found
  }

  async function listOptions(): Promise<readonly ModelFamilyOption[]> {
    const account = requireAccount()
    const [{ targets, unread }, deepSeekOff] = await Promise.all([loadTargets(account), options.isDeepSeekOff?.()])
    assertActive(account)
    return modelFamilies.map((family) => {
      const off = family === 'deepseek' && deepSeekOff
      const available = !off && targets.has(family)
      return { family, displayName: modelFamilyName(family), available, unavailableReason: available ? null : off ? '已暂时停用' : unread.get(family) ?? '暂未开放' }
    })
  }

  async function complete({ family, messages, signal, answerTokens = 0, onHandedOver }: UnattendedModelRequest): Promise<string> {
    const account = requireAccount()
    assertActive(account, signal)
    if (messages.length > unattendedModelLimits.messages || messages.some(({ content }) => content.length > unattendedModelLimits.messageLength)
      || messages.reduce((total, { content }) => total + content.length, 0) > unattendedModelLimits.totalLength) {
      throw new UnattendedModelError('not-sent', 'other', '材料过长，请减少')
    }
    const isFamilyOff = async () => family === 'deepseek' && await options.isDeepSeekOff?.() === true
    if (await isFamilyOff()) {
      assertActive(account, signal)
      throw new UnattendedModelError('not-sent', 'unavailable', deepSeekOffMessage)
    }
    let found: Awaited<ReturnType<typeof loadTargets>>
    try {
      found = await loadTargets(account)
    } catch {
      assertActive(account, signal)
      throw new UnattendedModelError('not-sent', 'other', '暂时无法连接 AI 服务，请稍后重试')
    }
    assertActive(account, signal)
    const failure = found.unread.get(family)
    if (failure) throw new UnattendedModelError('not-sent', 'other', failure)
    const target = found.targets.get(family)
    if (!target) throw new UnattendedModelError('not-sent', 'unavailable', `当前账号暂时无法使用 ${modelFamilyName(family)}`)
    let handedOver = false
    let saveFailure: { readonly cause: unknown } | null = null
    let switchedOff = false
    try {
      const answer = await options.chat.completeOnce({
        expectedUserId: account.userId,
        group: target.group,
        model: target.model,
        messages,
        ...(family === 'claude' && answerTokens > usualClaudeAnswerTokens ? { parameters: { maxTokens: Math.min(answerTokens, maximumClaudeAnswerTokens) } } : {}),
        signal,
        connectionTimeoutMs: firstCharacterTimeoutMs,
        async beforeSend() {
          // 读型号、排队等号的时候可能刚好关掉。
          if (await isFamilyOff()) {
            switchedOff = true
            throw new Error(deepSeekOffMessage)
          }
          assertActive(account, signal)
          try {
            await onHandedOver(target)
          } catch (error) {
            saveFailure = { cause: error }
            throw error
          }
          assertActive(account, signal)
        },
        // 真的往外发的那一刻才算交出。写硬盘的时候客户点了停止，这里不会响。
        billing: { onRelayDispatch(sent) { handedOver = sent } },
      })
      if (!isCurrent(account, true)) throw new UnattendedModelError('unknown', 'canceled', '已停止')
      if (answer.trim() === '') throw new UnattendedModelError('unknown', 'other', 'AI 没有给出回答')
      return answer
    } catch (error) {
      if (error instanceof UnattendedModelError) throw error
      const rejected = error instanceof AiChatOnceError && (error.answered || error.quota === 'balance')
      const kind = !handedOver ? 'not-sent' : rejected ? 'rejected' : 'unknown'
      if (signal.aborted || !isCurrent(account, handedOver)) throw new UnattendedModelError(kind, 'canceled', '已停止')
      if (switchedOff) throw new UnattendedModelError('not-sent', 'unavailable', deepSeekOffMessage)
      if (saveFailure) throw new UnattendedModelError('not-sent', 'other', '无法保存运行记录，本次未发送', saveFailure)
      if (error instanceof AiAnswerCutOffError) throw new UnattendedModelError('unknown', 'other', 'AI 的回答不完整')
      if (!(error instanceof AiChatOnceError)) throw new UnattendedModelError(kind, 'other', '暂时无法完成，请稍后重试')
      const unavailable = error.code === 'model-unavailable' || error.modelRefused
      if (unavailable) catalog = null
      const reason = error.quota === 'balance' ? 'insufficient-balance'
        : error.quota === 'subscription' ? 'subscription-limit'
        : error.quota === 'unavailable' || unavailable ? 'unavailable' : 'other'
      throw new UnattendedModelError(kind, reason, error.message)
    }
  }

  return { listOptions, complete }
}
