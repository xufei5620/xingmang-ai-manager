import type { TaskRollbackCustomerFileChoice, TaskRollbackDomainService, TaskRollbackScope } from '../core/task-rollback-contract'
import { fail, optionalBoolean, optionalTrimmedString, requireBoundedStringArray, requireEnumValue, requireIdentifier, requirePlainObject, requireSafeIntInRange, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

const label = '撤销'
const maximumFiles = 10_000
const scopes: ReadonlySet<TaskRollbackScope> = new Set<TaskRollbackScope>(['whole-task', 'single-file', 'retry-failed'])
const decisions: ReadonlySet<TaskRollbackCustomerFileChoice['decision']> = new Set<TaskRollbackCustomerFileChoice['decision']>(['overwrite', 'skip'])

function readId(value: unknown, name: string): string {
  return requireIdentifier(value, name)
}

function readOptionalId(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : readId(value, name)
}

function readFileIds(value: unknown): readonly string[] | undefined {
  return value === undefined ? undefined : requireBoundedStringArray(value, '文件', maximumFiles, (item) => readId(item, '文件编号'))
}

function readChoices(value: unknown): readonly TaskRollbackCustomerFileChoice[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maximumFiles) fail('文件选择格式错误')
  return value.map((item: unknown) => {
    const choice = requirePlainObject(item, ['fileChangeId', 'decision'], '文件选择')
    return { fileChangeId: readId(choice.fileChangeId, '文件编号'), decision: requireEnumValue(choice.decision, decisions, '文件选择') }
  })
}

function parseTask(value: unknown): { readonly taskId: string } {
  return { taskId: readId(requirePlainObject(value, ['taskId'], label).taskId, '任务编号') }
}

const previewKeys = ['taskId', 'scope', 'fileChangeId', 'rollbackRecordId', 'retryFileChangeIds'] as const

function readPreview(input: Record<string, unknown>) {
  return {
    taskId: readId(input.taskId, '任务编号'),
    scope: requireEnumValue(input.scope, scopes, '撤销范围'),
    fileChangeId: readOptionalId(input.fileChangeId, '文件编号'),
    rollbackRecordId: readOptionalId(input.rollbackRecordId, '撤销编号'),
    retryFileChangeIds: readFileIds(input.retryFileChangeIds),
  }
}

export const taskRollbackDomain = defineUiDomain<TaskRollbackDomainService>()({
  id: 'taskRollback',
  events: 'account',
  methods: {
    listTasks: {
      log: 'quiet-success',
      input(value) {
        if (value === undefined) return undefined
        const input = requirePlainObject(value, ['projectId', 'conversationId', 'cursor', 'limit'], label)
        return {
          projectId: readOptionalId(input.projectId, '文件夹编号'),
          conversationId: readOptionalId(input.conversationId, '对话编号'),
          cursor: input.cursor === undefined ? undefined : requireSingleLineId(input.cursor, '位置', 256),
          limit: input.limit === undefined ? undefined : requireSafeIntInRange(input.limit, '数量', 1, 200),
        }
      },
    },
    getTaskSnapshot: { log: 'quiet-success', input: parseTask },
    previewRollback: { log: 'normal', input: (value) => readPreview(requirePlainObject(value, previewKeys, label)) },
    executeRollback: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, [...previewKeys, 'previewId', 'customerFileChoices', 'confirmCascadeLaterAiEdits', 'confirmRecycleBinDelete'], label)
        return {
          ...readPreview(input),
          previewId: readId(input.previewId, '确认编号'),
          customerFileChoices: readChoices(input.customerFileChoices),
          confirmCascadeLaterAiEdits: optionalBoolean(input.confirmCascadeLaterAiEdits, '后续改动确认'),
          confirmRecycleBinDelete: optionalBoolean(input.confirmRecycleBinDelete, '删除确认'),
        }
      },
    },
    undoRollback: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'rollbackRecordId', 'customerFileChoices', 'retryFileChangeIds'], label)
        return {
          taskId: readId(input.taskId, '任务编号'),
          rollbackRecordId: readId(input.rollbackRecordId, '撤销编号'),
          customerFileChoices: readChoices(input.customerFileChoices),
          retryFileChangeIds: readFileIds(input.retryFileChangeIds),
        }
      },
    },
    listReviewCandidates: { log: 'quiet-success', input: parseTask },
    requestReview: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'candidateId', 'focusNote'], label)
        return {
          taskId: readId(input.taskId, '任务编号'),
          candidateId: readId(input.candidateId, '检查编号'),
          focusNote: optionalTrimmedString(input.focusNote, '说明', 2_000),
        }
      },
    },
    stopReview: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['taskId', 'reviewId'], label)
        return { taskId: readId(input.taskId, '任务编号'), reviewId: readId(input.reviewId, '检查编号') }
      },
    },
    getReviews: { log: 'quiet-success', input: parseTask },
  },
})
