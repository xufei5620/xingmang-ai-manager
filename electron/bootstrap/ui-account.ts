import type { AccountStartupGate } from '../account-startup-gate'
import { createAccountAdapter, type AccountAdapterOptions, type AccountRealmPort } from '../adapters/account'
import { accountErr, accountNetworkReason, accountOk, type AccountDomainError, type AccountResult } from '../adapters/account-scope'
import { buildProblemCode } from '../problem-reports/codes'
import { countUnsavedWorks } from '../quit-blocking-tasks'
import type { AccountDomainService } from '../ui-bridge/contract'
import type { AccountLoginResult } from '../ui-bridge/core/account-contract'
import type { UiDomainActiveWork } from './ui-domains/types'

export interface UiAccountHostOptions extends Omit<AccountAdapterOptions, 'realmAccounts'> {
  readonly realmAccounts: AccountRealmPort
  readonly activeWork?: () => readonly UiDomainActiveWork[]
  readonly startup?: { readonly gate: AccountStartupGate; readonly settled: Promise<void> }
  /** 客户点退出时，先停掉这个账号还在做的事、关掉付款窗口。 */
  stopAccountWork(): void
  /** 画图技能的密钥是上一个账号自己的，换了人、退出就清。自己收住错误，不抛。 */
  clearSkillSecrets(): Promise<void>
}

export interface UiAccountHost {
  readonly service: AccountDomainService
  onSessionChanged(): void
  dispose(): void
}

function loginFailureReason(error: AccountDomainError) {
  switch (error.code) {
    case 'NETWORK_ERROR':
      switch (accountNetworkReason(error)) {
        case 'timeout': return 'timeout'
        case 'proxy': return 'proxy'
        case 'tls':
        case 'certDate': return 'certificate'
        default: return 'unreachable'
      }
    case 'INVALID_CREDENTIALS': return error.storedCredentialUnavailable ? null : 'authentication'
    case 'TWO_FACTOR_INVALID_CODE':
    case 'SAVED_ACCOUNT_EXPIRED':
    case 'SESSION_EXPIRED': return 'authentication'
    // 没有待验证的请求也会报超时，连点两下也会报忙。无法确认就不编号。
    default: return null
  }
}

function withLoginProblem<T>(result: AccountResult<T>): AccountLoginResult<T> {
  if (result.ok) return result
  const reason = loginFailureReason(result.error)
  if (!reason) return result
  const problemCode = buildProblemCode({ kind: 'login', target: 'app', reason })
  return problemCode ? { ok: false, error: { ...result.error, problemCode } } : result
}

/**
 * 1.0 的账号服务。登录本身在 adapters/account.ts；这里补上经典界面在 ipc/handlers/account.ts
 * 里替每次登录、换号、退出多做的两件事，两个界面换账号以后留下的东西才一样。
 */
export function createUiAccountHost(options: UiAccountHostOptions): UiAccountHost {
  const { realmAccounts, activeWork, stopAccountWork, clearSkillSecrets, startup, ...adapterOptions } = options
  const adapter = createAccountAdapter({ realmAccounts, ...adapterOptions, startupPending: startup?.gate.pending })
  // 没有保存的登录时，账号本身没有变化，也要让提前放行的页面离开「恢复中」。
  if (startup?.gate.pending()) void startup.settled.then(() => adapter.onSessionChanged())
  const { service } = adapter

  function currentOwner(): string | null {
    const state = realmAccounts.client.getSessionState()
    if (!state.authenticated || !state.account) return null
    return `${realmAccounts.client.getActiveSiteId?.() ?? realmAccounts.getSiteId()}:${state.account.userId}`
  }

  // 只看人变没变，不看这次成没成：密码对、两步验证没过，人没变就不清；
  // 登录报了错但人已经换掉的，照样清。
  function clearsSkillSecrets<TArgs extends unknown[], TResult>(run: (...args: TArgs) => Promise<TResult>): (...args: TArgs) => Promise<TResult> {
    return async (...args) => {
      const previousOwner = currentOwner()
      const result = await run(...args)
      if (previousOwner !== null && previousOwner !== currentOwner()) await clearSkillSecrets()
      return result
    }
  }

  return {
    service: {
      ...service,
      async getSession() {
        if (startup?.gate.pending()) await startup.gate.released
        const result = await service.getSession()
        if (!result.ok || !result.data.authenticated || !activeWork) return result
        // 消息有没有发出去还说不准，不能当成换账号就能停下的任务。只报条数，不带原文。
        const work = activeWork()
        const unconfirmedMessageCount = work.reduce((total, item) => item.message === 'maybe-sent' ? total + item.count : total, 0)
        const runningWork = work
          .filter(item => item.count > 0 && !item.message && (!item.unsaved || countUnsavedWorks([item]) > 0))
          .map(({ label, count, mayCost, keepsRunning, unsaved, mayStop }) => ({
            label, count, mayCost,
            ...(keepsRunning ? { keepsRunning } : {}),
            ...(unsaved ? { unsaved } : {}),
            ...(mayStop ? { mayStop } : {}),
          }))
        return accountOk({ ...result.data, runningWork, ...(unconfirmedMessageCount > 0 ? { unconfirmedMessageCount } : {}) })
      },
      login: clearsSkillSecrets(async (input) => withLoginProblem(await service.login(input))),
      submitTwoFactorCode: clearsSkillSecrets(async (input) => withLoginProblem(await service.submitTwoFactorCode(input))),
      reauthenticate: clearsSkillSecrets(async (input) => withLoginProblem(await service.reauthenticate(input))),
      register: clearsSkillSecrets((input) => service.register(input)),
      resetPassword: clearsSkillSecrets((input) => service.resetPassword(input)),
      switchSavedAccount: clearsSkillSecrets(async (input) => withLoginProblem(await service.switchSavedAccount(input))),
      async logout() {
        if (realmAccounts.isTransitioning?.()) return accountErr('BUSY', undefined, { retryable: true, actionHint: 'retry' })
        stopAccountWork()
        const result = await service.logout()
        if (result.ok) await clearSkillSecrets()
        return result
      },
    },
    onSessionChanged: () => adapter.onSessionChanged(),
    dispose: () => adapter.dispose(),
  }
}
