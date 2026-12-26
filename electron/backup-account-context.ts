import { apiKeyDigest, type ConfigBackupAccountContext } from './backups'
import type { IpcRegistrationOptions } from './ipc'

type BackupAccountOptions = Pick<IpcRegistrationOptions, 'previewOnboarding' | 'realmAccounts' | 'managedCliKeys'>
type BackupAccountService = Pick<
  NonNullable<IpcRegistrationOptions['accountService']>,
  'getSessionState' | 'getActiveSiteId' | 'getSessionRevision'
>

/** 现在是谁、第几次登录，只拿来比对换没换过人。没登录是 null。 */
export function currentBackupAccount(options: BackupAccountOptions, accountService: BackupAccountService): string | null {
  const session = accountService.getSessionState()
  if (options.previewOnboarding || !session.authenticated || !session.account) return null
  return JSON.stringify([backupSiteId(options, accountService), session.account.userId, accountService.getSessionRevision?.() ?? null])
}

/** 备份里记下哪些密钥是当前账号签发的，恢复时才认得来源。读不到或者中途换了人就不记。 */
export async function readCurrentBackupAccountContext(
  options: BackupAccountOptions,
  accountService: BackupAccountService,
): Promise<ConfigBackupAccountContext | null> {
  const { account } = accountService.getSessionState()
  const identity = currentBackupAccount(options, accountService)
  if (!identity || !account || !options.managedCliKeys) return null
  let keys: Awaited<ReturnType<typeof options.managedCliKeys.read>>
  try { keys = await options.managedCliKeys.read(account.userId) } catch { return null }
  if (currentBackupAccount(options, accountService) !== identity) return null
  return {
    // 会话版本不进备份清单：重新登录同一个账号，旧备份仍认得是这个账号的。
    accountId: JSON.stringify([backupSiteId(options, accountService), account.userId]),
    accountName: account.username,
    keyDigests: new Set(keys.map((entry) => apiKeyDigest(entry.key))),
  }
}

function backupSiteId(options: BackupAccountOptions, accountService: BackupAccountService): string {
  return accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
}
