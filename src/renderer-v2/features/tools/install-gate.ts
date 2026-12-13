import { installAccountGateIn, installAccountGateMessages, type InstallAccountGate } from '../../../../electron/install-account-gate-copy'

export type { InstallAccountGate }

/**
 * 没登录、余额为 $0 时不让装（yoyo 2026-12-13 点「不让装」，字回「装前登录字」）：没登录先登录，登录着余额为 $0
 * 先充值。开机恢复登录那一阵不拦，免得按钮先闪一下「登录后安装」；那时点下去由主进程等恢复完再判断。
 * 「余额为 $0」跟首页 homeWalletEmpty 同一个算法，余额、订阅还没读到时不算。
 */
export function resolveInstallAccountGate(input: { authenticated: boolean; restoring: boolean; walletEmpty: boolean }): InstallAccountGate | null {
  if (!input.authenticated) return input.restoring ? null : 'login'
  return input.walletEmpty ? 'recharge' : null
}

/** 「安装」「更新」两颗按钮拦着时换的字：登录后安装、充值后更新…… */
export function installAccountGateLabel(gate: InstallAccountGate, verb: '安装' | '更新'): string {
  return `${gate === 'login' ? '登录' : '充值'}后${verb}`
}

/** 按钮旁那行小字、点下去才查出来时弹的那句。 */
export function installAccountGateNotice(gate: InstallAccountGate): string {
  return installAccountGateMessages[gate]
}

/** 主进程拦下的那一次：报错里是那两句之一就给出是哪一种，别的错误给 null。 */
export function installAccountGateOf(cause: unknown): InstallAccountGate | null {
  if (cause instanceof Error) return installAccountGateIn(cause.message)
  return typeof cause === 'string' ? installAccountGateIn(cause) : null
}
