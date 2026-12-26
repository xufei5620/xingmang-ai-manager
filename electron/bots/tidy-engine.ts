import type { BotEngine } from './bot-engine'
import { BotStepError } from './bot-errors'
import { buildTidyMessages, parseTidyAnswer } from './tidy-classify'
import { folderDisplayName, listTidyFiles, type FolderGuardContext } from './tidy-folder'

export function createTidyEngine({ folders, now, isElevated }: { folders: FolderGuardContext; now: () => number; isElevated: () => boolean }): BotEngine {
  return {
    async prepare(bot) {
      if (!bot.folder?.allowed) throw new BotStepError('folder-unavailable', '读取文件夹', '请先选择文件夹')
      if (isElevated()) throw new BotStepError('folder-not-allowed', '读取文件夹', '请不要用管理员身份打开星芒，再使用文件整理')
      const { files, remaining } = await listTidyFiles(bot.folder.path, folders, now())
      if (files.length === 0) return { outcome: 'completed', summary: '没有需要整理的文件', changes: { tidy: null } }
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
