import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAXIMUM_INDEXED_ASSETS, type AiAssetMediaType } from './ai-asset-index'
import {
  chatHistoryDirectoryName, MAX_CHAT_HISTORY_CONVERSATIONS, MAX_CHAT_HISTORY_FILE_BYTES, MAX_CHAT_HISTORY_TOTAL_BYTES,
} from './ai-chat-history-store'
import { AI_CHAT_LIMITS, AI_CHAT_PHRASE_LIMITS, AI_CHAT_TEXT_FILE_LIMITS } from './ai-chat-protocol'
import { readDirectoryEntries } from './bounded-directory'
import { isRecord } from './input-guards'
import { accountRealms, realmForExplicitSite, requireRealmUserId } from './realm-account'
import { redactSecretPatterns } from './redaction-patterns'
import { findReparseComponent, readSafeUtf8File } from './safe-local-data'
import { embedsLocationOrMarkup, type VaultContext, type VaultEntry } from './vault-context'
import { videoStudioPlanLimits } from './video-studio-plan'
import {
  MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES, MAX_VIDEO_STUDIO_PROJECTS, MAX_VIDEO_STUDIO_PROJECTS_TOTAL_BYTES,
  videoStudioProjectsDirectoryName,
} from './video-studio-project-store'

type Kind = 'conversation' | 'studio'
type AssetRefs = Map<string, AiAssetMediaType>

/** Raw legacy JSON and references for main-process copies only. Never send these to a window. */
export interface VaultHistorySource {
  readonly content: string
  readonly assetIds: readonly string[]
  readonly assets: readonly { readonly assetId: string; readonly kind: AiAssetMediaType }[]
}

interface Member {
  readonly key: string
  readonly conversationId?: string
}

interface History {
  readonly kind: Kind
  readonly directory: string
  readonly scope: string
  readonly fileLimit: number
  remaining: number
}

interface ParsedItem {
  readonly title: string
  readonly preview: string
  readonly updatedAt: number
  readonly assets: AssetRefs
}

const label = '历史记录'
const chatKey = /^[a-zA-Z0-9_-]{1,64}$/
const videoFile = /^p-([a-zA-Z0-9_-]{1,64})\.json$/
const memberId = /^[a-f0-9]{32}$/
const assetPattern = /^[a-zA-Z0-9_-]{43}$/

function historyOf(context: VaultContext, kind: Kind): History {
  context.assertCurrent()
  const { identity, userData } = context
  const realm = realmForExplicitSite(identity.siteId)
  if (identity.realmId !== realm || identity.accountOrigin !== accountRealms[realm].origin
    || !Number.isSafeInteger(identity.sessionRevision) || identity.sessionRevision < 0
    || !path.isAbsolute(userData) || /^[\\/]{2}/.test(userData) || userData.includes('\0')
    || userData.split(/[\\/]/).includes('..')
    || (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(userData) || userData.slice(2).includes(':')))) {
    throw new Error('历史记录归属无效')
  }
  // Both classic stores hashed the renderer's realm:user scope directly under userData.
  const scope = realm + ':' + requireRealmUserId(identity.userId)
  return kind === 'conversation' ? {
    kind, scope, directory: path.join(userData, 'chat-history', chatHistoryDirectoryName(scope)),
    fileLimit: MAX_CHAT_HISTORY_FILE_BYTES, remaining: MAX_CHAT_HISTORY_TOTAL_BYTES,
  } : {
    kind, scope, directory: path.join(userData, 'video-projects', videoStudioProjectsDirectoryName(scope)),
    fileLimit: MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES, remaining: MAX_VIDEO_STUDIO_PROJECTS_TOTAL_BYTES,
  }
}

// Studio has no required owner field. If a record does carry one, it must agree
// with the canonical hashed scope; the old site alias is never an API account.
function matchesScope(record: Record<string, unknown>, scope: string): boolean {
  const [realm, user] = scope.split(':')
  return (record.owner === undefined || record.owner === scope)
    && (record.userId === undefined || record.userId === user || record.userId === Number(user))
    && (record.realmId === undefined || record.realmId === realm)
    && (record.siteId === undefined || realmForExplicitSite(record.siteId) === realm)
}

