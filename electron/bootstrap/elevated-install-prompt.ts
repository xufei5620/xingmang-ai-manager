import type { MessageBoxOptions } from 'electron'
import type { WindowsCliExecutionMode } from '../windows-elevation'

export interface ElevatedInstallPromptOptions {
  readonly platform: NodeJS.Platform
  readonly windowsExecutionMode: WindowsCliExecutionMode | undefined
  /** 弹系统对话框，回按下的是第几个按钮。 */
  ask(options: MessageBoxOptions): Promise<number>
}

/** 同意过一次就不再问；弹框还开着又来一次的，等同一个答案，不弹第二个。拒绝了不记，客户自己再点「安装」时再问。 */
export function askUntilAccepted(ask: () => Promise<boolean>): () => Promise<boolean> {
  let accepted = false
  let asking: Promise<boolean> | null = null
  return async () => {
    if (accepted) return true
    asking ??= ask().finally(() => { asking = null })
    accepted = await asking
    return accepted
  }
}

/**
 * 星芒正以管理员身份运行时，命令行工具装进只有管理员终端能用的位置，装之前问一句。其余情况给 undefined，不用问：
 * 电脑平常就是管理员账号的（same-user）照普通方式装，Mac、Linux 没有这回事。
 */
export function buildElevatedInstallPrompt(options: ElevatedInstallPromptOptions): (() => Promise<boolean>) | undefined {
  if (options.platform !== 'win32' || options.windowsExecutionMode !== 'trusted-only') return undefined
  return askUntilAccepted(async () => await options.ask({
    type: 'warning',
    title: '以管理员身份运行',
    message: '星芒正以管理员身份运行',
    detail: '现在安装的命令行工具，在普通方式打开的终端中无法使用。建议关闭星芒，直接双击重新打开后再安装。',
    buttons: ['取消', '继续安装'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }) === 1)
}

// 第一次打开和「AI 智能体」各建各的，问的却是同一件事：跟着系统服务共用一份，一处同意过另一处就不再问。
const sharedPrompts = new WeakMap<object, (() => Promise<boolean>) | undefined>()

export function resolveSharedElevatedInstallPrompt(owner: object, options: ElevatedInstallPromptOptions): (() => Promise<boolean>) | undefined {
  if (!sharedPrompts.has(owner)) sharedPrompts.set(owner, buildElevatedInstallPrompt(options))
  return sharedPrompts.get(owner)
}
