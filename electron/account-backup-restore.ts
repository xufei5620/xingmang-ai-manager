// 还原一份工具配置备份，旧界面的 backups:restore 和 1.0 的「数据隐私」一页共用这一份。
import { currentBackupAccount, readCurrentBackupAccountContext } from './backup-account-context'
import { apiKeyDigest, type ConfigBackupStore } from './backups'
import type { ProviderId } from './catalog'
import type { IpcRegistrationOptions } from './ipc'
import type { RuntimeLogStore } from './runtime-log'
import type { SystemService } from './system-service'

interface RestoreAccountBackupInput {
  readonly options: Pick<IpcRegistrationOptions, 'previewOnboarding' | 'realmAccounts' | 'managedCliKeys'>
  readonly accountService: NonNullable<IpcRegistrationOptions['accountService']>
  readonly backupStore: Pick<ConfigBackupStore, 'restore'>
  readonly service: Pick<SystemService, 'restoreConfigBackup'>
  readonly runtimeLog: Pick<RuntimeLogStore, 'log'>
}

export async function restoreAccountBackup(
  { options, accountService, backupStore, service, runtimeLog }: RestoreAccountBackupInput,
  backupId: string,
): Promise<ReturnType<ConfigBackupStore['restore']>> {
  const currentIdentity = () => currentBackupAccount(options, accountService)
  const identity = currentIdentity()
  const context = await readCurrentBackupAccountContext(options, accountService)
  let stillCurrent = false
  // 恢复已经落盘，登记来源或对齐官方记号失败不能反过来让用户以为恢复失败了；最坏情况是
  // 首页照旧提示一次「配置被改过」，所以只记日志。
  function warnAfterRestore(message: string) {
    return (provider: ProviderId, error: unknown) => {
      runtimeLog.log('warn', 'ipc', 'backups:restore', message, { provider, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  // 恢复的是当前账号的配置还是官方登录，「选了官方账号」的记号和 Claude 的官方 Key 跟着换（#1080）。
  // 写回磁盘、登记来源、对齐记号排在保存配置那一队里一次做完，后台线路跟随、开机补设置插不到中间。
  return service.restoreConfigBackup({
    restore() {
      const restored = backupStore.restore(backupId, context)
      // 换过账号就不再认这批 Key。
      stillCurrent = context !== null && currentIdentity() === identity
      return restored
    },
    isAccountKey: (apiKey) => stillCurrent && currentIdentity() === identity && context !== null && context.keyDigests.has(apiKeyDigest(apiKey)),
    fromBackupsPage: true,
    alignAccountSource: true,
    onAdoptError: warnAfterRestore('配置已恢复，但没能登记这份配置的来源'),
    onAlignError: warnAfterRestore('配置已恢复，但官方账号的记号或官方 Key 没能跟着对齐'),
  })
}
