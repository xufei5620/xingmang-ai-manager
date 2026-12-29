import { REMOTE_CONTROL_CHANNEL_IDS, type RemoteControlChannelId, type RemoteControlDomainService, type RemoteControlPreferences } from '../core/remote-control-contract'
import { fail, requireBoolean, requireEnumValue, requirePlainObject, requireRawSecretString, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

const channelIds: ReadonlySet<RemoteControlChannelId> = new Set(REMOTE_CONTROL_CHANNEL_IDS)
const preferenceNames = ['notifyOnRequest', 'notifyOnComplete', 'viewOnly', 'autoStart'] as const satisfies ReadonlyArray<keyof RemoteControlPreferences>

function parseChannel(value: unknown): { readonly channel: RemoteControlChannelId } {
  const input = requirePlainObject(value, ['channel'], '遥控渠道')
  return { channel: requireEnumValue(input.channel, channelIds, '遥控渠道') }
}

export const remoteControlDomain = defineUiDomain<RemoteControlDomainService>()({
  id: 'remoteControl',
  events: 'account',
  methods: {
    getSnapshot: { log: 'quiet-success', input: 'none' },
    startScan: { log: 'normal', input: parseChannel },
    submitScanCode: {
      // 手机上那串数字能让扫码的人绑上这台电脑，不进日志。
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['scanId', 'code'], '扫码数字')
        return { scanId: requireSingleLineId(input.scanId, '扫码编号'), code: requireSingleLineId(input.code, '扫码数字', 16) }
      },
    },
    cancelScan: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['scanId'], '扫码编号')
        return { scanId: requireSingleLineId(input.scanId, '扫码编号') }
      },
    },
    connectFeishuManually: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['appId', 'appSecret'], '飞书应用')
        return { appId: requireRawSecretString(input.appId, 'App ID', 256), appSecret: requireRawSecretString(input.appSecret, 'App Secret', 256) }
      },
    },
    openFeishuConsole: { log: 'normal', input: 'none' },
    setEnabled: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['channel', 'enabled', 'confirmedTaskId'], '遥控开关')
        const channel = requireEnumValue(input.channel, channelIds, '遥控渠道')
        const enabled = requireBoolean(input.enabled, '遥控开关')
        if (!Object.hasOwn(input, 'confirmedTaskId')) return { channel, enabled }
        if (enabled) fail('开启遥控时无需确认任务')
        return { channel, enabled, confirmedTaskId: requireSingleLineId(input.confirmedTaskId, '手机任务编号') }
      },
    },
    startPairing: { log: 'normal', input: parseChannel },
    cancelPairing: { log: 'normal', input: parseChannel },
    disconnect: { log: 'normal', input: parseChannel },
    reconnect: { log: 'normal', input: parseChannel },
    updatePreferences: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, preferenceNames, '遥控设置')
        const changed = preferenceNames.filter((name) => Object.hasOwn(input, name))
        if (changed.length === 0) fail('遥控设置没有要改的内容')
        return Object.fromEntries(changed.map((name) => [name, requireBoolean(input[name], '遥控设置')])) as Partial<RemoteControlPreferences>
      },
    },
  },
})
