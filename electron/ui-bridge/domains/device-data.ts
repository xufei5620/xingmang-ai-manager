import type { DeviceDataDomainService } from '../core/device-data-contract'
import { fail, requireBoolean, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

function requireTransferToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)) fail('请重新选择要导入的文件')
  return value
}

export const deviceDataDomain = defineUiDomain<DeviceDataDomainService>()({
  id: 'deviceData',
  events: 'device',
  methods: {
    exportTransfer: {
      log: 'secret',
      input(value) {
        const fields = requirePlainObject(value, ['settings', 'conversations'], '导出选项')
        const settings = requireBoolean(fields.settings, '导出设置')
        const conversations = requireBoolean(fields.conversations, '导出对话')
        if (!settings && !conversations) fail('请先选择要导出的内容')
        return { settings, conversations }
      },
    },
    chooseTransfer: { log: 'secret', input: 'none' },
    importTransfer: {
      log: 'secret',
      input(value) {
        const fields = requirePlainObject(value, ['token', 'replaceSettings'], '导入选项')
        return { token: requireTransferToken(fields.token), replaceSettings: requireBoolean(fields.replaceSettings, '替换设置') }
      },
    },
    cancelTransfer: {
      log: 'secret',
      input(value) {
        return { token: requireTransferToken(requirePlainObject(value, ['token']).token) }
      },
    },
    listTransferred: { log: 'secret', input: 'none' },
    readTransferred: {
      log: 'secret',
      input(value) {
        const { id } = requirePlainObject(value, ['id'], '对话')
        if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) fail('对话编号格式不对')
        return { id }
      },
    },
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
