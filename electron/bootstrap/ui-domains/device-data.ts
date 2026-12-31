import path from 'node:path'
import { restoreAccountBackup } from '../../account-backup-restore'
import { currentBackupAccount, readCurrentBackupAccountContext } from '../../backup-account-context'
import { DeepSeekRestoreChangedError, MAX_RETAINED_BACKUPS, type ConfigBackupKeyOwnership, type ConfigBackupReason } from '../../backups'
import { readBoundedUtf8File } from '../../bounded-file'
import { activeProviderIds, isActiveProviderId } from '../../catalog'
import { ensureSafeDataDirectory } from '../../safe-local-data'
import type { StorageUsagePart } from '../../storage-usage'
import { createExternalShellLauncher } from '../../system-shell'
import type { UiResult } from '../../ui-bridge/core/common'
import type {
  DeviceDataDomainService,
  UiBackupsChangedEvent,
  UiDeviceDataErrorCode,
  UiStoragePartId,
  UiToolBackup,
} from '../../ui-bridge/core/device-data-contract'
import { createDeviceStorageSources } from './device-storage'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'
import { createDeviceTransfer } from './device-transfer'

/** 清单如今几百 KB，留足以后加组件的余地。 */
const maximumLicensesBytes = 8 * 1024 * 1024

/** 界面上一项对着本机的几个文件夹。可清理的只有删了能重新生成、重新下载的两样。 */
const storageParts: Readonly<Record<UiStoragePartId, readonly StorageUsagePart[]>> = {
  works: ['works'],
  conversations: ['chat-history', 'logs', 'backups'],
  reclaimable: ['thumbnails', 'downloads'],
}

const reasons: Readonly<Record<ConfigBackupReason, UiToolBackup['reason']>> = {
  manual: 'manual',
  'pre-save': 'before-change',
  'pre-restore': 'before-restore',
}

class DeviceDataError extends Error {
  constructor(readonly code: UiDeviceDataErrorCode, message: string, readonly retryable = true) {
    super(message)
  }
}

