import path from 'node:path'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import { isMessageId } from './message-id'

const fileLabel = '消息已读记录'
const maximumBytes = 256 * 1024
const maximumIds = 600
const maximumFirstSeen = 200
const siteIdPattern = /^[a-z]{1,16}$/

export interface MessageOwner {
  readonly siteId: string
  readonly userId: number
}

export interface MessageRecord {
  readonly read: readonly string[]
  /** 来源说不出时间的，第一次看见它是什么时候。不在列表里了就去掉。 */
  readonly firstSeen: Readonly<Record<string, string>>
}

/** 只记编号和时间，不存标题和内容。每个站点的每个账号一份。 */
export interface MessageReadStore {
  /** 没有给空的；文件坏了抛错，原文件不动。 */
  read(owner: MessageOwner): Promise<MessageRecord>
  write(owner: MessageOwner, record: MessageRecord): Promise<void>
}

export function mergeReadIds(previous: readonly string[], added: readonly string[]): readonly string[] {
  return [...new Set([...previous, ...added])].slice(-maximumIds)
}

function parseFirstSeen(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid times')
  const entries = Object.entries(value)
  if (entries.length > maximumFirstSeen || !entries.every(([id, at]) => isMessageId(id) && typeof at === 'string' && !Number.isNaN(Date.parse(at)))) throw new Error('invalid times')
  return Object.fromEntries(entries)
}

function parseRecord(content: string): MessageRecord {
  try {
    const value: unknown = JSON.parse(content)
    if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 || !('read' in value)) throw new Error('invalid record')
    const { read } = value
    if (!Array.isArray(read) || read.length > maximumIds || !read.every(isMessageId)) throw new Error('invalid ids')
    // 早先的记录里没有这一项。
    return { read, firstSeen: 'firstSeen' in value ? parseFirstSeen(value.firstSeen) : {} }
  } catch {
    throw new Error(`${fileLabel}损坏或格式不兼容，原文件已保留`)
  }
}

export function createMessageReadStore(directory: string): MessageReadStore {
  function filePath({ siteId, userId }: MessageOwner): string {
    if (!siteIdPattern.test(siteId) || !Number.isSafeInteger(userId) || userId < 1) throw new Error('消息账号标识格式错误')
    return path.join(directory, `${siteId}-${userId}.json`)
  }
  return {
    async read(owner) {
      const content = await readSafeUtf8File(filePath(owner), fileLabel, maximumBytes)
      return content === null ? { read: [], firstSeen: {} } : parseRecord(content)
    },
    async write(owner, { read, firstSeen }) {
      const target = filePath(owner)
      ensureSafeDataDirectory(directory, fileLabel)
      await writeAtomicSafeUtf8File(target, `${JSON.stringify({ version: 1, read, firstSeen: Object.fromEntries(Object.entries(firstSeen).slice(-maximumFirstSeen)) })}\n`, fileLabel)
    },
  }
}
