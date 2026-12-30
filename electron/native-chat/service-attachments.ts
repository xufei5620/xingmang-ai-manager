import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { CHAT_ATTACHMENT_LIMITS, prepareChatImage, type ChatImageCodec } from '../ai-chat-attachments'
import { inspectAiImage } from '../ai-asset-store'
import { describeDroppedFile } from '../dropped-files'
import { attachmentName, describePickedPicture, describeRefusedFiles, namePicture, type RefusedFile } from '../picked-file'
import type {
  ChatAttachmentCompatibilityWarning, ChatAttachmentLimits, ChatDomainService, ChatDroppedFile, ChatMessageAttachmentInput, ChatModelOption,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { ResolvedNativeChatAttachment } from './attachments'
import { checkFields, failure, reject, sameOwner, ServiceFault, validId, type ChatScope } from './service-scope'

// The renderer only learns a number, a name and a size. Paths and contents
// come from the system dialog or the clipboard and stay in this process, except
// for files dropped on the page: those arrive as bytes, never as a path. They
// are held in memory: a draft that outlives the app has to be given its files again.

export interface NativeChatAttachmentHost {
  readonly codec: ChatImageCodec
  /** How large a file is and how it begins, however large it is. */
  inspectFile(filePath: string, headBytes: number): Promise<{ readonly size: number; readonly head: Buffer }>
  readLocalFile(filePath: string, maximumBytes: number): Promise<Buffer>
  /** Opens the system dialog. Absolute paths, or an empty list if the customer changed their mind. */
  pickFiles(kinds: ChatAttachmentLimits['allowedKinds']): Promise<readonly string[]>
  /** PNG bytes, or null when the clipboard holds no picture. */
  readClipboardImage(): Promise<Buffer | null>
  /** Files copied in a file manager, or an empty list. */
  readClipboardFiles(): Promise<readonly string[]>
}

const megabyte = 1024 * 1024
const maximumText = 256 * 1024
// The whole conversation travels with every request, pictures included, and
// the local gateway takes 32 MB (nativeChatRequestLimitBytes).
const limits: ChatAttachmentLimits = Object.freeze({
  maxCount: 5, maxSingleFileBytes: CHAT_ATTACHMENT_LIMITS.sourceBytes, maxTotalBytes: 6 * megabyte,
  allowedKinds: Object.freeze(['image', 'text'] as const),
})
const noLimits: ChatAttachmentLimits = Object.freeze({
  maxCount: 0, maxSingleFileBytes: 0, maxTotalBytes: 0, allowedKinds: Object.freeze([]),
})
const maximumHeld = 64 * megabyte

/** One file to add, wherever the customer took it from. */
interface Picked {
  readonly name: string
  /** Lower case, with its dot. */
  readonly extension: string
  inspect(): Promise<{ readonly size: number; readonly head: Buffer }>
  read(): Promise<Buffer>
}

interface Held {
  readonly lease: UiAccountLease
  readonly ref: ChatMessageAttachmentInput
  readonly content: ResolvedNativeChatAttachment
}

/** Older Windows programs save Chinese text as GB18030. Null for anything that is not text. */
export function decodeAttachmentText(bytes: Buffer): string | null {
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null
  for (const encoding of wide ? [wide] : ['utf-8', 'gb18030']) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
      return /[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text) ? null : text
    } catch { /* Not in this encoding. */ }
  }
  return null
}

const pictureExtensions = new Set(['.png', '.jpg', '.jpeg', '.jfif', '.webp', '.gif', '.bmp', '.heic', '.heif', '.avif', '.tif', '.tiff'])
/** Cameras name dozens of variants of this family at the beginning of the file, and new ones keep coming. */
const highEfficiencyExtensions = new Set(['.heic', '.heif', '.avif'])
const headBytes = 16

/**
 * What a file is, by how it begins: a picture that can be added, one of a kind
 * that cannot, or something else. Customers rename files, so the name does not
 * count, except for a variant of a known family that is not in the list.
 */
function inspectPictureHead(head: Buffer, extension: string): 'usable' | 'other-kind' | null {
  const text = head.toString('latin1')
  if (text.startsWith('\x89PNG\r\n\x1a\n') || text.startsWith('\xff\xd8\xff') || (text.startsWith('RIFF') && text.startsWith('WEBP', 8))) return 'usable'
  if (/^GIF8[79]a/.test(text) || text.startsWith('II*\0') || text.startsWith('MM\0*') || /^BM[^]{4}\0{4}/.test(text)
    || /^[^]{4}ftyp(?:hei[cxms]|hev[cxms]|mif1|msf1|avi[fs])/.test(text)) return 'other-kind'
  if (text.startsWith('ftyp', 4) && highEfficiencyExtensions.has(extension)) return 'other-kind'
  return null
}

/** Some phones put a short film or more data after the picture. Everything up to its own last mark is the picture. */
function withoutTrailer(bytes: Buffer): Buffer {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return bytes
  const end = bytes.lastIndexOf(Buffer.from([0xff, 0xd9]))
  return end < 0 ? bytes : bytes.subarray(0, end + 2)
}

