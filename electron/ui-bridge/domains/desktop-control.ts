import { DESKTOP_REQUEST_ANSWERS, DESKTOP_SYSTEM_PERMISSIONS, type DesktopControlService, type DesktopOperationRefInput } from '../core/desktop-control-contract'
import { requireBoolean, requireIdentifier, requireEnumValue, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

const answers = new Set(DESKTOP_REQUEST_ANSWERS)
const permissions = new Set(DESKTOP_SYSTEM_PERMISSIONS)

function requireOperation(value: unknown): DesktopOperationRefInput {
  const input = requirePlainObject(value, ['operationId'], '电脑操控')
  return { operationId: requireIdentifier(input.operationId, '这次操控的编号') }
}

export const desktopControlDomain = defineUiDomain<DesktopControlService>()({
  id: 'desktopControl',
  events: 'account',
  methods: {
    getSettings: { log: 'quiet-success', input: 'none' },
    enable: { log: 'normal', input: 'none' },
    disable: { log: 'normal', input: 'none' },
    cancelDownload: { log: 'normal', input: 'none' },
    restartNormally: { log: 'normal', input: 'none' },
    openPermission: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['permission'], '系统权限')
        return { permission: requireEnumValue(input.permission, permissions, '系统权限') }
      },
    },
    setPauseOnInput: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['enabled'], '自动暂停')
        return { enabled: requireBoolean(input.enabled, '自动暂停') }
      },
    },
    getActivity: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['conversationId'], '对话')
        return { conversationId: requireIdentifier(input.conversationId, '对话编号') }
      },
    },
    answerRequest: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['requestId', 'answer'], '操作请求')
        return { requestId: requireIdentifier(input.requestId, '请求编号'), answer: requireEnumValue(input.answer, answers, '回答') }
      },
    },
    showDesktop: { log: 'normal', input: requireOperation },
    continueOperation: { log: 'normal', input: requireOperation },
    stopOperation: { log: 'normal', input: requireOperation },
  },
})
