import type { DeviceDataDomainService } from '../core/device-data-contract'
import { fail, requireBoolean, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

export const deviceDataDomain = defineUiDomain<DeviceDataDomainService>()({
  id: 'deviceData',
  events: 'device',
  methods: {
    getStorageUsage: { log: 'quiet-success', input: 'none' },
    cleanUp: { log: 'normal', input: 'none' },
    listBackups: { log: 'quiet-success', input: 'none' },
    createBackup: { log: 'normal', input: 'none' },
    restoreBackup: {
      log: 'normal',
      input(value) {
        const { backupId, acceptOtherOwner } = requirePlainObject(value, ['backupId', 'acceptOtherOwner'], '备份')
        // 编号会拼进文件夹名：只收字母数字和连接符，存储那边另有一道更严的。
        if (typeof backupId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(backupId)) fail('备份编号格式错误')
        return { backupId, acceptOtherOwner: requireBoolean(acceptOtherOwner, '归属确认') }
      },
    },
    openLogs: { log: 'normal', input: 'none' },
    readLicenses: { log: 'normal', input: 'none' },
  },
})
