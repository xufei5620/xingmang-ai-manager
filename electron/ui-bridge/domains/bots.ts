import { COMPANION_LIMITS, type CompanionAiFamily, type CompanionAvatar, type CompanionDomainService, type CompanionSchedule } from '../core/companion-contract'
import { fail, requireBoolean, requireBoundedStringArray, requireEnumValue, requirePlainObject, requireSafeIntInRange, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

type Input<TName extends keyof CompanionDomainService> = Parameters<CompanionDomainService[TName]>[0]

const families: ReadonlySet<CompanionAiFamily> = new Set(['deepseek', 'gpt', 'claude', 'grok', 'gemini'])
const avatars: ReadonlySet<CompanionAvatar> = new Set(['owl', 'crane', 'pink', 'mail', 'news', 'tidy'])
const frequencies: ReadonlySet<CompanionSchedule['frequency']> = new Set(['daily', 'workdays', 'weekly', 'monthly'])
const maximumFiles = 1_000
const settingKeys = ['schedule', 'ai', 'folderAllowed', 'webAllowed', 'removeSiteId', 'addSite'] as const
const draftKeys = ['draftId', 'revision'] as const

/** 这里只管样子对不对、有没有多出来的字段；内容能不能用由服务再查一遍，用它写的中文提示。 */
function readText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) fail(`${label}最多 ${maximum} 个字`)
  return value
}

/** 只核对传了的，没传的不留空字段。 */
function pick<TValue>(value: unknown, read: (value: unknown) => TValue): TValue | undefined {
  return value === undefined ? undefined : read(value)
}

function readId(value: unknown): string {
  return requireSingleLineId(value, '编号')
}

function readRevision(value: unknown): number {
  return requireSafeIntInRange(value, '版本号', 0, Number.MAX_SAFE_INTEGER)
}

function readSchedule(value: unknown): CompanionSchedule {
  const input = requirePlainObject(value, ['frequency', 'weekday', 'day', 'time'], '运行时间')
  const frequency = requireEnumValue(input.frequency, frequencies, '运行频率')
  const time = readText(input.time, '运行时间', 5)
  if (frequency === 'weekly') return { frequency, weekday: requireSafeIntInRange(input.weekday, '星期', 1, 7) as 1 | 2 | 3 | 4 | 5 | 6 | 7, time }
  if (frequency === 'monthly') return { frequency, day: requireSafeIntInRange(input.day, '日期', 1, 31), time }
  return { frequency, time }
}

function readSettings(input: Readonly<Record<string, unknown>>) {
  const schedule = pick(input.schedule, readSchedule)
  const ai = pick(input.ai, (value) => requireEnumValue(value, families, '使用的 AI'))
  const folderAllowed = pick(input.folderAllowed, (value) => requireBoolean(value, '文件夹权限'))
  const webAllowed = pick(input.webAllowed, (value) => requireBoolean(value, '网页权限'))
  const removeSiteId = pick(input.removeSiteId, readId)
  const addSite = pick(input.addSite, (value) => readText(value, '网址', 500))
  return {
    ...(schedule && { schedule }), ...(ai && { ai }), ...(folderAllowed !== undefined && { folderAllowed }), ...(webAllowed !== undefined && { webAllowed }),
    ...(removeSiteId !== undefined && { removeSiteId }), ...(addSite !== undefined && { addSite }),
  }
}

function readBot(value: unknown): { companionId: string } {
  return { companionId: readId(requirePlainObject(value, ['companionId']).companionId) }
}

function readPaidBot(value: unknown): { companionId: string; clientRequestId: string } {
  const input = requirePlainObject(value, ['companionId', 'clientRequestId'])
  return { companionId: readId(input.companionId), clientRequestId: readId(input.clientRequestId) }
}

function readDraft(value: unknown): { draftId: string } {
  return { draftId: readId(requirePlainObject(value, ['draftId']).draftId) }
}

function readDraftVersion(value: unknown): { draftId: string; revision: number } {
  const input = requirePlainObject(value, draftKeys)
  return { draftId: readId(input.draftId), revision: readRevision(input.revision) }
}

function readPlan(value: unknown): { companionId: string; planId: string } {
  const input = requirePlainObject(value, ['companionId', 'planId'])
  return { companionId: readId(input.companionId), planId: readId(input.planId) }
}