function placeholder(kind: Kind, id: string, state: 'damaged' | 'missing' = 'damaged'): VaultEntry {
  return {
    kind, id, state, title: kind === 'conversation' ? '历史对话' : '视频草稿',
    preview: state === 'missing' ? '原文件已找不到' : '原文件无法读取',
  }
}

// Reject a redirected scope even if a same-user relocation would otherwise be allowed.
// In particular, the other account's directory is also inside this user's profile.
function studioDirectory(directory: string): fs.BigIntStats | null | undefined {
  if (findReparseComponent(directory)) return null
  try {
    const stats = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false })
    if (!stats) return undefined
    return stats.isDirectory() && !stats.isSymbolicLink() ? stats : null
  } catch {
    return null
  }
}

async function readFile(context: VaultContext, history: History, name: string): Promise<string | null | undefined> {
  const file = path.join(history.directory, name)
  context.assertCurrent()
  if (history.remaining <= 0 || findReparseComponent(file)) return undefined
  const text = await readSafeUtf8File(file, label, Math.min(history.fileLimit, history.remaining)).catch(() => undefined)
  // A stale lease terminates the entire inspection, including on a failed read.
  context.assertCurrent()
  if (typeof text === 'string') history.remaining -= Buffer.byteLength(text)
  return findReparseComponent(file) ? undefined : text
}

function validChatId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160
}

function indexedMembers(text: string, scope: string): Member[] | null {
  const index: unknown = JSON.parse(text)
  if (!isRecord(index) || index.version !== 3 || index.owner !== scope || !matchesScope(index, scope)
    || !Array.isArray(index.conversations) || index.conversations.length > MAX_CHAT_HISTORY_CONVERSATIONS) return null
  const keys = new Set<string>()
  const ids = new Set<string>()
  const members: Member[] = []
  for (const row of index.conversations) {
    if (!isRecord(row) || !validChatId(row.id) || typeof row.key !== 'string' || !chatKey.test(row.key)
      || ids.has(row.id) || keys.has(row.key)) return null
    keys.add(row.key)
    ids.add(row.id)
    members.push({ key: row.key, conversationId: row.id })
  }
  return members
}

