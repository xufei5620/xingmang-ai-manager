import type { AccountSessionState } from '../../../electron/ipc-contract'
import { ipcInvokeChannels } from '../contract'

const publicChannels = new Set<string>([
  ipcInvokeChannels.getPlatformCapabilities, ipcInvokeChannels.getAccountSession,
  ipcInvokeChannels.getAccountStatus, ipcInvokeChannels.getLegalDocument,
  ipcInvokeChannels.loginAccount, ipcInvokeChannels.submitTwoFactorCode,
  ipcInvokeChannels.sendVerificationCode, ipcInvokeChannels.registerAccount,
])

export function hasWorkbenchAccess(session: AccountSessionState): boolean {
  return session.authenticated === true && !!session.account && !session.restoring
}

export function requirePanelAccess(channel: string, session: AccountSessionState) {
  if (!publicChannels.has(channel) && !hasWorkbenchAccess(session)) {
    throw new Error('请先登录星芒账号。')
  }
}
