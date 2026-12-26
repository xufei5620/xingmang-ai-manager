import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, localPathPresentSync, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import { savedAccountId, savedAccountOrigin } from '../saved-accounts'

// 与 xingmang/core/avatar-contract.ts 同构，由 account-avatar.test.ts 做编译期对齐校验。
export type AvatarPresetId = 'owl' | 'crane' | 'pink' | 'mail' | 'news' | 'tidy'

export type AvatarView =
  | { readonly kind: 'initial' }
  | { readonly kind: 'preset'; readonly id: AvatarPresetId }
  | { readonly kind: 'image'; readonly imageUrl: string }

export type AvatarErrorCode = 'UNAUTHENTICATED' | 'INVALID_INPUT' | 'UNREADABLE' | 'SAVE_FAILED'

export type AvatarResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false
      readonly error: {
        readonly code: AvatarErrorCode
        readonly customerMessage: string
        readonly retryable: boolean
      }
    }

export interface SavedAccountAvatar {
  readonly savedAccountId: string
  readonly avatar: AvatarView
}

export interface LegacyAvatarImport {
  readonly imported: number
  readonly skipped: number
}

export interface AvatarAdapter {
  getAvatar(): Promise<AvatarResult<AvatarView>>
  setAvatar(input: AvatarView): Promise<AvatarResult<AvatarView>>
  listSavedAvatars(): Promise<AvatarResult<ReadonlyArray<SavedAccountAvatar>>>
  importLegacyAvatars(input: {
    readonly entries: ReadonlyArray<{ readonly key: string; readonly value: string }>
  }): Promise<AvatarResult<LegacyAvatarImport>>
}

export interface AvatarOwner {
  readonly origin: string
  readonly userId: number
}

export interface AvatarAdapterOptions {
  /** 每个账号一个文件，文件名是站点和账号的散列。 */
  readonly directory: string
  /** 这个安装包认的账号站；旧头像里别的站点一律不收。 */
  readonly allowedOrigins: ReadonlyArray<string>
  currentOwner(): AvatarOwner | null
  listSavedOwners(): Promise<ReadonlyArray<AvatarOwner>>
  /** 把 PNG 解开再重新压一遍；解不开交 null。主进程里是 createAvatarRecompressor(nativeImage)。 */
  recompress(png: Buffer): Buffer | null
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
const pngDataUrlPrefix = 'data:image/png;base64,'
const maximumDataUrlLength = 512 * 1024
const maximumFileBytes = maximumDataUrlLength + 256
const maximumLegacyEntries = 64
const presetIds: Readonly<Record<AvatarPresetId, true>> = { owl: true, crane: true, pink: true, mail: true, news: true, tidy: true }
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])

class AvatarError extends Error {
  constructor(readonly code: AvatarErrorCode, message: string, readonly retryable = false) {
    super(message)
  }
}