function readBotPart<TKey extends string>(value: unknown, key: TKey): { companionId: string } & Record<TKey, string> {
  const input = requirePlainObject(value, ['companionId', key])
  return { companionId: readId(input.companionId), [key]: readId(input[key]) } as { companionId: string } & Record<TKey, string>
}

function readOptionalPart<TKey extends string>(value: unknown, key: TKey): { companionId: string } & Partial<Record<TKey, string>> {
  const input = requirePlainObject(value, ['companionId', key])
  return { companionId: readId(input.companionId), ...(input[key] !== undefined && { [key]: readId(input[key]) }) } as { companionId: string } & Partial<Record<TKey, string>>
}

function readAnswers(value: unknown): Readonly<Record<string, readonly string[]>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('回答格式错误')
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > 10) fail('回答格式错误')
  return Object.fromEntries(entries.map(([id, labels]) => [readId(id), requireBoundedStringArray(labels, '回答', 20, (label) => readText(label, '回答', 500))]))
}

function readWrittenAnswers(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('回答格式错误')
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > 10) fail('回答格式错误')
  return Object.fromEntries(entries.map(([id, text]) => [readId(id), readText(text, '回答', 500)]))
}

export const botsDomain = defineUiDomain<CompanionDomainService>()({
  id: 'bots',
  events: 'account',
  methods: {
    getOverview: { log: 'quiet-success', input: 'none' },
    getRequestDraft: { log: 'secret', input: 'none' },
    saveRequestDraft: {
      log: 'secret',
      input(value): Input<'saveRequestDraft'> {
        const { text } = requirePlainObject(value, ['text'])
        return { text: readText(text, '任务描述', COMPANION_LIMITS.maxRequestLength) }
      },
    },
    getCompanion: { log: 'quiet-success', input: readBot },
    addPreset: {
      log: 'normal',
      input: (value): Input<'addPreset'> => ({ kind: requireEnumValue(requirePlainObject(value, ['kind']).kind, new Set(['news', 'tidy'] as const), 'Bot') }),
    },

    describeDraft: {
      log: 'secret',
      input(value): Input<'describeDraft'> {
        const input = requirePlainObject(value, ['clientRequestId', 'request', 'ai'])
        const ai = pick(input.ai, (family) => requireEnumValue(family, families, '使用的 AI'))
        return {
          clientRequestId: readId(input.clientRequestId),
          request: readText(input.request, '任务描述', COMPANION_LIMITS.maxRequestLength),
          ...(ai === undefined ? {} : { ai }),
        }
      },
    },
    updateDraft: {
      log: 'secret',
      input(value): Input<'updateDraft'> {
        const input = requirePlainObject(value, [...draftKeys, ...settingKeys, 'name', 'avatar', 'description', 'selectedFileIds'])
        const name = pick(input.name, (text) => readText(text, '名称', COMPANION_LIMITS.maxNameLength))
        const avatar = pick(input.avatar, (text) => requireEnumValue(text, avatars, '形象'))
        const description = pick(input.description, (text) => readText(text, '任务描述', COMPANION_LIMITS.maxDescriptionLength))
        const selectedFileIds = pick(input.selectedFileIds, (ids) => requireBoundedStringArray(ids, '文件', COMPANION_LIMITS.maxSourceFiles, readId))
        return {
          draftId: readId(input.draftId), revision: readRevision(input.revision), ...readSettings(input),
          ...(name !== undefined && { name }), ...(avatar && { avatar }), ...(description !== undefined && { description }), ...(selectedFileIds && { selectedFileIds }),
        }
      },
    },
    chooseDraftFolder: { log: 'normal', input: readDraftVersion },
    tryDraft: {
      log: 'secret',
      input(value): Input<'tryDraft'> {
        const input = requirePlainObject(value, [...draftKeys, 'clientRequestId', 'feedback'])
        const feedback = pick(input.feedback, (text) => readText(text, '修改意见', COMPANION_LIMITS.maxMemoryLength))
        return { draftId: readId(input.draftId), revision: readRevision(input.revision), clientRequestId: readId(input.clientRequestId), ...(feedback !== undefined && { feedback }) }
      },
    },
    enableDraft: { log: 'normal', input: readDraftVersion },
    openDraftOutput: {
      log: 'normal',
      input(value): Input<'openDraftOutput'> {
        const input = requirePlainObject(value, ['draftId', 'fileId'])
        return { draftId: readId(input.draftId), fileId: readId(input.fileId) }
      },
    },
    printDraft: { log: 'normal', input: readDraft },
    stopDraft: { log: 'normal', input: readDraft },
    discardDraft: { log: 'normal', input: readDraft },

    updateSettings: {
      log: 'secret',
      input(value): Input<'updateSettings'> {
        const input = requirePlainObject(value, ['companionId', ...settingKeys, 'scheduleEnabled', 'chooseFolder', 'folderId', 'selectedFileIds'])
        if ('chooseFolder' in input) {
          if (input.chooseFolder !== true || Object.keys(input).length !== 2) fail('请单独选择文件夹')
          return { companionId: readId(input.companionId), chooseFolder: true }
        }
        if ('folderId' in input || 'selectedFileIds' in input) {
          const selectedFileIds = requireBoundedStringArray(input.selectedFileIds, '文件', COMPANION_LIMITS.maxSourceFiles, readId)
          if (selectedFileIds.length === 0 || Object.keys(input).length !== 3) fail('请重新选择文件')
          return { companionId: readId(input.companionId), folderId: readId(input.folderId), selectedFileIds }
        }
        const scheduleEnabled = pick(input.scheduleEnabled, (enabled) => requireBoolean(enabled, '自动运行'))
        return { companionId: readId(input.companionId), ...readSettings(input), ...(scheduleEnabled !== undefined && { scheduleEnabled }) }
      },
    },
    updateNewsSettings: {
      log: 'secret',
      input(value): Input<'updateNewsSettings'> {
        const input = requirePlainObject(value, ['companionId', 'topics', 'recommendedSourcesEnabled', 'removeSiteId', 'addSite'])
        const topics = pick(input.topics, (list) => requireBoundedStringArray(list, '主题', COMPANION_LIMITS.maxTopics, (topic) => readText(topic, '主题', COMPANION_LIMITS.maxTopicLength)))
        const recommendedSourcesEnabled = pick(input.recommendedSourcesEnabled, (enabled) => requireBoolean(enabled, '推荐来源'))
        const { removeSiteId, addSite } = readSettings({ removeSiteId: input.removeSiteId, addSite: input.addSite })
        return {
          companionId: readId(input.companionId), ...(topics && { topics }), ...(recommendedSourcesEnabled !== undefined && { recommendedSourcesEnabled }),
          ...(removeSiteId !== undefined && { removeSiteId }), ...(addSite !== undefined && { addSite }),
        }
      },
    },
    chooseTidyFolder: {
      log: 'normal',
      input(value): Input<'chooseTidyFolder'> {
        const input = requirePlainObject(value, ['companionId', 'clientRequestId', 'place'])
        return { companionId: readId(input.companionId), clientRequestId: readId(input.clientRequestId), place: requireEnumValue(input.place, new Set(['downloads', 'desktop', 'other'] as const), '文件夹') }
      },
    },

    runNow: { log: 'normal', input: readPaidBot },
    continueRun: {
      log: 'normal',
      input(value): Input<'continueRun'> {
        return value && typeof value === 'object' && 'saveAnswerId' in value ? readBotPart(value, 'saveAnswerId') : readPaidBot(value)
      },
    },
    stopRun: { log: 'normal', input: readBot },
    pause: { log: 'normal', input: readBot },
    resume: { log: 'normal', input: readBot },
    remove: { log: 'normal', input: readBot },
    undoRemove: { log: 'normal', input: (value): Input<'undoRemove'> => ({ undoToken: readId(requirePlainObject(value, ['undoToken']).undoToken) }) },

    answerQuestion: {
      log: 'secret',
      input(value): Input<'answerQuestion'> {
        const input = requirePlainObject(value, ['companionId', 'clientRequestId', 'requestId', 'answers', 'freeTextAnswers', 'unanswered', 'remember'])
        const freeTextAnswers = pick(input.freeTextAnswers, readWrittenAnswers)
        const unanswered = pick(input.unanswered, (flag) => requireBoolean(flag, '没有回答'))
        const remember = pick(input.remember, (text) => readText(text, '记忆', COMPANION_LIMITS.maxMemoryLength))
        return {
          companionId: readId(input.companionId), clientRequestId: readId(input.clientRequestId), requestId: readId(input.requestId), answers: readAnswers(input.answers),
          ...(freeTextAnswers && { freeTextAnswers }), ...(unanswered !== undefined && { unanswered }), ...(remember !== undefined && { remember }),
        }
      },
    },
    decideNewFiles: {
      log: 'normal',
      input(value): Input<'decideNewFiles'> {
        const input = requirePlainObject(value, ['companionId', 'fileIds', 'decision'])
        return {
          companionId: readId(input.companionId), fileIds: requireBoundedStringArray(input.fileIds, '文件', maximumFiles, readId),
          decision: requireEnumValue(input.decision, new Set(['allow', 'ignore'] as const), '选择'),
        }
      },
    },

    saveMemory: {
      log: 'secret',
      input(value): Input<'saveMemory'> {
        const input = requirePlainObject(value, ['companionId', 'memoryId', 'restoreId', 'text'])
        const memoryId = pick(input.memoryId, readId)
        const restoreId = pick(input.restoreId, readId)
        if (restoreId !== undefined && (memoryId !== undefined || !/^[\w-]{1,80}$/.test(restoreId))) fail('记忆编号无效')
        return {
          companionId: readId(input.companionId), text: readText(input.text, '记忆', COMPANION_LIMITS.maxMemoryLength),
          ...(memoryId !== undefined && { memoryId }), ...(restoreId !== undefined && { restoreId }),
        }
      },
    },
    removeMemory: { log: 'normal', input: (value): Input<'removeMemory'> => readBotPart(value, 'memoryId') },
    setNewsItemReduced: {
      log: 'normal',
      input(value): Input<'setNewsItemReduced'> {
        const input = requirePlainObject(value, ['companionId', 'itemId', 'reduced'])
        return { companionId: readId(input.companionId), itemId: readId(input.itemId), reduced: requireBoolean(input.reduced, '减少此类内容') }
      },
    },
    openNewsSource: { log: 'normal', input: (value): Input<'openNewsSource'> => readBotPart(value, 'itemId') },

    updateTidyPlan: {
      log: 'secret',
      input(value): Input<'updateTidyPlan'> {
        const input = requirePlainObject(value, ['companionId', 'planId', 'revision', 'moveFile', 'renameFolder'])
        const moveFile = pick(input.moveFile, (change) => {
          const move = requirePlainObject(change, ['fileId', 'targetFolderId'])
          return { fileId: readId(move.fileId), targetFolderId: move.targetFolderId === null ? null : readId(move.targetFolderId) }
        })
        const renameFolder = pick(input.renameFolder, (change) => {
          const rename = requirePlainObject(change, ['folderId', 'name'])
          return { folderId: readId(rename.folderId), name: readText(rename.name, '文件夹名', 100) }
        })
        return {
          companionId: readId(input.companionId), planId: readId(input.planId), revision: readRevision(input.revision),
          ...(moveFile && { moveFile }), ...(renameFolder && { renameFolder }),
        }
      },
    },
    confirmTidyPlan: {
      log: 'normal',
      input(value): Input<'confirmTidyPlan'> {
        const input = requirePlainObject(value, ['companionId', 'planId', 'revision'])
        return { companionId: readId(input.companionId), planId: readId(input.planId), revision: readRevision(input.revision) }
      },
    },
    continueTidyPlan: {
      log: 'normal',
      input(value): Input<'continueTidyPlan'> {
        const input = requirePlainObject(value, ['companionId', 'planId', 'saveRevision'])
        const plan = { companionId: readId(input.companionId), planId: readId(input.planId) }
        return 'saveRevision' in input ? { ...plan, saveRevision: readRevision(input.saveRevision) } : plan
      },
    },
    restoreTidyPlan: { log: 'normal', input: readPlan },

    openOutput: { log: 'normal', input: (value): Input<'openOutput'> => readOptionalPart(value, 'fileId') },
    openTidyFolder: { log: 'normal', input: (value): Input<'openTidyFolder'> => readOptionalPart(value, 'folderId') },
    printResult: { log: 'normal', input: (value): Input<'printResult'> => readBotPart(value, 'runId') },
  },
})