function isImage(bytes: Buffer): boolean {
  try {
    inspectAiImage(bytes)
    return true
  } catch {
    return false
  }
}

function readImage(bytes: Buffer, codec: ChatImageCodec, name?: string): ResolvedNativeChatAttachment & { bytes: Buffer } {
  try {
    const prepared = prepareChatImage(bytes, codec)
    return { kind: 'image', mimeType: inspectAiImage(prepared).mimeType, bytes: prepared }
  } catch (error) {
    // These are written for the customer and name no path.
    const message = error instanceof Error ? error.message : undefined
    reject('ATTACHMENT_LIMIT_EXCEEDED', message && name ? namePicture(message, name) : message)
  }
}

export function createNativeChatAttachments(scope: ChatScope, host?: NativeChatAttachmentHost) {
  const held = new Map<string, Held>()

  function find(lease: UiAccountLease, id: string): Held | undefined {
    const item = held.get(id)
    return item && sameOwner(item.lease, lease) ? item : undefined
  }

  function parseIds(value: unknown): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > 32 || !value.every(validId) || new Set(value).size !== value.length) reject('INVALID_INPUT')
    return [...value]
  }

  function onDisk(filePath: string, { inspectFile, readLocalFile }: NativeChatAttachmentHost): Picked {
    return {
      name: attachmentName(filePath), extension: path.extname(filePath).toLowerCase(),
      inspect: () => inspectFile(filePath, headBytes),
      read: () => readLocalFile(filePath, limits.maxSingleFileBytes),
    }
  }

  function dropped(file: ChatDroppedFile): Picked {
    const { name, extension, size: fileSize, head, bytes } = describeDroppedFile(file)
    return {
      name, extension,
      inspect: async () => ({ size: fileSize, head }),
      read: async () => bytes ?? Promise.reject(new Error('not read by the page')),
    }
  }

  async function read({ name, extension, ...file }: Picked, codec: ChatImageCodec): Promise<ResolvedNativeChatAttachment> {
    const unreadable = (): never => reject('UNSUPPORTED', describePickedPicture('unreadable', name, limits.maxSingleFileBytes))
    const { size: fileSize, head } = await file.inspect().catch(unreadable)
    const claimsPicture = pictureExtensions.has(extension)
    if (fileSize === 0) reject('UNSUPPORTED', describePickedPicture('empty', name, limits.maxSingleFileBytes))
    const kind = inspectPictureHead(head, extension)
    if (claimsPicture && kind === 'other-kind') reject('UNSUPPORTED', `暂不支持“${name}”这种图片，请转换为 PNG 或 JPG 后添加。`)
    if (claimsPicture && !kind) reject('UNSUPPORTED', `“${name}”不是可用的图片，请更换文件。`)
    if (fileSize > limits.maxSingleFileBytes) {
      reject('ATTACHMENT_LIMIT_EXCEEDED', kind === 'usable'
        ? describePickedPicture('too-large', name, limits.maxSingleFileBytes)
        : `“${name}”超过 ${limits.maxSingleFileBytes / megabyte} MB。请将文件放入工作文件夹，再让 AI 读取。`)
    }
    const bytes = await file.read().catch(unreadable)
    const picture = withoutTrailer(bytes)
    if (isImage(picture)) return readImage(picture, codec, name)
    if (claimsPicture) reject('UNSUPPORTED', `“${name}”不完整或已损坏，请重新保存或更换图片。`)
    const text = decodeAttachmentText(bytes)
    if (text === null) reject('UNSUPPORTED', `暂不支持添加“${name}”。请将文件放入工作文件夹，再让 AI 读取。`)
    if (!text.trim()) reject('UNSUPPORTED', `“${name}”没有内容。`)
    if (bytes.byteLength > maximumText) {
      reject('ATTACHMENT_LIMIT_EXCEEDED', `“${name}”超过 ${maximumText / 1024} KB。请将文件放入工作文件夹，再让 AI 读取。`)
    }
    return { kind: 'text', text }
  }

  function hold(lease: UiAccountLease, name: string, content: ResolvedNativeChatAttachment): Held {
    const ref: ChatMessageAttachmentInput = content.kind === 'text'
      ? { attachmentId: randomUUID(), name, kind: 'text', mimeType: 'text/plain', sizeBytes: Buffer.byteLength(content.text) }
      : { attachmentId: randomUUID(), name, kind: 'image', mimeType: content.mimeType, sizeBytes: content.bytes?.byteLength ?? 0 }
    return { lease, ref, content }
  }

  function size(items: Iterable<Held>): number {
    return [...items].reduce((total, item) => total + item.ref.sizeBytes, 0)
  }

  const methods: Pick<ChatDomainService, 'selectAttachments' | 'removeAttachment'> = {
    selectAttachments(input = {}) {
      return scope.scoped(async lease => {
        checkFields(input, ['source', 'conversationId', 'providerId', 'modelId', 'existingAttachmentIds', 'allowedKinds', 'items', 'files'])
        const { source = 'dialog', allowedKinds = limits.allowedKinds } = input
        if (!Array.isArray(allowedKinds)) reject('INVALID_INPUT')
        const kinds = limits.allowedKinds.filter(kind => allowedKinds.includes(kind))
        // The renderer never names a file on this computer, so there is nothing to do for `items`.
        if (!host || !kinds.length || input.items?.length || (source === 'drop') !== (input.files !== undefined)) reject('UNSUPPORTED')
        const existing = parseIds(input.existingAttachmentIds).map(id => find(lease, id)).filter(item => item !== undefined)
        const remaining = limits.maxCount - existing.length
        const full = `每条消息最多添加 ${limits.maxCount} 个附件。`
        if (remaining < 1) reject('ATTACHMENT_LIMIT_EXCEEDED', full)
        const added: Held[] = []
        const refused: (RefusedFile & { readonly picture: boolean })[] = []
        const picture = source === 'paste' ? await host.readClipboardImage() : null
        scope.check(lease)
        if (picture?.length) {
          if (!kinds.includes('image')) reject('ATTACHMENT_IMAGES_UNSUPPORTED')
          added.push(hold(lease, '截图', readImage(picture, host.codec)))
        } else {
          const files = input.files?.map(dropped)
            ?? [...new Set(source === 'paste' ? await host.readClipboardFiles() : await host.pickFiles(kinds))].map(filePath => onDisk(filePath, host))
          scope.check(lease)
          if (files.length > remaining) reject('ATTACHMENT_LIMIT_EXCEEDED', full)
          // The good files are added and the bad ones named. Only when none is good does the whole thing fail.
          let firstFault: ServiceFault | null = null
          for (const file of files) {
            const { name } = file
            try {
              const content = await read(file, host.codec)
              if (!kinds.some(kind => kind === content.kind)) reject('UNSUPPORTED', `暂不支持添加“${name}”。`)
              added.push(hold(lease, name, content))
            } catch (error) {
              if (!(error instanceof ServiceFault)) throw error
              firstFault ??= error
              refused.push({ name, reason: error.detail.customerMessage, picture: pictureExtensions.has(file.extension) })
            }
            scope.check(lease)
          }
          if (firstFault && added.length === 0) throw firstFault
        }
        if (size([...existing, ...added]) > limits.maxTotalBytes) {
          reject('ATTACHMENT_LIMIT_EXCEEDED', `一条消息的附件合计不能超过 ${limits.maxTotalBytes / megabyte} MB。`)
        }
        for (const item of added) held.set(item.ref.attachmentId, item)
        // Forgotten drafts go first.
        for (const id of held.keys()) {
          if (size(held.values()) <= maximumHeld) break
          held.delete(id)
        }
        const skippedReason = describeRefusedFiles(refused, refused.every(file => file.picture) ? '张' : '个文件')
        return { canceled: added.length === 0, added: added.map(item => item.ref), limits, ...(skippedReason ? { skippedReason } : {}) }
      })
    },
    removeAttachment(input) {
      return scope.scoped(async lease => {
        checkFields(input, ['attachmentId', 'conversationId'])
        const { attachmentId } = input
        if (!validId(attachmentId) || !find(lease, attachmentId)) reject('ATTACHMENT_NOT_FOUND')
        held.delete(attachmentId)
        return { attachmentId, removed: true as const }
      })
    },
  }

  return {
    methods,
    hasPendingAttachments: () => held.size > 0,
    limits: () => host ? limits : noLimits,
    parseIds,
    /** What goes out with a message. The renderer's own idea of names and sizes is not used. */
    collect(lease: UiAccountLease, ids: readonly string[]): readonly Held[] {
      const items = ids.map(id => find(lease, id) ?? reject('ATTACHMENT_NOT_FOUND', '附件已失效，请重新添加。'))
      if (items.length > limits.maxCount || size(items) > limits.maxTotalBytes) {
        // Not ATTACHMENT_LIMIT_EXCEEDED: a refused message with that code offers a new conversation, which would not help.
        reject('INVALID_INPUT', `每条消息最多添加 ${limits.maxCount} 个附件，合计不能超过 ${limits.maxTotalBytes / megabyte} MB。`)
      }
      return items
    },
    sizeOf: (lease: UiAccountLease, ids: readonly string[]) => size(ids.map(id => find(lease, id)).filter(item => item !== undefined)),
    forget(ids: readonly string[]): void {
      for (const id of ids) held.delete(id)
    },
    clear: () => held.clear(),
    warnings(lease: UiAccountLease, model: ChatModelOption | undefined, ids: readonly string[]): ChatAttachmentCompatibilityWarning[] {
      if (!model || model.supportsImages) return []
      const images = ids.filter(id => find(lease, id)?.ref.kind === 'image')
      return images.length ? [{
        code: 'IMAGES_UNSUPPORTED_BY_MODEL', modelId: model.id, incompatibleAttachmentIds: images,
        customerMessage: failure('ATTACHMENT_IMAGES_UNSUPPORTED').customerMessage,
      }] : []
    },
  }
}

export type NativeChatAttachments = ReturnType<typeof createNativeChatAttachments>