function isPresetId(value: unknown): value is AvatarPresetId {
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

function parseView(value: unknown): AvatarView | null {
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

export function createAvatarAdapter(options: AvatarAdapterOptions): AvatarAdapter {
  const allowedOrigins = options.allowedOrigins.map(savedAccountOrigin)
  let queue: Promise<unknown> = Promise.resolve()

  function fileFor(owner: AvatarOwner): string {
    return path.join(options.directory, `${savedAccountId(owner.origin, owner.userId)}.json`)
  }

  async function read(owner: AvatarOwner): Promise<AvatarView> {
    let parsed: unknown
    try {
      const content = await readSafeUtf8File(fileFor(owner), fileLabel, maximumFileBytes)
      if (content === null) return { kind: 'initial' }
      parsed = JSON.parse(content)
    } catch {
      throw new AvatarError('UNREADABLE', '头像读取失败，可重新设置')
    }
    const view = isRecord(parsed) && parsed.version === 1 ? parseView(parsed.avatar) : null
    if (!view) throw new AvatarError('UNREADABLE', '头像读取失败，可重新设置')
    return view
  }

  async function write(owner: AvatarOwner, view: AvatarView): Promise<void> {
    try {
      ensureSafeDataDirectory(options.directory, fileLabel)
      await writeAtomicSafeUtf8File(fileFor(owner), JSON.stringify({ version: 1, avatar: view }), fileLabel)
    } catch {
      throw new AvatarError('SAVE_FAILED', '头像保存失败，请重试', true)
    }
  }

  // The renderer already crops to the final size, but its bytes are never stored as they came: the
  // picture is decoded and encoded again here, which drops metadata and anything appended to the file.
  function rebuildImage(imageUrl: string): AvatarView {
    const source = readAvatarPng(imageUrl)
    let rebuilt: Buffer | null = null
    try {
      rebuilt = source && options.recompress(source)
    } catch {
      rebuilt = null
    }
    const rebuiltUrl = rebuilt && `${pngDataUrlPrefix}${rebuilt.toString('base64')}`
    if (!rebuiltUrl || !readAvatarPng(rebuiltUrl)) throw new AvatarError('INVALID_INPUT', '图片已损坏，请更换图片')
    return { kind: 'image', imageUrl: rebuiltUrl }
  }

  function run<T>(operation: () => Promise<T>): Promise<AvatarResult<T>> {
    const next = queue.then(async (): Promise<AvatarResult<T>> => {
      try {
        return { ok: true, data: await operation() }
      } catch (error) {
        const known = error instanceof AvatarError ? error : new AvatarError('SAVE_FAILED', '头像保存失败，请重试', true)
        return { ok: false, error: { code: known.code, customerMessage: known.message, retryable: known.retryable } }
      }
    })
    queue = next
    return next
  }

  /** 在排队之前就认定是谁的，排队时换了账号也不会存到后来那个人名下。 */
  function runForOwner<T>(operation: (owner: AvatarOwner) => Promise<T>): Promise<AvatarResult<T>> {
    const owner = options.currentOwner()
    return run(async () => {
      if (!owner) throw new AvatarError('UNAUTHENTICATED', '请先登录')
      return operation(owner)
    })
  }

  return {
    getAvatar() {
      return runForOwner(read)
    },
    setAvatar(input) {
      return runForOwner(async (owner) => {
        const view = parseView(input)
        if (!view) throw new AvatarError('INVALID_INPUT', '头像无效，请重新选择')
        const next = view.kind === 'image' ? rebuildImage(view.imageUrl) : view
        await write(owner, next)
        return next
      })
    },
    listSavedAvatars() {
      return run(async () => {
        const avatars: SavedAccountAvatar[] = []
        for (const owner of await options.listSavedOwners()) {
          // 一张读不出来就画首字，不耽误账号列表。
          const avatar = await read(owner).catch((): AvatarView => ({ kind: 'initial' }))
          avatars.push({ savedAccountId: savedAccountId(owner.origin, owner.userId), avatar })
        }
        return avatars
      })
    },
    importLegacyAvatars(input) {
      return run(async () => {
        if (!isRecord(input) || !hasExactKeys(input, ['entries']) || !Array.isArray(input.entries) || input.entries.length > maximumLegacyEntries) {
          throw new AvatarError('INVALID_INPUT', '旧头像数据无效')
        }
        let imported = 0
        for (const entry of input.entries as unknown[]) {
          if (!isRecord(entry) || typeof entry.key !== 'string' || typeof entry.value !== 'string') continue
          const legacy = parseLegacyAvatar(entry.key, entry.value, allowedOrigins)
          // 在 1.0 里设过的（包括改回首字）不能被旧的盖回去，所以重复带多少次都一样。
          if (!legacy || localPathPresentSync(fileFor(legacy.owner))) continue
          let view: AvatarView
          try {
            view = rebuildImage(legacy.imageUrl)
          } catch {
            continue
          }
          await write(legacy.owner, view)
          imported += 1
        }
        return { imported, skipped: input.entries.length - imported }
      })
    },
  }
}
