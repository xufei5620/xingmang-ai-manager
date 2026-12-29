import { installAccountGateErrorName, installAccountGateMessages, type InstallAccountGate } from './install-account-gate-copy'
import type { NewApiBalance, NewApiSubscriptionSelf } from './new-api-client'
import { resolveUsableSubscription } from './subscription-summary'

/**
 * 装工具之前、从星芒存储桶下安装包之前，看一眼当前账号（yoyo 2026-12-13：「要有余额能下载」「不让装」）。
 *
 * - allowed：登录着，钱包余额大于 0，或者有在用的订阅（历史账号的订阅额度也算），跟首页 homeWalletEmpty 同一个算法。
 * - login-required：没登录。不让装。
 * - balance-empty：登录着，余额为 $0 也没有在用的订阅。不让装。
 * - unknown：余额或订阅一时读不到（断网、账号站维护、读的途中换了人）。照常让装，但不走桶：桶只给确认有余额的。
 */
export type InstallAccountVerdict = 'allowed' | 'login-required' | 'balance-empty' | 'unknown'

/** 主进程拦下时抛它；名字和那两句话跟着 IPC 过去，界面照整句认（install-account-gate-copy.ts）。 */
export class InstallAccountGateError extends Error {
  constructor(readonly gate: InstallAccountGate) {
    super(installAccountGateMessages[gate])
    this.name = installAccountGateErrorName
  }
}

export interface InstallAccountVerdictInput {
  signedIn: boolean
  /** 读不到给 null。 */
  balance: Pick<NewApiBalance, 'quota' | 'quotaPerUnit'> | null
  supportsSubscriptions: boolean
  /** 读不到给 null；没读（余额够、或这个站没有订阅）给 undefined。 */
  subscription?: Pick<NewApiSubscriptionSelf, 'billingPreference' | 'activeSubscriptions'> | null
  now: number
}

export function resolveInstallAccountVerdict(input: InstallAccountVerdictInput): InstallAccountVerdict {
  if (!input.signedIn) return 'login-required'
  // 首页按 quota / quotaPerUnit 算美元，quotaPerUnit 不对就算不出来，也不说「余额为 $0」。
  if (!input.balance || !(input.balance.quotaPerUnit > 0) || !Number.isFinite(input.balance.quota)) return 'unknown'
  if (input.balance.quota > 0) return 'allowed'
  if (!input.supportsSubscriptions) return 'balance-empty'
  if (input.subscription === null || input.subscription === undefined) return 'unknown'
  return resolveUsableSubscription(input.subscription, { now: input.now, quotaPerUnit: input.balance.quotaPerUnit }) ? 'allowed' : 'balance-empty'
}

/** 余额够了就不用再读订阅：只有余额为 $0、这个站又有订阅时才要去读。 */
export function installAccountVerdictNeedsSubscription(input: Omit<InstallAccountVerdictInput, 'subscription'>): boolean {
  return input.signedIn && input.supportsSubscriptions && input.balance !== null && input.balance.quotaPerUnit > 0
    && Number.isFinite(input.balance.quota) && input.balance.quota <= 0
}

export interface InstallAccountCheckDependencies {
  /** 当前登录的是谁（站点加 userId），没登录给 null。换了人，记着的那次「有余额」作废。 */
  accountScope(): string | null
  supportsSubscriptions(): boolean
  readBalance(): Promise<Pick<NewApiBalance, 'quota' | 'quotaPerUnit'>>
  readSubscription(): Promise<Pick<NewApiSubscriptionSelf, 'billingPreference' | 'activeSubscriptions'>>
  /** 开机恢复登录那一下（main.ts 的 accountSessionReady）：没恢复完就判「没登录」会把老客户挡在门外，先等它。 */
  sessionSettled?(): Promise<unknown>
  /**
   * 登录还留在本机、只是一时没连上账号站（开机恢复联不上、隔一会儿再试的那一阵）：不算没登录，
   * 算读不到余额，照样让装、不走桶。
   */
  sessionPending?(): boolean
  now?(): number
  /** 余额、订阅每一读最多等多久；等不来算读不到。 */
  readTimeoutMs?: number
  /** 等开机恢复登录最多等多久；等不来按手上的登录状态判断。 */
  sessionWaitMs?: number
  /** 「有余额」记多久：下一个大包分几段、断了接着下时不用每段都去问账号站。 */
  allowedTtlMs?: number
}

