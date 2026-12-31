import type { CloseWindowDomainService, PendingChatDraft, PendingSettingsDraft, PendingSupportDraft, UiCloseChoice } from '../core/close-window-contract'
import { requireBoolean, requireEnumValue, requirePlainObject, requireSafeIntInRange } from '../validators'
import { defineUiDomain } from './define'

const choices: ReadonlySet<UiCloseChoice> = new Set(['background', 'quit', 'cancel'])
const pendingDrafts: ReadonlySet<PendingSupportDraft> = new Set(['text', 'screenshot', 'both'])
const chatDrafts: ReadonlySet<PendingChatDraft> = new Set(['text', 'attachment', 'both'])
const settingsDrafts: ReadonlySet<PendingSettingsDraft> = new Set(['nickname', 'instructions', 'both'])
const requestIdPattern = /^[0-9a-f-]{36}$/

function readRequestId(value: unknown): string {
  if (typeof value !== 'string' || !requestIdPattern.test(value)) throw new Error('关闭请求无效')
  return value
}

// 登录页上也要能关窗口。
export const closeWindowDomain = defineUiDomain<CloseWindowDomainService>()({
  id: 'closeWindow',
  events: 'device',
  methods: {
    confirmShown: {
      log: 'quiet-success',
      login: 'optional',
      input: (value) => ({ requestId: readRequestId(requirePlainObject(value, ['requestId'], '关闭请求').requestId) }),
    },
    answer: {
      log: 'normal',
      login: 'optional',
      input: (value) => {
        const input = requirePlainObject(value, ['requestId', 'choice', 'remember'], '关闭请求')
        return {
          requestId: readRequestId(input.requestId),
          choice: requireEnumValue(input.choice, choices, '关闭方式'),
          remember: requireBoolean(input.remember, '不再询问'),
        }
      },
    },
    // 边画边报，成了不记。
    reportUnsaved: {
      log: 'quiet-success',
      login: 'optional',
      input(value) {
        const input = requirePlainObject(value, ['boardCount', 'supportDraft', 'mailDraft', 'automationDraft', 'chatDraft', 'settingsDraft'], '未保存的内容')
        return {
          boardCount: requireSafeIntInRange(input.boardCount, '没存上的画布', 0, 10_000),
          ...(input.supportDraft !== undefined && { supportDraft: requireEnumValue(input.supportDraft, pendingDrafts, '客服草稿') }),
          ...(input.mailDraft !== undefined && { mailDraft: requireBoolean(input.mailDraft, '邮件草稿') }),
          ...(input.automationDraft !== undefined && { automationDraft: requireBoolean(input.automationDraft, '自动任务草稿') }),
          ...(input.chatDraft !== undefined && { chatDraft: requireEnumValue(input.chatDraft, chatDrafts, '对话草稿') }),
          ...(input.settingsDraft !== undefined && { settingsDraft: requireEnumValue(input.settingsDraft, settingsDrafts, '设置草稿') }),
        }
      },
    },
  },
})
