import { isAutomationSchedule } from '../../automations/schedule'
import { AUTOMATION_LIMITS, type AutomationDomainService, type AutomationTaskDraft } from '../core/automation-contract'
import { fail, requireBoolean, requireIdentifier, requirePlainObject, requireProviderId, requireSafeIntInRange, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

// 空的、太长的由服务告诉客户怎么改，这里只挡明显不是界面发来的。
const maxContentLength = AUTOMATION_LIMITS.contentLength * 4

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum || value.includes('\0')) fail(`${label}格式错误`)
  return value
}

function requireDraft(value: unknown): AutomationTaskDraft {
  const input = requirePlainObject(value, ['templateId', 'title', 'content', 'schedule', 'providerId', 'folderId', 'notifyOnCompletion'], '任务')
  if (!isAutomationSchedule(input.schedule)) fail('运行时间格式错误')
  return {
    templateId: input.templateId === null ? null : requireIdentifier(input.templateId, '模板'),
    title: requireText(input.title, '任务名称', maxContentLength),
    content: requireText(input.content, '任务内容', maxContentLength),
    schedule: { ...input.schedule },
    providerId: requireProviderId(input.providerId),
    folderId: input.folderId === null ? null : requireIdentifier(input.folderId, '文件夹'),
    notifyOnCompletion: requireBoolean(input.notifyOnCompletion, '通知开关'),
  }
}

function requireTaskRef(value: unknown): { readonly taskId: string } {
  return { taskId: requireIdentifier(requirePlainObject(value, ['taskId'], '任务').taskId, '任务') }
}

function requireRunRef(value: unknown): { readonly runId: string } {
  return { runId: requireIdentifier(requirePlainObject(value, ['runId'], '运行记录').runId, '运行记录') }
}

function requireRunText(value: unknown): { readonly runId: string; readonly text: string } {
  const input = requirePlainObject(value, ['runId', 'text'], '处理方式')
  return { runId: requireIdentifier(input.runId, '运行记录'), text: requireText(input.text, '处理方式', maxContentLength) }
}

export const automationsDomain = defineUiDomain<AutomationDomainService>()({
  id: 'automations',
  events: 'account',
  methods: {
    getOverview: { log: 'quiet-success', input: 'none' },
    startOver: { log: 'normal', input: 'none' },
    createTask: {
      log: 'secret',
      input: (value) => ({ draft: requireDraft(requirePlainObject(value, ['draft'], '任务').draft) }),
    },
    updateTask: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'revision', 'draft'], '任务')
        return {
          taskId: requireIdentifier(input.taskId, '任务'),
          revision: requireSafeIntInRange(input.revision, '任务版本', 0, Number.MAX_SAFE_INTEGER),
          draft: requireDraft(input.draft),
        }
      },
    },
    setEnabled: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'enabled', 'resumePauseId'], '任务开关')
        const taskId = requireIdentifier(input.taskId, '任务')
        const enabled = requireBoolean(input.enabled, '任务开关')
        if (input.resumePauseId === undefined) return { taskId, enabled }
        if (!enabled) fail('停用任务时不能继续计划')
        return { taskId, enabled, resumePauseId: requireIdentifier(input.resumePauseId, '暂停编号') }
      },
    },
    removeTask: { log: 'normal', input: requireTaskRef },
    restoreTask: { log: 'normal', input: requireTaskRef },
    tryTask: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['clientRequestId', 'taskId', 'draft'], '试运行')
        return {
          clientRequestId: requireIdentifier(input.clientRequestId, '请求编号'),
          taskId: input.taskId === null ? null : requireIdentifier(input.taskId, '任务'),
          draft: requireDraft(input.draft),
        }
      },
    },
    continueRun: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['clientRequestId', 'runId'], '运行记录')
        return { clientRequestId: requireIdentifier(input.clientRequestId, '请求编号'), runId: requireIdentifier(input.runId, '运行记录') }
      },
    },
    stopRun: { log: 'normal', input: requireRunRef },
    declineRequest: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['runId', 'requestId'], '待确认的操作')
        return { runId: requireIdentifier(input.runId, '运行记录'), requestId: requireSingleLineId(input.requestId, '请求编号') }
      },
    },
    rememberAnswer: { log: 'secret', input: requireRunText },
    forgetAnswer: { log: 'secret', input: requireRunText },
    chooseFolder: { log: 'normal', input: 'none' },
    setLaunchAtLogin: {
      log: 'normal',
      input: (value) => ({ enabled: requireBoolean(requirePlainObject(value, ['enabled'], '开机启动').enabled, '开机启动') }),
    },
  },
})
