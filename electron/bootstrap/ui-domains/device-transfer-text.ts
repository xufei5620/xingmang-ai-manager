import { MAX_CHAT_HISTORY_CONVERSATIONS } from '../../ai-chat-history-store'
import { MAX_CONVERSATION_TEXT_BYTES, MAX_DATA_TRANSFER_BYTES } from '../../data-transfer'
import { isRecord } from '../../input-guards'
import { realmForExplicitSite } from '../../realm-account'
import { redactSecretPatterns } from '../../redaction-patterns'
import type { ChatConversationSummary } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { UiDomainEnvironment } from './types'

export interface TransferText {
  title: string
  messages: { role: 'user' | 'assistant'; content: string }[]
}

const reasons = {
  invalid: '有一段对话的文字不完整或格式有误，请检查原文件。',
  unreadable: '未能完整读取本机对话，请稍后重试。',
  changed: '账号已切换，请重新选择要迁移的内容。',
  busy: '有对话正在更新，请等回答结束后重试。',
  many: '一次最多迁移 200 段对话，数量超出上限，本次未迁移。',
  large: '对话文字过长，无法完整迁移。',
}

export class TransferTextError extends Error {
  constructor(reason: keyof typeof reasons) {
    super(reasons[reason])
  }
}

type NativeChat = NonNullable<UiDomainEnvironment['nativeChat']>
type Message = TransferText['messages'][number]

// Match the native single-conversation export. Count hidden steps too so an
// invalid sequence of pages containing only steps cannot keep the reader busy.
const maximumMessages = 20_000
const maximumMessageBytes = 1024 * 1024
const maximumTitleLength = 256

function checkCount(count: number): void {
  if (count > MAX_CHAT_HISTORY_CONVERSATIONS) throw new TransferTextError('many')
}

// A transfer can come from a different machine. Looking only for the current
// home directory misses the other machine's paths, including escaped JSON.
// Only real roots count: "red/green/blue", "</p></div>" and "/v1/models" are
// the customer's own words, and a dropped word is never reported anywhere.
// A shared folder may be on a computer with a Chinese name, so its name is anything but the signs of a pattern in code.
const computerName = String.raw`[^\\/\s"'<>|+*?()[\]{}^，。；！？\x60]+`
const windowsRoots = String.raw`\bfile:[\\/]+|(?<![a-z0-9])[a-z]:[\\/]|(?<!\\)(?:\\\\(?=${computerName}\\(?!\\))|\\{4}(?=${computerName}\\\\))|(?:~|%userprofile%|\$home)[\\/]`
// JSON may write every slash as "\/". The address before "example.org\/home\/" stays an address.
const unixRoots = String.raw`(?<![\w./]|[\w./]\\)\\?\/(?:[Uu]sers|home|root|private|var|tmp|etc|usr|mnt|opt|srv|media|data|run|Volumes|Applications|Library)\\?\/(?=[^\s/])`
const pathEnds = String.raw`\\/:"'<>|，。；！？\x60`
// A folder name may hold a space ("/Users/first last/docs"), but not one right
// after a file extension: that is the sentence going on. So is Chinese text.
// Either one is still the name of a folder when a separator follows it, though.
// Hiding one word too many is better than showing half of a path.
const nameSpace = String.raw`[ ](?=[^${pathEnds}\s]{1,80}\\)|(?<!\.[a-z]\w{0,7})[ ](?:(?![ \p{Script=Han}])|(?=\p{Script=Han}(?:[^${pathEnds}\s]{0,80}[\\/]|[^${pathEnds}\r\n\t]{0,80}\\)))`
const pathRest = String.raw`(?:(?:[^${pathEnds}\s]|${nameSpace})*[\\/])*[^\s"'<>|，。；！？\x60)\]}]*`
const localPaths = [new RegExp(`(?:${windowsRoots})${pathRest}`, 'giu'), new RegExp(unixRoots + pathRest, 'gu')]

