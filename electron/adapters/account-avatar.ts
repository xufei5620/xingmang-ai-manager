import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, localPathPresentSync, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import { savedAccountId, savedAccountOrigin } from '../saved-accounts'
import type { UiAvatar, UiAvatarErrorCode, UiAvatarPresetId, UiLegacyAvatarEntry, UiLegacyAvatarImport } from '../ui-bridge/core/avatar-contract'

export interface AvatarOwner {
  readonly origin: string
  readonly userId: number
}

export interface AvatarStoreOptions {
  /** 每个账号一个文件，文件名是站点和账号的散列（savedAccountId）。 */
  readonly directory: string
  /** 认得的账号站；旧头像里别的站点一律不收。 */
  readonly allowedOrigins: ReadonlyArray<string>
  /** 把 PNG 解开再重新压一遍；解不开交 null。主进程里是 createAvatarRecompressor(nativeImage)。 */
  recompress(png: Buffer): Buffer | null
}

export interface AvatarStore {
  /** 读不出来抛 UNREADABLE，没设过是名字首字。 */
  read(savedAccountId: string): Promise<UiAvatar>
  write(owner: AvatarOwner, avatar: UiAvatar): Promise<UiAvatar>
  importLegacy(entries: ReadonlyArray<UiLegacyAvatarEntry>): Promise<UiLegacyAvatarImport>
}

interface NativeImageLike {
  createFromBuffer(buffer: Buffer): {
    isEmpty(): boolean
    getSize(): { width: number; height: number }
    toPNG(): Buffer
  }
}

export const avatarImageSize = 256
const fileLabel = '本机头像'
const unreadableMessage = '头像读取失败，可重新设置'
export const savedAccountIdPattern = /^[0-9a-f]{64}$/
const pngDataUrlPrefix = 'data:image/png;base64,'
const maximumDataUrlLength = 512 * 1024
const maximumFileBytes = maximumDataUrlLength + 256
const presetIds: Readonly<Record<UiAvatarPresetId, true>> = { owl: true, crane: true, pink: true, mail: true, news: true, tidy: true }
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])

export class AvatarError extends Error {
  constructor(readonly code: UiAvatarErrorCode, message: string) {
    super(message)
  }
}

function isPresetId(value: unknown): value is UiAvatarPresetId {
  return typeof value === 'string' && Object.hasOwn(presetIds, value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

/**
 * The declared size is read from the header before anything decodes the picture: a few kilobytes of
 * PNG can claim a canvas of several gigabytes, and nativeImage would allocate it.
 */
export function readAvatarPng(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== 'string' || dataUrl.length > maximumDataUrlLength || !dataUrl.startsWith(pngDataUrlPrefix)) return null
  const encoded = dataUrl.slice(pngDataUrlPrefix.length)
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) return null
  if (bytes.length < 33 || !bytes.subarray(0, pngHeader.length).equals(pngHeader)) return null
  return bytes.readUInt32BE(16) === avatarImageSize && bytes.readUInt32BE(20) === avatarImageSize ? bytes : null
}

export function createAvatarRecompressor(images: NativeImageLike): (png: Buffer) => Buffer | null {
  return (png) => {
    const image = images.createFromBuffer(png)
    if (image.isEmpty()) return null
    const { width, height } = image.getSize()
    return width === avatarImageSize && height === avatarImageSize ? image.toPNG() : null
  }
}

/** 界面交过来的和磁盘上读到的都过这一道，不认识的一律 null。 */
export function parseAvatar(value: unknown): UiAvatar | null {
  if (!isRecord(value)) return null
  if (value.kind === 'initial' && hasExactKeys(value, ['kind'])) return { kind: 'initial' }
  if (value.kind === 'preset' && hasExactKeys(value, ['kind', 'id']) && isPresetId(value.id)) return { kind: 'preset', id: value.id }
  if (value.kind === 'image' && hasExactKeys(value, ['kind', 'imageUrl']) && typeof value.imageUrl === 'string' && readAvatarPng(value.imageUrl)) {
    return { kind: 'image', imageUrl: value.imageUrl }
  }
  return null
}