async function studioMembers(context: VaultContext, directory: string): Promise<Member[] | null> {
  // Unlike the chat index, the video index is only a localStorage migration marker.
  // Reading it as a membership list would hide projects on machines with no old drafts.
  context.assertCurrent()
  const before = studioDirectory(directory)
  if (before === undefined) return []
  if (!before) return null
  const entries = await readDirectoryEntries(directory, 1024, label).catch(() => null)
  context.assertCurrent()
  if (!entries) return null
  const after = studioDirectory(directory)
  if (!after || before.ino !== after.ino || before.dev !== after.dev) return null
  const members: Member[] = []
  for (const entry of entries) {
    const match = videoFile.exec(entry.name)
    if (match) members.push({ key: match[1] })
  }
  if (members.length > MAX_VIDEO_STUDIO_PROJECTS) return null
  return members.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

function displayText(value: unknown, maximum: number): string {
  if (typeof value !== 'string') return ''
  // Drop the entire field when it can embed a path, markup or a runtime payload.
  // Cutting a credential first would defeat the existing shape and field redactors.
  const line = value.slice(0, 4096).replace(/\s+/g, ' ').trim()
  if (embedsLocationOrMarkup(line)) return ''
  if (/sk-|bearer\s|(?:token|secret|password|key|密码|密钥)["']?\s*[:=：]/i.test(line)) return ''
  return redactSecretPatterns(line).slice(0, maximum)
}

function addAsset(assets: AssetRefs, ref: unknown, kind: AiAssetMediaType): boolean {
  if (!isRecord(ref) || typeof ref.assetId !== 'string' || !assetPattern.test(ref.assetId)) return false
  const previous = assets.get(ref.assetId)
  if (previous ? previous !== kind : assets.size >= MAXIMUM_INDEXED_ASSETS) return false
  assets.set(ref.assetId, kind)
  return true
}

function validImages(value: unknown, assets: AssetRefs): boolean {
  return value === undefined || (Array.isArray(value) && value.every((image) => addAsset(assets, image, 'image')))
}

function validTextFiles(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length <= AI_CHAT_TEXT_FILE_LIMITS.filesPerMessage
    && value.every((item) => isRecord(item) && typeof item.name === 'string' && item.name.length > 0 && item.name.length <= 255
      && typeof item.text === 'string' && item.text.length <= AI_CHAT_LIMITS.messageLength))
}

function validText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string'
}

function parseConversation(value: unknown, scope: string, member: Member): ParsedItem | null {
  if (!isRecord(value) || value.version !== 3 || value.owner !== scope || !matchesScope(value, scope)) return null
  const chat = value.conversation
  const assets: AssetRefs = new Map()
  if (!isRecord(chat) || chat.id !== member.conversationId || !matchesScope(chat, scope) || !Array.isArray(chat.messages)
    || !validText(chat.title) || !validText(chat.draft) || !validTextFiles(chat.draftFiles)
    || !validImages(chat.draftImages, assets)) return null
  const ids = new Set<string>()
  let preview = ''
  for (const message of chat.messages) {
    if (!isRecord(message) || !validChatId(message.id) || ids.has(message.id)
      || (message.role !== 'user' && message.role !== 'assistant') || !validText(message.content)
      || !validText(message.reasoning) || !validTextFiles(message.files)
      || !validImages(message.assets, assets) || !validImages(message.images, assets)) return null
    ids.add(message.id)
    if (message.video !== undefined) {
      if (!isRecord(message.video) || message.role !== 'assistant'
        || (message.video.clip !== undefined && !addAsset(assets, message.video.clip, 'video'))) return null
    }
    if (!preview) preview = displayText(message.content, 240)
  }
  return {
    title: displayText(chat.title, 80) || '历史对话',
    preview: preview || chat.messages.length + ' 条消息',
    updatedAt: typeof chat.updatedAt === 'number' && Number.isFinite(chat.updatedAt) && chat.updatedAt > 0 ? chat.updatedAt : 0,
    assets,
  }
}

function parseStudio(value: unknown, scope: string): ParsedItem | null {
  if (!isRecord(value) || value.version !== 1 || !matchesScope(value, scope)) return null
  const project = value.project
  if (!isRecord(project) || project.version !== 1 || !matchesScope(project, scope) || !isRecord(project.settings) || !Array.isArray(project.shots)
    || project.shots.length > videoStudioPlanLimits.maximumShots || !validText(project.title)
    || !validText(project.settings.idea) || !validText(value.name)) return null
  const assets: AssetRefs = new Map()
  for (const shot of project.shots) {
    if (!isRecord(shot) || !validText(shot.prompt) || !validText(shot.caption)
      || (shot.image !== undefined && !addAsset(assets, shot.image, 'image'))
      || (shot.clip !== undefined && !addAsset(assets, shot.clip, 'video'))) return null
  }
  if (project.music !== undefined && !addAsset(assets, project.music, 'audio')) return null
  if (project.exported !== undefined && !addAsset(assets, project.exported, 'video')) return null
  // canvasProjectId is an optional link, never a command to open, create or repair a project.
  return {
    title: displayText(value.name, 40) || displayText(project.title, 40) || '视频草稿',
    preview: displayText(project.settings.idea, 240) || project.shots.length + ' 个镜头',
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) && value.updatedAt > 0 ? value.updatedAt : 0,
    assets,
  }
}

function parseItem(text: string, history: History, member: Member): ParsedItem | null {
  try {
    const value: unknown = JSON.parse(text)
    return history.kind === 'conversation' ? parseConversation(value, history.scope, member) : parseStudio(value, history.scope)
  } catch {
    return null
  }
}