export function createDeviceDataRuntime(
  environment: UiDomainEnvironment,
  // 位置写死在这里，界面只能说“读”，说不了读哪一份。
  licensesPath: string = path.join(process.resourcesPath ?? '', 'THIRD-PARTY-NOTICES.txt'),
): UiDomainRuntime<DeviceDataDomainService> | null {
  const { hostOptions, runtimeLog, systemService } = environment
  const { storageUsage, backupStore, accountService } = hostOptions
  if (!storageUsage || !accountService) return null
  const usage = storageUsage
  const sources = createDeviceStorageSources(environment)
  const client = accountService
  const externalShell = hostOptions.externalShell ?? createExternalShellLauncher()
  const listeners = new Set<(event: UiBackupsChangedEvent) => void>()
  const transfer = createDeviceTransfer(environment)

  /** 原话常带本机路径，只进日志。 */
  async function settle<T>(operation: string, fallback: DeviceDataError, run: () => Promise<T>): Promise<UiResult<T, UiDeviceDataErrorCode>> {
    try {
      return { ok: true, data: await run() }
    } catch (error) {
      if (!(error instanceof DeviceDataError)) runtimeLog.exception('ui', `device-data-${operation}`, error)
      const { code, message, retryable } = error instanceof DeviceDataError ? error : fallback
      return { ok: false, error: { code, customerMessage: message, retryable } }
    }
  }

  function announce() {
    for (const listener of listeners) listener({ type: 'backups-changed' })
  }

  async function measure(part: UiStoragePartId) {
    const reports = await Promise.all(storageParts[part].map((entry) => usage.inspect(entry, sources).catch(() => ({ bytes: null }))))
    // 有一样没算出来就不给数：少算了还写成一个准数，客户会当真。
    const bytes = reports.reduce<number | null>((total, report) => (total === null || report.bytes === null ? null : total + report.bytes), 0)
    return { part, bytes }
  }

  return {
    service: {
      ...transfer.methods,
      getStorageUsage: () => settle('usage', new DeviceDataError('UNAVAILABLE', '暂时无法计算占用空间，请稍后重试'), async () => ({
        parts: await Promise.all((Object.keys(storageParts) as UiStoragePartId[]).map(measure)),
      })),
      cleanUp: () => settle('clean', new DeviceDataError('BUSY', '部分文件正被占用，请稍后重试'), async () => {
        if ((await usage.inspect('downloads')).installing) throw new DeviceDataError('BUSY', '有工具正在安装，请完成后再清理')
        const results = [await usage.clean('thumbnails'), await usage.clean('downloads')]
        const freedBytes = results.reduce((total, result) => total + result.freedBytes, 0)
        const kept = results.reduce((total, result) => total + result.kept, 0)
        if (freedBytes === 0 && kept > 0) throw new DeviceDataError('BUSY', `有 ${kept} 项未能清理，文件可能正被占用，请稍后重试`)
        return kept > 0 ? { freedBytes, kept } : { freedBytes }
      }),
      listBackups: () => settle('list', new DeviceDataError('UNAVAILABLE', '暂时无法读取备份，请稍后重试'), async () => ({
        backups: backupStore.list(await readCurrentBackupAccountContext(hostOptions, client)).flatMap((entry): UiToolBackup[] => (
          entry.valid && isActiveProviderId(entry.provider) && entry.reason && entry.createdAt
            ? [{ backupId: entry.id, providerId: entry.provider, reason: reasons[entry.reason], createdAt: entry.createdAt, owner: entry.keyOwnership ?? 'unknown', ownerName: entry.keyAccountName ?? null }]
            : []
        )),
        limit: MAX_RETAINED_BACKUPS,
      })),
      createBackup: () => settle('create', new DeviceDataError('BACKUP_FAILED', '备份未完成，请稍后重试'), async () => {
        const context = await readCurrentBackupAccountContext(hostOptions, client)
        let created = 0
        try {
          for (const provider of activeProviderIds) {
            // 没配置过的工具不备份：存满时每多一份空的，就会挤掉一份最旧的真备份。
            if (!backupStore.hasConfig(provider)) continue
            backupStore.create(provider, 'manual', undefined, context)
            created += 1
          }
        } finally {
          announce()
        }
        if (created === 0) throw new DeviceDataError('NOTHING_TO_BACK_UP', '尚未配置任何工具，无需备份', false)
        return { created }
      }),
      restoreBackup: ({ backupId, acceptOtherOwner }) => settle('restore', new DeviceDataError('RESTORE_FAILED', '还原未完成，请关闭正在使用的工具后重试'), async () => {
        const identity = currentBackupAccount(hostOptions, client)
        function checkOwner(owner: ConfigBackupKeyOwnership) {
          if (currentBackupAccount(hostOptions, client) !== identity || (!acceptOtherOwner && owner !== 'current' && owner !== 'none')) {
            throw new DeviceDataError('OTHER_OWNER', '此备份中的 API Key 可能不属于当前账号，请重新打开备份列表确认', false)
          }
        }
        const context = await readCurrentBackupAccountContext(hostOptions, client)
        const entry = backupStore.list(context).find(({ id }) => id === backupId)
        checkOwner(entry?.keyOwnership ?? 'unknown')
        try {
          // 换 DeepSeek 来源时存的是三个文件，还原它、再撤销那次还原都要在原有写入队列内重新核对。别的备份走原路径。
          const deepSeek = entry?.valid && entry.provider === 'codex' && (entry.reason === 'pre-save' || entry.reason === 'pre-restore') && entry.fileCount === 3
          const store: Pick<typeof backupStore, 'restore'> = {
            restore: (id, current) => deepSeek
              ? backupStore.restoreDeepSeekSwitch(id, current, checkOwner)
              : backupStore.restore(id, current, undefined, checkOwner),
          }
          const { provider } = await restoreAccountBackup({ options: hostOptions, accountService: client, backupStore: store, service: systemService, runtimeLog }, backupId)
          return { providerId: provider }
        } catch (error) {
          if (error instanceof DeepSeekRestoreChangedError) throw new DeviceDataError('RESTORE_FAILED', error.message, false)
          throw error
        } finally {
          announce()
        }
      }),
      openLogs: () => settle('logs', new DeviceDataError('UNAVAILABLE', '未能打开运行日志，请稍后重试'), async () => {
        ensureSafeDataDirectory(hostOptions.runtimeLog.directory, '运行日志目录')
        await externalShell.openPath(hostOptions.runtimeLog.directory)
        return { opened: true as const }
      }),
      readLicenses: () => settle('licenses', new DeviceDataError('UNAVAILABLE', '许可清单读取失败'), async () => ({
        text: await readBoundedUtf8File(licensesPath, maximumLicensesBytes, '许可清单'),
      })),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    accountChanged: () => transfer.reset(),
    quiesce: () => transfer.reset(),
    rendererReleased: () => transfer.reset(),
    dispose() {
      transfer.dispose()
      listeners.clear()
    },
  }
}
