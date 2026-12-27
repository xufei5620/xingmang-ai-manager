import type { AccountStartupGate } from '../account-startup-gate'
import { createAccountAdapter, type AccountAdapterOptions, type AccountRealmPort } from '../adapters/account'
import type { AccountDomainService } from '../ui-bridge/contract'

export interface UiAccountHostOptions extends Omit<AccountAdapterOptions, 'realmAccounts'> {
  readonly realmAccounts: AccountRealmPort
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

/**
 * 1.0 的账号服务。登录本身在 adapters/account.ts；这里补上经典界面在 ipc/handlers/account.ts
 * 里替每次登录、换号、退出多做的两件事，两个界面换账号以后留下的东西才一样。
 */
export function createUiAccountHost(options: UiAccountHostOptions): UiAccountHost {
  const { realmAccounts, stopAccountWork, clearSkillSecrets, startup, ...adapterOptions } = options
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
        return service.getSession()
      },
      login: clearsSkillSecrets((input) => service.login(input)),
      submitTwoFactorCode: clearsSkillSecrets((input) => service.submitTwoFactorCode(input)),
      reauthenticate: clearsSkillSecrets((input) => service.reauthenticate(input)),
      register: clearsSkillSecrets((input) => service.register(input)),
      resetPassword: clearsSkillSecrets((input) => service.resetPassword(input)),
      switchSavedAccount: clearsSkillSecrets((input) => service.switchSavedAccount(input)),
      async logout() {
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
