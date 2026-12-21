import path from 'node:path'
import { app, net } from 'electron'
import { createAccountRestoreRetry } from '../../../../electron/account-restore-retry'
import { createAccountStartupGate } from '../../../../electron/account-startup-gate'
import { createAccountWorkGate } from '../../../../electron/account-work-gate'
import { AppSettingsStore } from '../../../../electron/app-settings'
import { createAccountClientFactory, createAccountStorage } from '../../../../electron/bootstrap/accounts'
import type { AccountSessionState } from '../../../../electron/ipc-contract'
import { accountSiteFor } from '../../../../electron/package-site'
import { createPaymentOrderStatusReader } from '../../../../electron/payment-status-reader'
import { createPaymentWindowController, resolvePaymentAccountOwner, resolvePaymentAppLaunchScheme } from '../../../../electron/payment-window'
import { RealmAccountError } from '../../../../electron/realm-account'
import { createRealmAccountService, type RealmAccountService } from '../../../../electron/realm-account-service'
import type { OrcaRealmOptions } from './index'
import { createOrcaRealmRoutes } from './routes'

/** Main-process services only. The renderer can receive the two event DTOs,
 * never this object or a raw server checkout. */
export function createRealmRuntime(options: OrcaRealmOptions) {
  const { dataDir, runtimeLog } = options
  const accountSite = accountSiteFor(options.packageSite)
  let disposed = false
  function assertLive(): void {
    if (disposed) throw new RealmAccountError('STALE')
  }
  function publish(session: AccountSessionState): void {
    if (disposed) return
    try { options.onSessionChanged(session) }
    catch { runtimeLog.log('warn', 'account', 'session.notify.failed', '未能通知工作台刷新登录状态') }
  }
  const settingsStore = new AppSettingsStore(path.join(dataDir, 'settings.json'),
    app.isPackaged ? undefined : path.join(dataDir, 'tool-home'))
  const { vault, credentialPersistence, savedAccounts, accountSessionStore } = createAccountStorage({
    managerDataDirectory: dataDir,
    runtimeLog,
    linuxPasswordStore: null,
    onVaultRecovered: () => { if (!disposed) options.onVaultRecovered?.() },
  })
  const routes = createOrcaRealmRoutes(options, accountSite, settingsStore)
  const createClient = createAccountClientFactory({ vault, routes, runtimeLog })
  const realmAccounts: RealmAccountService = createRealmAccountService({
    vault,
    accountSite,
    createClient(siteId, onSessionChange) {
      assertLive()
      if (siteId === accountSite) return createClient(siteId, onSessionChange)
      // Both packages publish their terms at the XM site. Expose exactly that
      // public method to the history package, never a cross-realm login client.
      if (siteId !== 'solov') throw new RealmAccountError('OTHER_PACKAGE')
      const legal = createClient(siteId, onSessionChange)
      return { ...legal, client: new Proxy(legal.client, {
        get(target, property) {
          if (property !== 'getLegalDocument') throw new RealmAccountError('OTHER_PACKAGE')
          return target.getLegalDocument
        },
      }) }
    },
    // Only the Orca data directory participates. Never import the standalone
    // application's accounts or fall back to unencrypted session files.
    legacy: credentialPersistence === 'durable' ? {
      list: () => savedAccounts.list(),
      getSession: (id, origin) => savedAccounts.getSession(id, origin),
      readActive: () => accountSessionStore.read(),
    } : undefined,
    async quiesce() {
      assertLive()
      paymentWindow.suspend(paymentOwner())
      accountWork.abortQueued()
      await options.onBeforeAccountChange?.()
      await accountWork.whenIdle()
      assertLive()
    },
    onTransitionSettled() {
      // A failed login may leave the same user's order awaiting confirmation.
      if (!disposed) paymentWindow.resume(paymentOwner())
    },
    onChanged(_site, state) {
      if (disposed) return
      // Expiration can happen in the middle of an ordinary balance request,
      // without a login/logout transition and therefore without quiesce().
      if (!state.authenticated) {
        accountWork.abortQueued()
        paymentWindow.destroy()
      }
      publish(state)
    },
  })
  const accountService = realmAccounts.client
  function assertReady(): void {
    assertLive()
    realmAccounts.assertReady()
  }
  const accountWork = createAccountWorkGate({
    assertReady,
    revision() {
      assertLive()
      const revision = accountService.getSessionRevision?.()
      if (revision === undefined) throw new RealmAccountError('STALE')
      return revision
    },
  })
  function paymentOwner(): string | null {
    return resolvePaymentAccountOwner(realmAccounts.getSiteId(), accountService.getSessionState())
  }
  const paymentWindow = createPaymentWindowController({
    createOrderStatusReader: (tradeNo) => createPaymentOrderStatusReader({
      client: accountService,
      getSiteId: realmAccounts.getSiteId,
      assertReady,
    }, tradeNo),
    proxyMode: () => routes.proxyBypass.active() ? 'direct' : 'system',
    onBlockedNavigation(url) {
      // Checkout URLs may embed signed fields. Log only the recognized app scheme.
      const scheme = resolvePaymentAppLaunchScheme(url)
      runtimeLog.log(scheme ? 'info' : 'warn', 'payment', 'navigation.blocked', '已阻止支付窗口跳转到外部地址', { scheme })
    },
    onTerminalState(event, context) {
      if (disposed) return
      runtimeLog.log('info', 'payment', context.afterClose ? 'order.follow-up' : 'window.terminal',
        '支付窗口已返回订单状态', { status: event.status, hasTradeNo: Boolean(event.tradeNo), confirming: event.confirming === true })
      try { options.onPaymentTerminal?.(event) }
      catch { runtimeLog.log('warn', 'payment', 'terminal.notify.failed', '未能通知工作台刷新订单状态') }
    },
  })
  const retry = createAccountRestoreRetry({
    restore: () => realmAccounts.restoreActive(),
    stalled: () => !disposed && realmAccounts.stalledAccount() !== null,
    onFailure: (error, attempt) => runtimeLog.exception('account', 'session.restore.retry-failed', error, { attempt }),
  })

  // The first restore and both IPC gates share one operation. Never rotate the
  // same saved credential twice if a window mounts while the host starts.
  function beginRestore() {
    const result = disposed ? Promise.resolve(false) : realmAccounts.restoreActive().catch((error: unknown) => {
      if (!disposed) runtimeLog.exception('account', 'session.restore.failed', error)
      return false
    })
    const accountSessionReady = result.then(() => undefined)
    const accountStartupGate = createAccountStartupGate({
      settled: accountSessionReady,
      budgetMs: 3000,
      offline: !net.isOnline(),
      restoringAccount: realmAccounts.restoringAccount,
    })
    void result.then((restored) => {
      if (disposed) return
      retry.schedule()
      if (!restored && !realmAccounts.stalledAccount() && accountStartupGate.releasedEarly()) {
        publish(accountService.getSessionState())
      }
    })
    return { result, accountSessionReady, accountStartupGate }
  }
  let startup: ReturnType<typeof beginRestore> | undefined
  function startupState() {
    return startup ??= beginRestore()
  }
  return {
    accountService,
    realmAccounts,
    accountWork,
    paymentWindow,
    settingsStore,
    credentialPersistence,
    routes,
    get accountSessionReady() { return startupState().accountSessionReady },
    get accountStartupGate() { return startupState().accountStartupGate },
    restore: () => startupState().result,
    dispose() {
      if (disposed) return
      disposed = true
      retry.dispose()
      accountWork.abortQueued()
      routes.dispose()
      // Closing the host must preserve the encrypted login for next launch.
      paymentWindow.destroy()
    },
  }
}
