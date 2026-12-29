// 不要改这里。这一份抄自 xingmang/core/access-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 在其他软件里使用当前账号的接入密钥。完整内容只在主进程，界面只拿得到末几位。 */
export interface UiAccessEntry {
  readonly entryId: string
  readonly name: string
  /** 末几位，认不出来是空的。 */
  readonly tail: string
  /** 已使用的金额，单位跟余额一样；没读到是 null。 */
  readonly usedAmount: number | null
  /** 还能用多少美元；不限额或本次未能换算时为 null。 */
  readonly remainingAmount: number | null
  readonly unlimited: boolean
  /** 停用、到期、用完的都不能用。 */
  readonly status: 'enabled' | 'disabled' | 'expired' | 'exhausted'
  /** 一直有效是 null。 */
  readonly expiresAt: string | null
  readonly createdAt?: string
  /** 仅返回本机已核实的用途和自动创建标记。没有本机记录不代表别处没在用。 */
  readonly usage?: { readonly consumers: readonly string[]; readonly automatic: boolean }
}

export interface UiAccessGroups {
  readonly local: boolean
  readonly other: boolean
  readonly stopped: boolean
}

/** 新建时能选的模型范围，由账号决定。 */
export interface UiAccessModelScope {
  readonly scopeId: string
  readonly label: string
}

export interface UiAccessList {
  /** 提交时核对拿到这份列表的账号，避免切换后改到同编号的另一把。 */
  readonly sessionRevision: number
  readonly entries: ReadonlyArray<UiAccessEntry>
  /** 账号里还有没列出来的。 */
  readonly incomplete: boolean
  /** 停用、到期的能不能在这里重新启用。 */
  readonly canEnable: boolean
  readonly canDisable?: boolean
  readonly expandedGroups?: UiAccessGroups
  /** 仅作输入提示，保存时主进程会按当前账号重新核对。 */
  readonly quotaRules?: { readonly unit: number | null; readonly historical: boolean }
}

export interface UiChangeQuotaInput {
  readonly entryId: string
  readonly sessionRevision: number
  /** 不限额必须明确选择，金额留空不能代替。 */
  readonly unlimited: boolean
  readonly remainingAmount: number | null
}

export interface UiCreateAccessInput {
  readonly name: string
  readonly scopeId: string
  /** 从现在起多少天，一直有效是 null。 */
  readonly validDays: 30 | 90 | 365 | null
}

export type UiAccessAddressKind = 'openai' | 'anthropic'

export type UiAccessErrorCode =
  | 'UNAVAILABLE'
  | 'NAME_INVALID'
  /** 请求发出去了但没等到结果，可能已经建好或者删掉，要重新读列表。 */
  | 'UNCONFIRMED'
  /** 还没动手就停下了，原样留着。 */
  | 'REFUSED'
  | 'TEST_FAILED'

export interface UiAccessChangedEvent {
  readonly type: 'access-changed'
  readonly sessionRevision: number
}

export interface AccessDomainService {
  list(): Promise<UiResult<UiAccessList, UiAccessErrorCode>>
  listModelScopes(): Promise<UiResult<ReadonlyArray<UiAccessModelScope>, UiAccessErrorCode>>
  /** 建好了但列表里还找不到时回 null，界面重新读列表。 */
  create(input: UiCreateAccessInput): Promise<UiResult<{ readonly entry: UiAccessEntry | null }, UiAccessErrorCode>>
  changeQuota(input: UiChangeQuotaInput): Promise<UiResult<{ readonly outcome: 'saved' | 'enabled' | 'needs-enable' }, UiAccessErrorCode>>
  enable(input: { readonly entryId: string }): Promise<UiResult<{ readonly enabled: true }, UiAccessErrorCode>>
  disable(input: { readonly entryId: string; readonly sessionRevision: number }): Promise<UiResult<{ readonly disabled: true }, UiAccessErrorCode>>
  saveGroups(input: UiAccessGroups): Promise<UiResult<{ readonly saved: true }, UiAccessErrorCode>>
  /** 正被本机工具使用的不删，回 REFUSED 并说出是哪个工具。 */
  remove(input: { readonly entryId: string }): Promise<UiResult<{ readonly removed: true }, UiAccessErrorCode>>
  /** 主进程直接写剪贴板，60 秒后自动清掉，内容不经过界面。 */
  copyContent(input: { readonly entryId: string }): Promise<UiResult<{ readonly copied: true }, UiAccessErrorCode>>
  copyAddress(input: { readonly kind: UiAccessAddressKind }): Promise<UiResult<{ readonly copied: true }, UiAccessErrorCode>>
  /** 只读一次可用模型的列表，不产生费用。 */
  test(input: { readonly entryId: string }): Promise<UiResult<{ readonly modelCount: number; readonly durationMs: number }, UiAccessErrorCode>>
  subscribe(listener: (event: UiAccessChangedEvent) => void): UiUnsubscribe
}
