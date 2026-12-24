import type { WebContents } from 'electron'
import type { IpcRegistrationOptions } from '../../../electron/ipc'
import { ipcChannelPolicies, type IpcInvokeChannel } from '../../../electron/ipc-channel-policy'
import { createIpcHandlerContext, type TrustedIpcHandler } from '../../../electron/ipc/handlers/context'
import { registerSystemHandlers } from '../../../electron/ipc/handlers/system'
import { registerConfigHandlers } from '../../../electron/ipc/handlers/config'
import { registerExternalClientHandlers } from '../../../electron/ipc/handlers/external-clients'
import { registerLaunchHandlers } from '../../../electron/ipc/handlers/launch'
import { registerAntigravityHandlers } from '../../../electron/ipc/handlers/antigravity'
import { registerToolHandlers } from '../../../electron/ipc/handlers/tools'
import { registerSettingsHandlers } from '../../../electron/ipc/handlers/settings'
import { registerAccountHandlers } from '../../../electron/ipc/handlers/account'
import { registerAccountKeyHandlers } from '../../../electron/ipc/handlers/account-keys'
import { registerAccountBillingHandlers } from '../../../electron/ipc/handlers/account-billing'
import { registerAccountUsageHandlers } from '../../../electron/ipc/handlers/account-usage'
import { isTrustedIpcSenderUrl } from '../../../electron/security'
import { allowedChannels, versionsChannel, type Versions } from '../contract'
import { isOwner } from './surface'
import { panelOperationAllowed } from './policy'
import { requirePanelAccess } from './access'

export function registerPanelHandlers(
  target: WebContents,
  url: string,
  options: IpcRegistrationOptions,
  versions: () => Promise<Versions>,
): () => void {
  const { accountWork, accountService, accountSessionReady, accountStartupGate: startupGate, runtimeLog } = options
  if (!accountWork || !accountSessionReady || !options.realmAccounts || !accountService) {
    throw new Error('账号服务尚未准备好。')
  }
  const calls = new Map<IpcInvokeChannel, TrustedIpcHandler>()
  const registered: string[] = []
  const cleanup: Array<() => void> = []
  let closed = false
  function registerTrustedHandler(channel: IpcInvokeChannel, handler: TrustedIpcHandler) {
    if (!allowedChannels.has(channel)) return
    if (calls.has(channel)) throw new Error('星芒服务被重复注册。')
    calls.set(channel, handler)
  }
  function dispose() {
    if (closed) return
    closed = true
    if (!target.isDestroyed()) {
      for (const channel of registered) target.ipc.removeHandler(channel)
    }
    for (const release of cleanup.reverse()) release()
  }
  try {
    const ctx = createIpcHandlerContext({ options, registerTrustedHandler, startupGate, accountSessionReady })
    cleanup.push(() => ctx.sensitiveClipboard.dispose())
    registerSystemHandlers(ctx)
    cleanup.push(registerConfigHandlers(ctx))
    registerExternalClientHandlers(ctx)
    cleanup.push(registerAntigravityHandlers(ctx, registerLaunchHandlers(ctx)))
    registerToolHandlers(ctx)
    registerSettingsHandlers(ctx)
    registerAccountHandlers(ctx)
    registerAccountKeyHandlers(ctx)
    registerAccountBillingHandlers(ctx)
    registerAccountUsageHandlers(ctx)
    if (calls.size !== allowedChannels.size) throw new Error('星芒服务与界面版本不匹配。')

    // The isolated view owns all business commands. The shell only knows layout and access.
    for (const [channel, handler] of calls) {
      const policy = ipcChannelPolicies[channel]
      target.ipc.handle(channel, async (event, ...args: unknown[]) => {
        if (closed || !isOwner(event, target, url) || !isTrustedIpcSenderUrl(url, options.urlPolicy)
            || !panelOperationAllowed(channel, args)) throw new Error('此窗口不支持这项操作。')
        const start = Date.now()
        const invoke = () => {
          requirePanelAccess(channel, accountService.getSessionState())
          return handler(event, ...args)
        }
        try {
          if (policy.account !== 'none') await accountSessionReady
          if (closed || !isOwner(event, target, url)) throw new Error('窗口已关闭。')
          const result = await (policy.account === 'none' || policy.account === 'scoped-queued'
            ? invoke()
            : accountWork.run(invoke, { checkRevision: policy.account !== 'scoped-may-end-session' }))
          if (policy.log === 'normal') {
            runtimeLog.log('info', 'ipc', channel, '星芒服务操作已完成', { durationMs: Date.now() - start })
          }
          return result
        } catch (err) {
          if (policy.log !== 'silent') {
            runtimeLog.log('warn', 'ipc', channel, '星芒服务操作未完成', { durationMs: Date.now() - start })
          }
          throw err
        }
      })
      registered.push(channel)
    }
    target.ipc.handle(versionsChannel, (event, ...args: unknown[]) => {
      if (closed || args.length || !isOwner(event, target, url) || !isTrustedIpcSenderUrl(url, options.urlPolicy)) {
        throw new Error('此窗口不能检测应用。')
      }
      requirePanelAccess(versionsChannel, accountService.getSessionState())
      return versions()
    })
    registered.push(versionsChannel)
    return dispose
  } catch (err) {
    dispose()
    throw err
  }
}