/** 旧界面 `src/renderer-v2/local-avatar.ts` 存的那一条：键里是站点和账号，值里是 256 的 PNG。 */
export function parseLegacyAvatar(key: string, value: string, allowedOrigins: ReadonlyArray<string>): { owner: AvatarOwner; imageUrl: string } | null {
  const match = /^xingmang-v2-avatar:([^:]{1,256}):([1-9]\d{0,15})$/.exec(key)
  if (!match || value.length > maximumFileBytes) return null
  try {
    const origin = decodeURIComponent(match[1])
    const userId = Number(match[2])
    if (!allowedOrigins.includes(origin) || !Number.isSafeInteger(userId)) return null
    const saved: unknown = JSON.parse(value)
    if (!isRecord(saved) || saved.version !== 1 || typeof saved.dataUrl !== 'string' || !readAvatarPng(saved.dataUrl)) return null
    return { owner: { origin, userId }, imageUrl: saved.dataUrl }
  } catch {
    return null
  }
}

export function createAvatarStore(options: AvatarStoreOptions): AvatarStore {
  const allowedOrigins = options.allowedOrigins.map(savedAccountOrigin)
  let queue: Promise<unknown> = Promise.resolve()

  function fileFor(id: string): string {
    if (!savedAccountIdPattern.test(id)) throw new AvatarError('UNREADABLE', unreadableMessage)
    return path.join(options.directory, `${id}.json`)
  }

  function run<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation, operation)
    queue = next.catch(() => undefined)
    return next
  }

  async function read(id: string): Promise<UiAvatar> {
    let parsed: unknown
    try {
      const content = await readSafeUtf8File(fileFor(id), fileLabel, maximumFileBytes)
      if (content === null) return { kind: 'initial' }
      parsed = JSON.parse(content)
    } catch {
      throw new AvatarError('UNREADABLE', unreadableMessage)
    }
    const avatar = isRecord(parsed) && parsed.version === 1 ? parseAvatar(parsed.avatar) : null
    if (!avatar) throw new AvatarError('UNREADABLE', unreadableMessage)
    return avatar
  }

  async function save(id: string, avatar: UiAvatar): Promise<void> {
    try {
      ensureSafeDataDirectory(options.directory, fileLabel)
      await writeAtomicSafeUtf8File(fileFor(id), JSON.stringify({ version: 1, avatar }), fileLabel)
    } catch {
      throw new AvatarError('SAVE_FAILED', '头像保存失败，请重试')
    }
  }

  // The renderer already crops to the final size, but its bytes are never stored as they came: the
  // picture is decoded and encoded again here, which drops metadata and anything appended to the file.
  function rebuildImage(imageUrl: string): UiAvatar {
    const source = readAvatarPng(imageUrl)
    let rebuilt: Buffer | null = null
    try {
      rebuilt = source && options.recompress(source)
    } catch {
      rebuilt = null
    }
    const rebuiltUrl = rebuilt && `${pngDataUrlPrefix}${rebuilt.toString('base64')}`
    if (!rebuiltUrl || !readAvatarPng(rebuiltUrl)) throw new AvatarError('IMAGE_DAMAGED', '图片已损坏，请更换图片')
    return { kind: 'image', imageUrl: rebuiltUrl }
  }

  return {
    read: (id) => run(() => read(id)),
    write: (owner, avatar) => run(async () => {
      const next = avatar.kind === 'image' ? rebuildImage(avatar.imageUrl) : avatar
      await save(savedAccountId(owner.origin, owner.userId), next)
      return next
    }),
    importLegacy: (entries) => run(async () => {
      let imported = 0
      for (const entry of entries) {
        const legacy = parseLegacyAvatar(entry.name, entry.value, allowedOrigins)
        if (!legacy) continue
        const id = savedAccountId(legacy.owner.origin, legacy.owner.userId)
        // 在 1.0 里设过的（包括改回首字）不能被旧的盖回去，所以重复带多少次都一样。
        if (localPathPresentSync(fileFor(id))) continue
        let avatar: UiAvatar
        try {
          avatar = rebuildImage(legacy.imageUrl)
        } catch {
          continue
        }
        await save(id, avatar)
        imported += 1
      }
      return { imported, skipped: entries.length - imported }
    }),
  }
}
