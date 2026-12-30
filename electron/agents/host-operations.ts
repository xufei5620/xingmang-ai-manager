// 新界面不注册旧界面那批通道，可装、卸、打开、换账号来源的规矩（远程开关、余额检查、先备份、失败退回、
// 选工作文件夹的提醒）都写在那几个处理器里。这里把它们收进一张只在主进程里用的表，新旧界面走同一份，不另写一遍。
// 表不进 ipcMain：界面叫不到它，叫哪一条、给什么参数都由主进程的代码写死。
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import type { IpcRegistrationOptions } from '../ipc'
import { ipcChannelPolicies, type IpcInvokeChannel } from '../ipc-channel-policy'
import { registerAccountKeyHandlers, syncCurrentImageSkill } from '../ipc/handlers/account-keys'
import { createImageSkillAccount } from './image-skill-account'
import { registerAntigravityHandlers } from '../ipc/handlers/antigravity'
import { registerConfigHandlers } from '../ipc/handlers/config'
import { createIpcHandlerContext } from '../ipc/handlers/context'
import { registerExternalClientHandlers } from '../ipc/handlers/external-clients'
import { registerLaunchHandlers } from '../ipc/handlers/launch'
import { registerToolHandlers } from '../ipc/handlers/tools'
import type { TrustedIpcHandler } from '../ipc/trusted-handler'
import type { CliLaunchResult, CodexDesktopLaunchMode, RendererMessageTarget, VerifiedLaunchProject } from '../system-service'

export interface HostOperations {
  imageSkill?: Pick<ReturnType<typeof createImageSkillAccount>, 'inspect' | 'switchToCurrent'>
  confirmNewLaunchWorkspace(target: RendererMessageTarget, workspace: string): Promise<string | null>
  /** `target` 收进度；要弹系统对话框的给主窗口的，对话框才有归属。 */
  run(channel: IpcInvokeChannel, args: readonly unknown[], target: RendererMessageTarget): Promise<unknown>
  launchProject?(
    toolId: 'codex' | 'claude' | 'codex-desktop',
    mode: CodexDesktopLaunchMode,
    target: RendererMessageTarget,
    project: VerifiedLaunchProject,
  ): Promise<CliLaunchResult | undefined>
  assertInstallAccount(target: string, signal?: AbortSignal): Promise<void>
  dispose(): void
}

export function createHostOperations(
  options: IpcRegistrationOptions,
  accountSessionReady: Promise<void>,
  confirmDeepSeekSwitch?: () => Promise<boolean>,
  userDataDirectory?: string,
): HostOperations {
  const handlers = new Map<IpcInvokeChannel, TrustedIpcHandler>()
  const context = createIpcHandlerContext({
    options,
    startupGate: options.accountStartupGate,
    accountSessionReady,
    registerTrustedHandler(channel, handler) {
      if (handlers.has(channel)) throw new Error(`重复登记了 ${channel}`)
      handlers.set(channel, handler)
    },
  })
  // 换线路要的备份和密钥核对、自动写密钥、Antigravity 跟账号，也是在这几个登记的时候接上的。
  const disposers = [registerConfigHandlers(context, 'agents', confirmDeepSeekSwitch)]
  registerExternalClientHandlers(context)
  const launches = registerLaunchHandlers(context)
  disposers.push(registerAntigravityHandlers(context, launches, 'agents'))
  registerToolHandlers(context)
  const imageSkill = options.xingmangAiSkill && userDataDirectory
    ? createImageSkillAccount(context, userDataDirectory, keys => syncCurrentImageSkill(context, keys))
    : undefined
  disposers.push(registerAccountKeyHandlers(context, imageSkill?.sync))

  return {
    imageSkill,
    confirmNewLaunchWorkspace(target, workspace) {
      return launches.confirmNewLaunchWorkspace({ sender: target as WebContents } as IpcMainInvokeEvent, workspace)
    },
    async run(channel, args, target) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`没有登记 ${channel}`)
      const { account } = ipcChannelPolicies[channel]
      if (account !== 'none') await accountSessionReady
      const event = { sender: target as WebContents } as IpcMainInvokeEvent
      const invoke = async (): Promise<unknown> => handler(event, ...args)
      // scoped-queued 的处理器自己排队、自己核对账号，跟 ipc.ts 一样不再包一层。
      if (account === 'none' || account === 'scoped-queued' || !options.accountWork) return invoke()
      return options.accountWork.run(invoke, { checkRevision: account !== 'scoped-may-end-session' })
    },
    async launchProject(toolId, mode, target, project) {
      await accountSessionReady
      if (!handlers.size) throw new Error('窗口已关闭，请重新打开。')
      const event = { sender: target as WebContents } as IpcMainInvokeEvent
      return launches.launchProject(event, toolId, mode, project)
    },
    assertInstallAccount: context.assertInstallAccount,
    dispose() {
      for (const dispose of disposers) dispose()
      // 传进来的那份是主进程共用的，只收自己现建的。
      if (!options.sensitiveClipboard) context.sensitiveClipboard.dispose()
      handlers.clear()
    },
  }
}
