import {
  CODE_WORKBENCH_LIMITS as limits, CODE_WORKBENCH_PANELS, CODE_WORKBENCH_PROVIDER_IDS,
  type CodeWorkbenchDomainService, type CodeWorkbenchLayout,
} from '../core/code-workbench-contract'
import {
  fail, optionalBoolean, requireBoolean, requireBoundedStringArray, requireDisplayLabel, requireEnumValue, requireIdentifier, requirePlainObject,
  requireSafeIntInRange, requireSingleLineId,
} from '../validators'
import { defineUiDomain } from './define'

const providerIds = new Set(CODE_WORKBENCH_PROVIDER_IDS)
const panelIds = new Set(CODE_WORKBENCH_PANELS)

function readProjectId(value: unknown): string {
  return requireIdentifier(value, '项目')
}

function readConversationId(value: unknown): string {
  return requireSingleLineId(value, '对话', 256)
}

function readProject(value: unknown): { readonly projectId: string } {
  return { projectId: readProjectId(requirePlainObject(value, ['projectId'], '项目').projectId) }
}

function readLayout(value: unknown): CodeWorkbenchLayout {
  const input = requirePlainObject(value, ['windowIds', 'focusedId', 'maximizedId', 'panel', 'panelFull', 'panelWidth'], '窗口布局')
  const panelFull = optionalBoolean(input.panelFull, '面板')
  return {
    windowIds: requireBoundedStringArray(input.windowIds, '窗口', limits.maxWindows, readConversationId),
    ...(input.focusedId === undefined ? {} : { focusedId: readConversationId(input.focusedId) }),
    ...(input.maximizedId === undefined ? {} : { maximizedId: readConversationId(input.maximizedId) }),
    ...(input.panel === undefined ? {} : { panel: requireEnumValue(input.panel, panelIds, '面板') }),
    ...(panelFull === undefined ? {} : { panelFull }),
    ...(input.panelWidth === undefined ? {} : { panelWidth: requireSafeIntInRange(input.panelWidth, '面板宽度', 0, 20_000) }),
  }
}

export const codingDomain = defineUiDomain<CodeWorkbenchDomainService>()({
  id: 'coding',
  events: 'account',
  methods: {
    getWorkspace: { log: 'quiet-success', input: 'none' },
    addProject: { log: 'normal', input: 'none' },
    removeProject: { log: 'normal', input: readProject },
    restoreProject: { log: 'normal', input: readProject },
    createConversation: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'providerId'], '新建对话')
        return { projectId: readProjectId(input.projectId), providerId: requireEnumValue(input.providerId, providerIds, 'AI') }
      },
    },
    openConversation: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'conversationId'], '打开对话')
        return { projectId: readProjectId(input.projectId), conversationId: readConversationId(input.conversationId) }
      },
    },
    saveLayout: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'layout'], '窗口布局')
        return { projectId: readProjectId(input.projectId), layout: readLayout(input.layout) }
      },
    },
    openFolder: { log: 'normal', input: readProject },
    listChanges: { log: 'quiet-success', input: readProject },
    setChangeViewed: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'changeId', 'viewed'], '改动')
        return { projectId: readProjectId(input.projectId), changeId: requireIdentifier(input.changeId, '改动'), viewed: requireBoolean(input.viewed, '已查看') }
      },
    },
    addTask: {
      // 任务是客户自己写的话，日志里不留。
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['projectId', 'title'], '任务')
        return { projectId: readProjectId(input.projectId), title: requireDisplayLabel(input.title, '任务', limits.maxTaskTitleLength) }
      },
    },
    setTaskDone: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'done'], '任务')
        return { taskId: requireIdentifier(input.taskId, '任务'), done: requireBoolean(input.done, '完成') }
      },
    },
    removeTasks: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'completed'], '移除任务')
        const fields = Object.keys(input)
        if (fields.length !== 1) fail('请指定一项任务或清空已完成的任务')
        if (fields[0] === 'taskId') return { taskId: requireIdentifier(input.taskId, '任务') }
        if (input.completed !== true) fail('清空已完成的任务需要确认')
        return { completed: true }
      },
    },
    restoreTasks: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['undoId'], '撤销移除任务')
        return { undoId: requireIdentifier(input.undoId, '撤销编号') }
      },
    },
    assignTask: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'providerId'], '指派任务')
        return { taskId: requireIdentifier(input.taskId, '任务'), providerId: requireEnumValue(input.providerId, providerIds, 'AI') }
      },
    },
  },
})
