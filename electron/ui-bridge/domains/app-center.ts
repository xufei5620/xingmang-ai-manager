import { APP_CENTER_APP_IDS, type AppCenterAppId, type AppCenterDomainService, type AppCenterOverlayKind } from '../core/app-center-contract'
import { requireBoolean, requireBoundedStringArray, requireEnumValue, requirePlainObject, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

const appIds: ReadonlySet<AppCenterAppId> = new Set(APP_CENTER_APP_IDS)
const overlays: ReadonlySet<AppCenterOverlayKind> = new Set(['none', 'billing', 'settings'])

function requireAppId(value: unknown): AppCenterAppId {
  return requireEnumValue(value, appIds, '应用')
}

export const appCenterDomain = defineUiDomain<AppCenterDomainService>()({
  id: 'appCenter',
  events: 'account',
  methods: {
    listApps: { log: 'quiet-success', input: 'none' },
    setMyApps: {
      log: 'normal',
      input: (value) => ({
        appIds: requireBoundedStringArray(requirePlainObject(value, ['appIds'], '应用').appIds, '应用', APP_CENTER_APP_IDS.length, requireAppId).map(requireAppId),
      }),
    },
    getAppResumeSnapshot: {
      log: 'quiet-success',
      input: (value) => ({ appId: requireAppId(requirePlainObject(value, ['appId'], '应用').appId) }),
    },
    getOverviewSnapshot: { log: 'quiet-success', input: 'none' },
    notifyViewVisibility: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['appId', 'visible'], '应用')
        return { appId: requireAppId(input.appId), visible: requireBoolean(input.visible, '是否打开') }
      },
    },
    setOverlayState: {
      log: 'quiet-success',
      input: (value) => ({ overlay: requireEnumValue(requirePlainObject(value, ['overlay'], '弹窗').overlay, overlays, '弹窗') }),
    },
    acknowledgeAlert: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['appId', 'alertId'], '提醒')
        return { appId: requireAppId(input.appId), alertId: requireSingleLineId(input.alertId, '提醒') }
      },
    },
  },
})