export interface InstallAccountCheck {
  verdict(): Promise<InstallAccountVerdict>
  /** 没登录、余额为 $0 时抛 InstallAccountGateError；读不到余额照样放行（只是不走桶）。 */
  assertCanInstall(signal?: AbortSignal): Promise<void>
  /** 只有确认有余额（allowed）才给桶里的安装包；读的那一下出错也不给。 */
  allowsBucketObjects(): Promise<boolean>
}

const defaultReadTimeoutMs = 10_000
const defaultSessionWaitMs = 15_000
const defaultAllowedTtlMs = 5 * 60_000

function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('读取账号余额超时')), timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return within(promise, timeoutMs).then(() => undefined, () => undefined)
}

export function createInstallAccountCheck(dependencies: InstallAccountCheckDependencies): InstallAccountCheck {
  const now = dependencies.now ?? Date.now
  const readTimeoutMs = dependencies.readTimeoutMs ?? defaultReadTimeoutMs
  const allowedTtlMs = dependencies.allowedTtlMs ?? defaultAllowedTtlMs
  let allowed: { scope: string; at: number } | null = null
  let inFlight: { scope: string; pending: Promise<InstallAccountVerdict> } | null = null

  async function readVerdict(): Promise<InstallAccountVerdict> {
    const balance = await within(dependencies.readBalance(), readTimeoutMs).catch(() => null)
    const base = { signedIn: true, balance, supportsSubscriptions: dependencies.supportsSubscriptions(), now: now() }
    const subscription = installAccountVerdictNeedsSubscription(base)
      ? await within(dependencies.readSubscription(), readTimeoutMs).catch(() => null)
      : undefined
    return resolveInstallAccountVerdict({ ...base, subscription })
  }

  async function verdict(signal?: AbortSignal): Promise<InstallAccountVerdict> {
    signal?.throwIfAborted()
    if (dependencies.sessionSettled) await settleWithin(dependencies.sessionSettled(), dependencies.sessionWaitMs ?? defaultSessionWaitMs)
    signal?.throwIfAborted()
    const scope = dependencies.accountScope()
    if (!scope) return dependencies.sessionPending?.() === true ? 'unknown' : 'login-required'
    const cached = allowed
    if (cached && cached.scope === scope && now() - cached.at >= 0 && now() - cached.at < allowedTtlMs) return 'allowed'
    // 同一个账号同时来的几问（装工具那一下和紧跟着的下载）共用一次读。
    if (inFlight?.scope !== scope) inFlight = { scope, pending: readVerdict() }
    const entry = inFlight
    // 取消时只让后来的人重新查。已经在等的其他工具仍拿原答复，但旧答复不能再改缓存。
    const detach = () => { if (inFlight === entry) inFlight = null }
    signal?.addEventListener('abort', detach, { once: true })
    try {
      const result = await entry.pending
      signal?.throwIfAborted()
      // 读的这一阵换了人或退出了：读到的是上一个账号的，不算数。
      if (dependencies.accountScope() !== scope) return 'unknown'
      if (inFlight === entry) {
        if (result === 'allowed') allowed = { scope, at: now() }
        else if (allowed?.scope === scope) allowed = null
      }
      return result
    } finally {
      signal?.removeEventListener('abort', detach)
      detach()
    }
  }

  return {
    verdict,
    async assertCanInstall(signal) {
      const result = await verdict(signal)
      if (result === 'login-required') throw new InstallAccountGateError('login')
      if (result === 'balance-empty') throw new InstallAccountGateError('recharge')
    },
    async allowsBucketObjects() {
      return (await verdict().catch((): InstallAccountVerdict => 'unknown')) === 'allowed'
    },
  }
}