function cleanText(text: string): string {
  const visible = text
    .replace(/\b(?:blob:[^\s"'<>]+|data:[^\s,:]{0,256};base64,[a-z0-9+/=_-]+)/gi, '[附件未迁移]')
    .replace(/\bsk-[a-z0-9_-]{6,}(?:\.[a-z0-9_-]+)*/gi, '[已隐去]')
    // "sub-agents" and "sub-category" are ordinary words. A key is long and has digits.
    .replace(/\b(?:newa|sub)-(?=[a-z0-9_-]{0,64}\d)[a-z0-9_-]{16,}(?:\.[a-z0-9_-]+)*/gi, '[已隐去]')
  return localPaths.reduce((value, pattern) => value.replace(pattern, '[本机路径]'), redactSecretPatterns(visible))
}

function messageBody(item: Record<string, unknown>): string {
  const { content } = item
  if (content !== undefined && content !== null && typeof content !== 'string') throw new TransferTextError('invalid')
  if (typeof content === 'string') {
    if (Buffer.byteLength(content) > maximumMessageBytes) throw new TransferTextError('large')
    if (content.includes('\0')) throw new TransferTextError('invalid')
    if (content.trim()) return content
  }
  if ([item.files, item.images, item.assets, item.attachments].some(files => Array.isArray(files) && files.length && isRecord(files[0]))
    || (isRecord(item.video) && isRecord(item.video.clip))) return '（附件未迁移）'
  // 经典版生成失败、停止或尚未完成时，回复可以只有状态。不要把错误详情或思考内容当回复带走。
  // 旧版在 AI 思考时退出，存下的是 streaming。1.0 自己正在回答的那种，读到这里以前就拦下了。
  if (item.role === 'assistant' && ['error', 'canceled', 'pending', 'streaming'].includes(String(item.status))) {
    return '（没有可迁移的回复文字）'
  }
  throw new TransferTextError('invalid')
}

/** Rebuild every object. Never forward a draft, settings, file, activity or runtime field, even from our own archive. */
export function parseTransferText(value: unknown): TransferText {
  if (!isRecord(value) || value.hidden === true || !Array.isArray(value.messages) || !value.messages.length) throw new TransferTextError('invalid')
  const title: unknown = value.title ?? ''
  if (typeof title !== 'string' || title.includes('\0')) throw new TransferTextError('invalid')
  if (title.length > maximumTitleLength || value.messages.length > maximumMessages) throw new TransferTextError('large')
  const safeTitle = cleanText(title.trim()) || '未命名对话'
  if (safeTitle.length > maximumTitleLength) throw new TransferTextError('large')
  const messages: Message[] = []
  let bytes = Buffer.byteLength(safeTitle)
  for (const item of value.messages) {
    if (!isRecord(item) || item.hidden === true || item.activity || item.question
      || (item.role !== 'user' && item.role !== 'assistant')) throw new TransferTextError('invalid')
    const body = messageBody(item)
    const content = cleanText(body)
    const size = Buffer.byteLength(content)
    bytes += Math.max(size, Buffer.byteLength(body))
    if (size > maximumMessageBytes || bytes > MAX_CONVERSATION_TEXT_BYTES) throw new TransferTextError('large')
    messages.push({ role: item.role, content })
  }
  return { title: safeTitle, messages }
}

function checkOwner(item: ChatConversationSummary, lease: UiAccountLease): void {
  if (item.owner.siteId !== lease.siteId || item.owner.userId !== lease.userId
    || ('hidden' in item && item.hidden === true)) throw new TransferTextError('unreadable')
  if (item.activeTurnId || item.hasPendingRequest || item.runState === 'running' || item.runState === 'awaiting-answer'
    || item.runState === 'stopping') throw new TransferTextError('busy')
}

async function listNative(chat: NativeChat, lease: UiAccountLease, check: () => void): Promise<ChatConversationSummary[]> {
  const rows = new Map<string, ChatConversationSummary>()
  let cursor: string | undefined
  do {
    check()
    const result = await chat.listConversations({ cursor, limit: 100 })
    check()
    if (!result.ok) throw new TransferTextError('unreadable')
    const { items, nextCursor, hasMore } = result.data
    checkCount(rows.size + items.length)
    for (const item of items) {
      checkOwner(item, lease)
      if (!item.conversationId || rows.has(item.conversationId)) throw new TransferTextError('unreadable')
      rows.set(item.conversationId, item)
    }
    if (hasMore !== !!nextCursor || (hasMore && (!items.length || nextCursor === cursor))) throw new TransferTextError('unreadable')
    cursor = nextCursor ?? undefined
  } while (cursor)
  return [...rows.values()]
}

async function readNative(chat: NativeChat, lease: UiAccountLease, check: () => void, row: ChatConversationSummary): Promise<TransferText | null> {
  const pages: Message[][] = []
  const ids = new Set<string>()
  let beforeMessageId: string | undefined
  let bytes = 0
  do {
    check()
    const result = await chat.getConversation({ conversationId: row.conversationId, beforeMessageId, limit: 200 })
    check()
    if (!result.ok) throw new TransferTextError('unreadable')
    const detail = result.data
    checkOwner(detail, lease)
    if (detail.conversationId !== row.conversationId || detail.updatedAt !== row.updatedAt) throw new TransferTextError('unreadable')
    const page: Message[] = []
    if (ids.size + detail.messages.length > maximumMessages) throw new TransferTextError('large')
    for (const item of detail.messages) {
      if (!isRecord(item) || !item.messageId || ids.has(item.messageId) || item.historyMissing) throw new TransferTextError('unreadable')
      ids.add(item.messageId)
      if (item.status === 'streaming') throw new TransferTextError('busy')
      if (item.role === 'tool' || item.role === 'system' || item.role === 'reasoning' || item.activity || item.question || item.hidden === true) continue
      if (item.role !== 'assistant' && item.role !== 'user') throw new TransferTextError('invalid')
      // An empty assistant turn may record only that a tool finished or was stopped.
      if (item.role === 'assistant' && !item.content.trim() && !item.attachments?.length) continue
      const content = messageBody(item)
      bytes += Buffer.byteLength(content)
      if (bytes > MAX_CONVERSATION_TEXT_BYTES) throw new TransferTextError('large')
      page.push({ role: item.role, content })
    }
    pages.push(page)
    const pagination = detail.historyPagination
    beforeMessageId = pagination?.nextBeforeMessageId ?? undefined
    if (pagination && (pagination.hasEarlier !== !!beforeMessageId || (beforeMessageId && !detail.messages.length))) {
      throw new TransferTextError('unreadable')
    }
  } while (beforeMessageId)
  // The service returns the last page first, in chronological order within every page.
  const messages = pages.reverse().flat()
  return messages.length ? parseTransferText({ title: row.title, messages }) : null
}

function classicRecord(value: unknown, lease: UiAccountLease, scope: string): asserts value is Record<string, unknown> {
  const realm = lease.siteId === 'xm' ? 'xm-account' : 'api-account'
  if (!isRecord(value) || value.hidden === true || (value.owner !== undefined && value.owner !== scope)
    || (value.userId !== undefined && value.userId !== lease.userId && value.userId !== String(lease.userId))
    || (value.realmId !== undefined && value.realmId !== realm)
    || (value.siteId !== undefined && realmForExplicitSite(value.siteId) !== realm)) {
    throw new TransferTextError('unreadable')
  }
}

function checkClassicId(id: unknown, ids: Set<string>): void {
  if (typeof id !== 'string' || !id || id.length > 160 || ids.has(id)) throw new TransferTextError('unreadable')
  ids.add(id)
}

async function readClassic(
  environment: UiDomainEnvironment, lease: UiAccountLease, check: () => void, nativeCount: number, add: (text: TransferText) => void,
): Promise<void> {
  const history = environment.hostOptions.chatHistory
  if (!history) throw new TransferTextError('unreadable')
  const scope = (lease.siteId === 'xm' ? 'xm-account:' : 'api-account:') + lease.userId
  check()
  const snapshot = await history.read(scope)
  check()
  if (snapshot.index === null) return
  const index: unknown = JSON.parse(snapshot.index)
  classicRecord(index, lease, scope)
  if (index.version !== 3 || index.owner !== scope || !Array.isArray(index.conversations)) throw new TransferTextError('unreadable')
  checkCount(index.conversations.length + nativeCount)
  // A deleted chat can still have a file left over. The index, never the file list or the draft, defines membership.
  const files = new Map(snapshot.conversations.map(file => [file.key, file.content]))
  if (files.size !== snapshot.conversations.length) throw new TransferTextError('unreadable')
  const ids = new Set<string>()
  for (const row of index.conversations) {
    classicRecord(row, lease, scope)
    if (typeof row.key !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(row.key)) throw new TransferTextError('unreadable')
    checkClassicId(row.id, ids)
    const content = files.get(row.key)
    if (!content) throw new TransferTextError('unreadable')
    files.delete(row.key)
    const file: unknown = JSON.parse(content)
    classicRecord(file, lease, scope)
    const chat = file.conversation
    classicRecord(chat, lease, scope)
    if (file.version !== 3 || file.owner !== scope || chat.id !== row.id || !Array.isArray(chat.messages)) throw new TransferTextError('unreadable')
    if (chat.messages.length > maximumMessages) throw new TransferTextError('large')
    const messages = new Set<string>()
    for (const item of chat.messages) {
      classicRecord(item, lease, scope)
      checkClassicId(item.id, messages)
    }
    if (chat.messages.length) add(parseTransferText(chat))
  }
}

export async function collectTransferText(
  environment: UiDomainEnvironment, lease: UiAccountLease, assertCurrent: () => void,
): Promise<TransferText[]> {
  const output: TransferText[] = []
  let bytes = 0
  function add(text: TransferText): void {
    bytes += Buffer.byteLength(JSON.stringify(text))
    if (bytes > MAX_DATA_TRANSFER_BYTES) throw new TransferTextError('large')
    output.push(text)
  }
  function check(): void {
    try {
      assertCurrent()
    } catch (error) {
      // Only our caller's account guard owns this result code. Never forward a storage or tool error.
      if (error instanceof Error && 'code' in error && error.code === 'ACCOUNT_SWITCHED') throw error
      throw new TransferTextError('changed')
    }
  }
  try {
    check()
    if ((lease.siteId !== 'xm' && lease.siteId !== 'api') || !Number.isSafeInteger(lease.userId) || lease.userId < 1) {
      throw new TransferTextError('changed')
    }
    // Only the customer-facing service, never the parallel hidden chat store.
    const chat = environment.nativeChat
    if (!chat) throw new TransferTextError('unreadable')
    const rows = await listNative(chat, lease, check)
    for (const row of rows) {
      const text = await readNative(chat, lease, check, row)
      if (text) add(text)
    }
    await readClassic(environment, lease, check, rows.length, add)
    check()
    return output
  } catch (error) {
    check()
    if (error instanceof TransferTextError) throw error
    throw new TransferTextError('unreadable')
  }
}
