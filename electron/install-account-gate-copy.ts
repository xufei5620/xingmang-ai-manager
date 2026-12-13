// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 没登录、余额为 $0 时不让装工具（yoyo 2026-12-13 点「不让装」，字回「装前登录字」）。
 *
 * 主进程拦下时抛的就是这两句；界面「准备工具」那一步的小字、按钮没拦住点下去才查出来时弹的提示，也用这两句。
 * Electron 只把 `${name}: ${message}` 交过 IPC（remote-features.ts 同理），界面照整句认出是哪一种。
 */
export type InstallAccountGate = 'login' | 'recharge'

export const installAccountGateMessages: Readonly<Record<InstallAccountGate, string>> = {
  login: '请先登录账号，登录后即可安装。',
  recharge: '当前账号余额为 $0，充值后即可安装。',
}

export const installAccountGateErrorName = 'InstallAccountGateError'

/** 一句报错是不是主进程「没登录 / 余额为 $0」拦下的那两句之一；不是给 null。 */
export function installAccountGateIn(message: string): InstallAccountGate | null {
  if (message.includes(installAccountGateMessages.login)) return 'login'
  if (message.includes(installAccountGateMessages.recharge)) return 'recharge'
  return null
}
