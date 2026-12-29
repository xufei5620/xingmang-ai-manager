import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { hasExactKeys, isArrayOf, isBoundedText, isIntegerBetween, isUnique, matches } from '../cloud-config/shape'
import { isRecoveryUuid } from '../recovery-inbox-v1'
import type { RecoveryRoot } from '../recovery-media-root'
import type { CanvasPromptList, CanvasPromptSummary } from '../ui-bridge/core/canvas-contract'
import { isCanvasTimestamp } from './canvas-document'
import { CanvasFailure } from './canvas-failure'
import type { CanvasFolder } from './canvas-folder'
import { officialPrompts } from './canvas-prompt-catalog'
import { maximumPromptLength } from './canvas-turns'
import { readKeptJson, writeKeptJson, type KeptJsonFormat } from './kept-json-file'

const maximumFavorites = 1_000
export const maximumOwnPrompts = 300
export const officialPromptId = /^[a-z][a-z0-9-]{2,59}$/

export interface OwnPrompt {
  readonly promptId: string
  readonly title: string
  readonly text: string
  readonly category: string
  readonly createdAt: string
}

export interface StoredPrompts {
  readonly version: 1
  /** 收藏的现成提示词，新的在前。这一版不认得的编号也留着，可能是更新的版本收的。 */
  readonly favorites: readonly string[]
  /** 客户自己存的，新的在前。存着就算收藏。 */
  readonly own: readonly OwnPrompt[]
}

function isOwnPrompt(value: unknown): value is OwnPrompt {
  return hasExactKeys(value, ['promptId', 'title', 'text', 'category', 'createdAt'])
    && isRecoveryUuid(value.promptId) && isBoundedText(value.title, 1, 120) && isBoundedText(value.category, 1, 40)
    && typeof value.text === 'string' && value.text.length > 0 && value.text.length <= maximumPromptLength
    && isCanvasTimestamp(value.createdAt)
}