async function listMembers(context: VaultContext, history: History): Promise<Member[] | null> {
  if (history.kind === 'studio') return studioMembers(context, history.directory)
  const index = await readFile(context, history, 'index.json')
  context.assertCurrent()
  // Never enumerate c-*.json or fall back to localStorage, even if the index is missing.
  if (index === null) return []
  if (index === undefined) return null
  try {
    return indexedMembers(index, history.scope)
  } catch {
    return null
  }
}

interface Inspection {
  entries: VaultEntry[]
  source: VaultHistorySource | null
}

async function inspect(context: VaultContext, kind: Kind, selection?: string): Promise<Inspection> {
  const history = historyOf(context, kind)
  const members = await listMembers(context, history)
  context.assertCurrent()
  if (!members) return { entries: [placeholder(kind, 'index')], source: null }
  const rows: { entry: VaultEntry; updatedAt: number }[] = []
  for (const member of members) {
    // A legacy key or conversation ID is user-controlled text. Never expose or accept it as a path.
    const id = createHash('sha256').update(JSON.stringify([kind, history.scope, member.key, member.conversationId])).digest('hex').slice(0, 32)
    if (selection !== undefined && selection !== id) continue
    const name = (kind === 'conversation' ? 'c-' : 'p-') + member.key + '.json'
    const text = await readFile(context, history, name)
    context.assertCurrent()
    const item = typeof text === 'string' ? parseItem(text, history, member) : null
    if (!item || typeof text !== 'string') {
      rows.push({ entry: placeholder(kind, id, text === null ? 'missing' : 'damaged'), updatedAt: 0 })
    } else if (selection !== undefined) {
      const assets = Array.from(item.assets, ([assetId, kind]) => ({ assetId, kind }))
      context.assertCurrent()
      return { entries: [], source: { content: text, assetIds: [...item.assets.keys()], assets } }
    } else {
      const entry: VaultEntry = { kind, id, title: item.title, preview: item.preview, state: 'ready', recordedAt: item.updatedAt }
      rows.push({ entry, updatedAt: item.updatedAt })
    }
  }
  if (kind === 'studio') rows.sort((a, b) => b.updatedAt - a.updatedAt)
  context.assertCurrent()
  return { entries: rows.map((row) => row.entry), source: null }
}

/** 0.2.27 聊天里存的「常用的话」，跟对话名单在同一份文件里。坏的那几条跳过，跟那一版自己读的时候一样。 */
export async function readVaultPhrases(context: VaultContext): Promise<readonly string[]> {
  const history = historyOf(context, 'conversation')
  const text = await readFile(context, history, 'index.json')
  if (typeof text !== 'string') return []
  try {
    const index: unknown = JSON.parse(text)
    if (!isRecord(index) || index.version !== 3 || index.owner !== history.scope || !matchesScope(index, history.scope) || !Array.isArray(index.phrases)) return []
    return index.phrases.filter((phrase): phrase is string => (
      typeof phrase === 'string' && phrase.trim() !== '' && phrase.length <= AI_CHAT_PHRASE_LIMITS.length
    )).slice(0, AI_CHAT_PHRASE_LIMITS.count)
  } catch {
    // 名单读不出来时，「对话」里已经有一条写明了，这里不再多说一遍。
    return []
  }
}

export async function inspectVaultConversations(context: VaultContext): Promise<readonly VaultEntry[]> {
  const result = await inspect(context, 'conversation')
  context.assertCurrent()
  return result.entries
}

export async function inspectVaultStudio(context: VaultContext): Promise<readonly VaultEntry[]> {
  const result = await inspect(context, 'studio')
  context.assertCurrent()
  return result.entries
}

export async function readVaultConversation(context: VaultContext, id: string): Promise<VaultHistorySource | null> {
  context.assertCurrent()
  if (typeof id !== 'string' || !memberId.test(id)) return null
  const result = await inspect(context, 'conversation', id)
  context.assertCurrent()
  return result.source
}

export async function readVaultStudio(context: VaultContext, id: string): Promise<VaultHistorySource | null> {
  context.assertCurrent()
  if (typeof id !== 'string' || !memberId.test(id)) return null
  const result = await inspect(context, 'studio', id)
  context.assertCurrent()
  return result.source
}
