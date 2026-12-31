import path from 'node:path'
import { canvasPromptPresetFile, canvasPromptPresetLabel, maximumCanvasPromptPresetBytes, parseCanvasPromptPresets } from './canvas-prompt-preset-store'
import { accountRealms, realmForExplicitSite, requireRealmUserId } from './realm-account'
import { resolveRealmDataRoots } from './realm-data-roots'
import { findReparseComponent, readSafeUtf8File } from './safe-local-data'
import type { VaultContext } from './vault-context'
import { readVaultPhrases } from './vault-conversations'
import { boundedText, prose } from './vault-text'

const defaultPromptNameLength = 60

/** 0.2.27 里客户自己存下的短文字，1.0 只给看、给复制，原文件一个字不动。 */
export interface SavedText {
  readonly kind: 'phrases' | 'prompts'
  readonly title: string
  readonly preview: string
  readonly state: 'ready' | 'damaged'
  /** 打开时重读一次，名单读完以后又改过的也看得到。 */
  readSaved(): Promise<string>
}

/** 在旧画布里存提示词，名字就是第一行的前 60 个字。这种只写正文，不然同一句会显示两遍；客户自己起的名字照写。 */
function promptText({ name, prompt }: { readonly name: string; readonly prompt: string }): string {
  const title = prose(name).trim()
  const text = prose(prompt)
  const firstLine = text.trim().split('\n', 1)[0].trim()
  return firstLine.slice(0, defaultPromptNameLength).trim() === title ? text : title + '\n' + text
}

/** 没存过是空的，读不出来才抛错。 */
async function readPrompts(context: VaultContext): Promise<readonly string[]> {
  context.assertCurrent()
  const { identity, userData } = context
  const realm = realmForExplicitSite(identity.siteId)
  if (realm !== identity.realmId || identity.accountOrigin !== accountRealms[realm].origin) throw new Error('账号信息不一致，请重新登录。')
  const userId = Number(requireRealmUserId(identity.userId))
  const file = canvasPromptPresetFile(path.join(resolveRealmDataRoots(userData, realm).rootDirectory, 'canvas-content'), userId)
  if (findReparseComponent(file)) throw new Error('画布提示词的位置无效')
  const content = await readSafeUtf8File(file, canvasPromptPresetLabel, maximumCanvasPromptPresetBytes)
  context.assertCurrent()
  if (content === null) return []
  return parseCanvasPromptPresets(content, userId).items.map(promptText)
}

async function readPhrases(context: VaultContext): Promise<readonly string[]> {
  const phrases = await readVaultPhrases(context)
  context.assertCurrent()
  return phrases.map(prose)
}

const savedTexts = [
  { kind: 'phrases', title: '常用的话', read: readPhrases },
  { kind: 'prompts', title: '画布提示词', read: readPrompts },
] as const

export async function inspectSavedText(context: VaultContext): Promise<readonly SavedText[]> {
  const found: SavedText[] = []
  for (const { kind, title, read } of savedTexts) {
    const readSaved = async () => boundedText(await read(context))
    try {
      const { length } = await read(context)
      if (length > 0) found.push({ kind, title, preview: length + ' 条', state: 'ready', readSaved })
    } catch {
      // 换了账号就整份作废，不能当成“读不出来”列给下一个人。
      context.assertCurrent()
      found.push({ kind, title, preview: '原文件无法读取', state: 'damaged', readSaved })
    }
  }
  return found
}
