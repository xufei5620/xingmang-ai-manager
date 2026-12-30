import path from 'node:path'
import { isRecord } from './input-guards'
import { attachmentName } from './picked-file'
import { chatDropLimits, type ChatDroppedFile } from './ui-bridge/core/chat-contract'

// 拖进输入框的文件由界面读出内容交过来，主进程不接受界面报的路径。
// 名字只拿来显示和认后缀，是什么文件看内容。

const fields = ['name', 'sizeBytes', 'bytes']

/** 样子不对的回 null，由各处照自己的说法拒绝。 */
export function parseDroppedFiles(value: unknown): ChatDroppedFile[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > chatDropLimits.files) return null
  const files: ChatDroppedFile[] = []
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some((key) => !fields.includes(key))) return null
    const { name, sizeBytes, bytes } = item
    if (typeof name !== 'string' || !name || name.length > 1024 || !(bytes instanceof Uint8Array)) return null
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < bytes.byteLength || bytes.byteLength > chatDropLimits.fileBytes) return null
    files.push({ name, sizeBytes, bytes })
  }
  return files
}

export interface DroppedFile {
  readonly name: string
  /** 小写，带点。 */
  readonly extension: string
  readonly size: number
  readonly head: Buffer
  /** 太大、或者界面没读出来的是 null。 */
  readonly bytes: Buffer | null
}

export function describeDroppedFile({ name, sizeBytes, bytes }: ChatDroppedFile): DroppedFile {
  const content = Buffer.from(bytes)
  return {
    name: attachmentName(name),
    extension: path.extname(name).toLowerCase(),
    size: sizeBytes,
    head: content.subarray(0, chatDropLimits.headBytes),
    bytes: content.byteLength === sizeBytes ? content : null,
  }
}
