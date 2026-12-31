import type { BotEngine } from './bot-engine'
import { BotStepError } from './bot-errors'
import type { StoredBot } from './bot-schema'
import type { CompanionRunRecord } from './contract'
import { buildTidyMessages, parseTidyAnswer } from './tidy-classify'
import { folderDisplayName, listTidyFiles, tidyLimits, type FolderGuardContext, type TidyFileCount } from './tidy-folder'

const emptyChoiceSummary = '这个文件夹里没有可整理的文件，请选择其他文件夹'

/** 运行记录只保留结果和摘要。只认选目录时的专用摘要，旧记录和正常任务仍按原样报结果。 */
export function isEmptyTidyChoice(run: CompanionRunRecord | null): boolean {
  return run?.outcome === 'completed' && run.scheduledFor === null && run.summary === emptyChoiceSummary
}

/** 文件明明在那儿，不能说没有。写清是因为刚改动过，过多久再来。 */
function describeRecentFiles(recent: number): string {
  return `有 ${recent} 个文件刚改动过，请 ${tidyLimits.recentMs / 60_000} 分钟后再来整理`
}

interface TidyEngineOptions {
  folders: FolderGuardContext
  now(): number
  isElevated(): boolean
  onCount(bot: StoredBot, count: TidyFileCount): void
}

export function createTidyEngine({ folders, now, isElevated, onCount }: TidyEngineOptions): BotEngine {
  return {
    async prepare(bot, { signal }) {
      if (!bot.folder?.allowed) throw new BotStepError('folder-unavailable', '读取文件夹', '请先选择文件夹')
      if (isElevated()) throw new BotStepError('folder-not-allowed', '读取文件夹', '请不要用管理员身份打开星芒，再使用文件整理')
      const { files, remaining, recent } = await listTidyFiles(bot.folder.path, folders, now())
      signal.throwIfAborted()
      onCount(bot, { count: files.length + remaining, recent })
      if (files.length === 0) return { outcome: 'completed', summary: recent > 0 ? describeRecentFiles(recent) : '没有需要整理的文件', changes: { tidy: null } }
      const stored = files.map((file, index) => ({ fileId: `file-${index + 1}`, ...file }))
      return {
        messages: buildTidyMessages(stored, bot.memories),
        material: { kind: 'tidy', root: bot.folder.path, files: stored, remaining },
      }
    },

    async finish(_bot, { frozen, answer, runId }) {
      const { material } = frozen!
      if (material.kind !== 'tidy') throw new Error('材料对不上')
      const plan = parseTidyAnswer(answer, material.files)
      if (plan.folders.length === 0) return { outcome: 'completed', summary: '没有找到能归类的文件', changes: { tidy: null } }
      return {
        outcome: 'awaiting-confirmation',
        summary: `生成“${folderDisplayName(material.root, folders)}”文件夹的整理方案`,
        changes: {
          tidy: { planId: runId, revision: 1, phase: 'awaiting-confirmation', root: material.root, ...plan, remaining: material.remaining, journal: null, notMoved: [], notRestored: [] },
        },
      }
    },
  }
}
