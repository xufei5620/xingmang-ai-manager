// 主窗口业务通道的处理器：「设置 › 备份迁移」里工具配置备份的列出、新建、查看、恢复、删除。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { restoreAccountBackup } from '../../account-backup-restore'
import { isActiveProviderId, isRetiredProviderId } from '../../catalog'
import { requiredString } from '../parsers/common'
import type { IpcHandlerContext } from './context'

export function registerBackupHandlers(ctx: IpcHandlerContext): void {
  const { options, registerTrustedHandler, service, accountService, readBackupAccountContext } = ctx
  // 下线工具（Gemini CLI）以前的备份留在磁盘上，不再列出来，也不让恢复回去（backups.ts restore）。
  registerTrustedHandler('backups:list', async () => (
    options.backupStore.list(await readBackupAccountContext()).filter((entry) => !isRetiredProviderId(entry.provider))
  ))
  registerTrustedHandler('backups:create', (_event, provider: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的配置类型')
    return (async () => options.backupStore.create(provider, 'manual', undefined, await readBackupAccountContext()))()
  })
  registerTrustedHandler('backups:inspect', (_event, id: unknown) => {
    const backupId = requiredString(id, '备份 ID', 128)
    return (async () => options.backupStore.inspect(backupId, await readBackupAccountContext()))()
  })
  registerTrustedHandler('backups:restore', (_event, id: unknown) => {
    const backupId = requiredString(id, '备份 ID', 128)
    return restoreAccountBackup({ options, accountService, backupStore: options.backupStore, service, runtimeLog: options.runtimeLog }, backupId)
  })
  registerTrustedHandler('backups:delete', (_event, id: unknown) => (
    options.backupStore.delete(requiredString(id, '备份 ID', 128))
  ))
}
