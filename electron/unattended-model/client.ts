import type { AiChatMessage } from '../ai-chat-protocol'
import { AiAnswerCutOffError } from '../ai-answer-cut-off'
import { AiChatOnceError, type AiChatService } from '../ai-chat-service'
import type { AccountGroupHints } from '../managed-cli-groups'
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
export type UnattendedModelFailureReason = 'insufficient-balance' | 'unavailable' | 'signed-out' | 'canceled' | 'other'

export class UnattendedModelError extends Error {
  readonly kind: UnattendedModelFailureKind
  readonly reason: UnattendedModelFailureReason

  constructor(kind: UnattendedModelFailureKind, reason: UnattendedModelFailureReason, message: string) {
    super(message)
    this.name = 'UnattendedModelError'
    this.kind = kind
    this.reason = reason
  }
}

export interface UnattendedModelRequest {
  readonly family: ModelFamily
  readonly messages: readonly AiChatMessage[]
  readonly signal: AbortSignal
  /** 请求真正发出去之前等它做完，抛错就不发。在这里把「已交出」写进硬盘。 */
  onHandedOver(): Promise<void>
}

export interface UnattendedModelClient {
  /** 只查有没有型号，不请求模型，不扣费。 */
  listOptions(): Promise<readonly ModelFamilyOption[]>
  /** 只发一次，不带工具，不自动重试。 */
  complete(request: UnattendedModelRequest): Promise<string>
}

export interface UnattendedModelClientOptions {
  readonly chat: Pick<AiChatService, 'completeOnce'>
  readonly listGroups: () => Promise<readonly { readonly name: string }[]>
  readonly listModels: (group: string) => Promise<readonly string[]>
  readonly loadGroupHints?: () => Promise<AccountGroupHints | null>
  readonly siteId?: () => string | undefined
  /** 当前登录的账号和代次，没登录是 null。代次一变，旧请求的结果作废。 */
  readonly currentAccount: () => { readonly userId: number; readonly revision: number } | null
  readonly now?: () => number
}

const firstCharacterTimeoutMs = 180_000
const catalogLifetimeMs = 10 * 60_000

interface Catalog {
  readonly key: string
  readonly loadedAt: number
  readonly found: Promise<{
    readonly targets: ReadonlyMap<ModelFamily, { readonly group: string; readonly model: string }>
    /** 有分组没读出来时是 false。 */
    readonly complete: boolean
  }>
}

export function createUnattendedModelClient(options: UnattendedModelClientOptions): UnattendedModelClient {
  const now = options.now ?? Date.now
  let catalog: Catalog | null = null

  async function findTargets() {
    const [groups, hints] = await Promise.all([options.listGroups(), options.loadGroupHints?.().catch(() => null) ?? null])
    let complete = true
    const listed = new Map<string, Promise<readonly string[]>>()
    function modelsOf(group: string): Promise<readonly string[]> {
      // 一个分组读不出来，不连累别的分组。
      const models = listed.get(group) ?? options.listModels(group).catch(() => {
        complete = false
        return []
      })
      listed.set(group, models)
      return models
    }
    const targets = new Map<ModelFamily, { group: string; model: string }>()
    for (const family of modelFamilies) {
      for (const group of orderFamilyGroups(groups, family, options.siteId?.(), hints)) {
        const model = pickFamilyModel(await modelsOf(group), family)
        if (!model) continue
        targets.set(family, { group, model })
        break
      }
    }
    return { targets, complete }
  }

  function requireAccount() {
    const account = options.currentAccount()
    if (!account) throw new UnattendedModelError('not-sent', 'signed-out', '请先登录')
    return account
  }

  async function loadTargets() {
    const { userId, revision } = requireAccount()
    const key = `${userId}:${revision}`
    if (catalog?.key === key && now() - catalog.loadedAt < catalogLifetimeMs) return (await catalog.found).targets
    const loading: Catalog = { key, loadedAt: now(), found: findTargets() }
    catalog = loading
    loading.found.then(
      // 有分组没读出来，或者一家都没有，都不记着，下次再问。
      ({ targets, complete }) => { if ((!complete || targets.size === 0) && catalog === loading) catalog = null },
      () => { if (catalog === loading) catalog = null },
    )
    return (await loading.found).targets
  }

  async function listOptions(): Promise<readonly ModelFamilyOption[]> {
    const targets = await loadTargets()
    return modelFamilies.map((family) => {
      const available = targets.has(family)
      return { family, displayName: modelFamilyName(family), available, unavailableReason: available ? null : '暂未开放' }
    })
  }

  async function complete({ family, messages, signal, onHandedOver }: UnattendedModelRequest): Promise<string> {
    const account = requireAccount()
    function isCurrent(): boolean {
      const current = options.currentAccount()
      return current?.userId === account.userId && current.revision === account.revision
    }
    let target: { group: string; model: string } | undefined
    try {
      target = (await loadTargets()).get(family)
    } catch {
      throw new UnattendedModelError('not-sent', 'other', '暂时无法连接 AI 服务，请稍后重试')
    }
    if (!target) throw new UnattendedModelError('not-sent', 'unavailable', `当前账号暂时无法使用 ${modelFamilyName(family)}`)
    if (signal.aborted || !isCurrent()) throw new UnattendedModelError('not-sent', 'canceled', '已停止')
    let handedOver = false
    let unsaved = false
    try {
      const answer = await options.chat.completeOnce({
        expectedUserId: account.userId,
        group: target.group,
        model: target.model,
        messages,
        signal,
        connectionTimeoutMs: firstCharacterTimeoutMs,
        async beforeSend() {
          if (!isCurrent()) throw new Error('账号已切换')
          try {
            await onHandedOver()
          } catch (error) {
            unsaved = true
            throw error
          }
          if (!isCurrent()) throw new Error('账号已切换')
          handedOver = true
        },
        billing: { onRelayDispatch(sent) { if (!sent) handedOver = false } },
      })
      if (!isCurrent()) throw new UnattendedModelError('unknown', 'canceled', '已停止')
      return answer
    } catch (error) {
      if (error instanceof UnattendedModelError) throw error
      const rejected = error instanceof AiChatOnceError && (error.answered || error.quota === 'balance')
      const kind = !handedOver ? 'not-sent' : rejected ? 'rejected' : 'unknown'
      if (signal.aborted || !isCurrent()) throw new UnattendedModelError(kind, 'canceled', '已停止')
      if (unsaved) throw new UnattendedModelError('not-sent', 'other', '没能保存，任务没有开始')
      if (error instanceof AiAnswerCutOffError) throw new UnattendedModelError('unknown', 'other', 'AI 的回答不完整')
      if (!(error instanceof AiChatOnceError)) throw new UnattendedModelError(kind, 'other', '暂时无法完成，请稍后重试')
      if (error.code === 'model-unavailable') catalog = null
      const reason = error.quota === 'balance' ? 'insufficient-balance' : error.code === 'model-unavailable' ? 'unavailable' : 'other'
      throw new UnattendedModelError(kind, reason, error.message)
    }
  }

  return { listOptions, complete }
}
