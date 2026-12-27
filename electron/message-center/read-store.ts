import path from 'node:path'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import { isMessageId } from './message-id'

const fileLabel = '消息已读记录'
const maximumBytes = 256 * 1024
const maximumIds = 600
const siteIdPattern = /^[a-z]{1,16}$/

export interface MessageOwner {
  readonly siteId: string
  readonly userId: number
}

/** 只记读过的编号，不存标题和内容。每个站点的每个账号一份。 */
export interface MessageReadStore {
  /** 没有给空的；文件坏了抛错，原文件不动。 */
  read(owner: MessageOwner): Promise<readonly string[]>
  write(owner: MessageOwner, ids: readonly string[]): Promise<void>
}

export function mergeReadIds(previous: readonly string[], added: readonly string[]): readonly string[] {
  return [...new Set([...previous, ...added])].slice(-maximumIds)
}

function parseIds(content: string): readonly string[] {
  try {
    const value: unknown = JSON.parse(content)
    if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 || !('read' in value)) throw new Error('invalid record')
    const { read } = value
    if (!Array.isArray(read) || read.length > maximumIds || !read.every(isMessageId)) throw new Error('invalid ids')
    return read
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
      return content === null ? [] : parseIds(content)
    },
    async write(owner, ids) {
      const target = filePath(owner)
      ensureSafeDataDirectory(directory, fileLabel)
      await writeAtomicSafeUtf8File(target, `${JSON.stringify({ version: 1, read: ids })}\n`, fileLabel)
    },
  }
}
