// 主窗口业务通道的处理器：「设置 › 备份迁移」里工具配置备份的列出、新建、查看、恢复、删除。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { apiKeyDigest } from '../../backups'
import { isActiveProviderId, isRetiredProviderId, type ProviderId } from '../../catalog'
import { requiredString } from '../parsers/common'
import type { IpcHandlerContext } from './context'

export function registerBackupHandlers(ctx: IpcHandlerContext): void {
  const { options, registerTrustedHandler, service, currentBackupAccountId, readBackupAccountContext } = ctx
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
    return (async () => {
      const identity = currentBackupAccountId()
      const context = await readBackupAccountContext()
      let stillCurrent = false
      const restore = () => {
        const restored = options.backupStore.restore(backupId, context)
        // 换过账号就不再认这批 Key。
        stillCurrent = context !== null && currentBackupAccountId() === identity
        return restored
      }
      const isAccountKey = (apiKey: string) => (
        stillCurrent && currentBackupAccountId() === identity && context !== null && context.keyDigests.has(apiKeyDigest(apiKey))
      )
      // 恢复已经落盘，登记来源或对齐官方记号失败不能反过来让用户以为恢复失败了；只记日志。
      const onAdoptError = (provider: ProviderId, error: unknown) => {
        options.runtimeLog.log('warn', 'ipc', 'backups:restore', '配置已恢复，但没能登记这份配置的来源', {
          provider,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      const onAlignError = (provider: ProviderId, error: unknown) => {
        options.runtimeLog.log('warn', 'ipc', 'backups:restore', '配置已恢复，但官方账号的记号或官方 Key 没能跟着对齐', {
          provider,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      // 磁盘恢复、来源登记、官方账号记号与 Codex 技能对齐走单层 serializeConfigWrite 原子完成，
      // 避免与后台线路跟随、开机补缺省项、生图 MCP 同步穿插撞车。
      if (service.restoreConfigBackup) {
        return service.restoreConfigBackup({
          restore,
          isAccountKey,
          fromBackupsPage: true,
          alignAccountSource: true,
          onAdoptError,
          onAlignError,
        })
      }
      const result = restore()
      try {
        await service.adoptRestoredConfig(result.provider, isAccountKey, { fromBackupsPage: true })
      } catch (error) {
        onAdoptError(result.provider, error)
      }
      try {
        await service.alignRestoredAccountSource(result.provider)
      } catch (error) {
        onAlignError(result.provider, error)
      }
      return result
    })()
  })
  registerTrustedHandler('backups:delete', (_event, id: unknown) => (
    options.backupStore.delete(requiredString(id, '备份 ID', 128))
  ))
}