export const promptsFormat: KeptJsonFormat<StoredPrompts> = {
  label: '提示词收藏',
  // 中文一个字三个字节，全存满也放得下。
  maximumBytes: 10 * 1024 * 1024,
  read(text) {
    let value: unknown
    try { value = JSON.parse(text) } catch {
      // 收藏文件先写版本。正文的转义坏了也不能把能认出的新版当坏文件移走。
      // 与 JSON.parse 一样，2、2.0、2e0 表示同一个版本。必须读到完整的数和后面的分隔符。
      const header = /^\s*\{\s*"version"\s*:\s*((?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*[,}]/.exec(text)
      return header && isIntegerBetween(Number(header[1]), 2, Number.MAX_SAFE_INTEGER)
        ? { state: 'newer-version' } : { state: 'damaged' }
    }
    if (typeof value === 'object' && value !== null && 'version' in value && isIntegerBetween(value.version, 2, Number.MAX_SAFE_INTEGER)) {
      return { state: 'newer-version' }
    }
    return hasExactKeys(value, ['version', 'favorites', 'own']) && value.version === 1
      && isArrayOf(value.favorites, 0, maximumFavorites, (id): id is string => matches(id, officialPromptId)) && isUnique(value.favorites)
      && isArrayOf(value.own, 0, maximumOwnPrompts, isOwnPrompt) && isUnique(value.own.map(({ promptId }) => promptId))
      ? { state: 'ready', value: { version: 1, favorites: value.favorites, own: value.own } } : { state: 'damaged' }
  },
}

/** 两个素材文件夹合到一起：两边收的都留着，同一段话只留一条。多出来一条客户自己能删，少一条找不回来。 */
export function mergePrompts(kept: StoredPrompts, other: StoredPrompts): StoredPrompts | null {
  const favorites = [...new Set([...kept.favorites, ...other.favorites])]
  const texts = new Set(kept.own.map(({ text }) => text))
  const ids = new Set(kept.own.map(({ promptId }) => promptId))
  const own = [...kept.own, ...other.own.filter(({ promptId, text }) => !ids.has(promptId) && !texts.has(text))]
  return own.length > maximumOwnPrompts || favorites.length > maximumFavorites ? null : { version: 1, favorites, own }
}

function summarize({ promptId, title, text, category }: OwnPrompt): CanvasPromptSummary {
  return { promptId, origin: 'mine', category, title, text, favorite: true }
}

export function createCanvasPrompts(options: { now?(): number } = {}) {
  const now = options.now ?? Date.now

  function filePath(root: RecoveryRoot): string {
    return path.join(root.directory, 'projects', 'v1', 'prompts.json')
  }

  async function load(root: RecoveryRoot, saving = false): Promise<{ stored: StoredPrompts; recovery?: CanvasPromptList['recovery'] }> {
    const kept = await readKeptJson(filePath(root), promptsFormat)
    if (kept.state === 'ready') return { stored: kept.value, recovery: kept.fromBackup ? 'backup' : undefined }
    // 查看收藏时仍要说明旧内容读不出。另加一条时才让写入方把新版备份改名留好。
    if (kept.state === 'newer-version' && !(saving && kept.fromBackup)) {
      throw new CanvasFailure('NEWER_VERSION', '提示词收藏是用更新的版本存的，请先更新星芒。')
    }
    // 坏了的从空的重新记，下次存的时候坏的那份改名留着（kept-json-file.ts）。
    return { stored: { version: 1, favorites: [], own: [] }, recovery: kept.state === 'damaged' ? 'damaged' : undefined }
  }

  async function update<T>(folder: CanvasFolder, change: (stored: StoredPrompts) => { readonly next: StoredPrompts; readonly answer: T }): Promise<T> {
    return folder.change(async (root) => {
      const { stored } = await load(root, true)
      const { next, answer } = change(stored)
      if (next !== stored) await writeKeptJson(filePath(root), next, promptsFormat, folder.assertCurrent)
      return answer
    })
  }

  return {
    /** 自己存的排在最前面。 */
    async list(folder: CanvasFolder): Promise<CanvasPromptList> {
      const { stored: { favorites, own }, recovery } = await folder.read(load)
      const kept = new Set(favorites)
      const prompts: CanvasPromptSummary[] = [
        ...own.map(summarize),
        ...officialPrompts.map((prompt) => ({ ...prompt, origin: 'official' as const, favorite: kept.has(prompt.promptId) })),
      ]
      return { prompts, recovery }
    },
    save: (folder: CanvasFolder, input: Pick<OwnPrompt, 'title' | 'text' | 'category'> & { readonly afterPromptId?: string }) => update(folder, (stored) => {
      // 同一段话再存一次，还是那一条。
      const known = stored.own.find(({ text }) => text === input.text)
      if (known) return { next: stored, answer: summarize(known) }
      if (stored.own.length >= maximumOwnPrompts) throw new CanvasFailure('LIMIT_REACHED', `自己的提示词最多存 ${maximumOwnPrompts} 条，请先删掉不用的。`)
      const { title, text, category } = input
      const prompt: OwnPrompt = { promptId: randomUUID(), title, text, category, createdAt: new Date(now()).toISOString() }
      // 只在自己的列表里找上一条。原来的位置不在了也先把内容存下来。
      const own = [...stored.own]
      const index = own.findIndex(({ promptId }) => promptId === input.afterPromptId) + 1
      own.splice(index, 0, prompt)
      return { next: { ...stored, own }, answer: summarize(prompt) }
    }),
    setFavorite: (folder: CanvasFolder, promptId: string, favorite: boolean) => update(folder, (stored) => {
      if (stored.favorites.includes(promptId) === favorite) return { next: stored, answer: null }
      if (favorite && !officialPrompts.some((prompt) => prompt.promptId === promptId)) throw new CanvasFailure('NOT_FOUND', '没有找到这条提示词。')
      if (favorite && stored.favorites.length >= maximumFavorites) throw new CanvasFailure('LIMIT_REACHED', '收藏太多了，请先取消一些。')
      const others = stored.favorites.filter((id) => id !== promptId)
      return { next: { ...stored, favorites: favorite ? [promptId, ...others] : others }, answer: null }
    }),
    remove: (folder: CanvasFolder, promptId: string) => update(folder, (stored) => {
      const own = stored.own.filter((prompt) => prompt.promptId !== promptId)
      return { next: own.length === stored.own.length ? stored : { ...stored, own }, answer: null }
    }),
  }
}
