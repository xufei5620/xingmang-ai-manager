import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AiVideoAssetStore,
  MAXIMUM_VIDEO_STREAM_CHUNK_BYTES,
  inspectMp4Video,
  inspectMp4VideoMetadata,
  inspectMp4VideoMetadataFromHandle,
} from './ai-video-asset-store'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { classifyStorageFailure } from './startup-failure'
import { recoveryDeliveryId, recoveryVideoId } from './recovery-video-id'
import { createAiAssetProtocolHandler } from './ai-asset-protocol'

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

/** Lets the atomic writer's temporary file take a few bytes, then fails the way a full disk does. */
function failTemporaryFileWrites(): void {
  const open = fs.promises.open
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.tmp')) {
      handle.writeFile = async () => {
        await handle.write(Buffer.from('half'))
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
      }
    }
    return handle
  })
}

/** The customer sees one plain sentence; the check that refused the file stays on `cause` for the logs. */
async function expectReadFailed(read: Promise<unknown>, reason: string): Promise<void> {
  const error = await read.then(() => null, (failure: unknown) => failure)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe('视频文件读取失败，请重试')
  expect(String(((error as Error).cause as Error | undefined)?.message)).toContain(reason)
}

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(header.length + payload.length, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function mp4(): Buffer {
  const movieHeader = Buffer.alloc(20)
  movieHeader.writeUInt32BE(1_000, 12)
  movieHeader.writeUInt32BE(5_250, 16)
  const trackHeader = Buffer.alloc(84)
  trackHeader.writeUInt32BE(1_920 * 65_536, 76)
  trackHeader.writeUInt32BE(1_080 * 65_536, 80)
  const handler = Buffer.alloc(12)
  handler.write('vide', 8, 4, 'ascii')
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'binary')),
    box('moov', Buffer.concat([
      box('mvhd', movieHeader),
      box('trak', Buffer.concat([box('tkhd', trackHeader), box('mdia', box('hdlr', handler))])),
    ])),
    box('mdat', Buffer.from('video')),
  ])
}

describe('AiVideoAssetStore', () => {
  it('validates MP4 signatures instead of trusting Content-Type', () => {
    expect(inspectMp4Video(mp4(), 'video/mp4')).toEqual({ mimeType: 'video/mp4', extension: 'mp4' })
    expect(inspectMp4VideoMetadata(mp4())).toEqual({ width: 1920, height: 1080, durationSeconds: 5.25 })
    expect(inspectMp4VideoMetadata(Buffer.concat([
      Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(4),
    ]))).toEqual({})
    expect(() => inspectMp4Video(Buffer.from('<html>bad</html>'), 'video/mp4')).toThrow('MP4')
    expect(() => inspectMp4Video(mp4(), 'text/html')).toThrow('MIME')
  })

  it('writes videos to the owned output tree and restores them after restart', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-assets-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })
    const asset = await store.storeMp4(7, mp4(), { taskId: 'video_123' })
    expect(asset).toMatchObject({
      mimeType: 'video/mp4', taskId: 'video_123', width: 1920, height: 1080, durationSeconds: 5.25,
    })
    expect(asset.localUrl).toBe(`xingmang-asset://video/${asset.assetId}`)
    await expect(new AiVideoAssetStore({ outputRoot }).readOwned(7, asset.assetId)).resolves.toMatchObject({
      asset: expect.objectContaining({ mimeType: 'video/mp4', width: 1920, height: 1080, durationSeconds: 5.25 }),
      bytes: mp4(),
    })
    await expect(store.readOwned(8, asset.assetId)).rejects.toThrow('该视频已不在本机')
    await expect(store.listOwned(7)).resolves.toEqual([
      expect.objectContaining({
        assetId: asset.assetId, mediaType: 'video', mimeType: 'video/mp4',
        width: 1920, height: 1080, durationSeconds: 5.25,
      }),
    ])
  })

  it('reads metadata from a trailing moov without loading the video and checks ownership', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-metadata-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot })
    const asset = await store.storeMp4(7, mp4TailMoov(2 * 1024 * 1024), { taskId: 'video_metadata' })
    const expected = (await store.readOwned(7, asset.assetId)).asset
    const originalOpen = fs.promises.open
    const wholeRead = vi.fn()
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args)
      vi.spyOn(handle, 'readFile').mockImplementation(wholeRead)
      return handle
    })
    await expect(store.readOwnedMetadata(7, asset.assetId)).resolves.toEqual(expected)
    expect(wholeRead).not.toHaveBeenCalled()
    await expect(store.readOwnedMetadata(8, asset.assetId)).rejects.toThrow('该视频已不在本机')
  })

  it('reads only the asked-for range of an owned video, under the same checks as a whole read', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-range-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })
    const asset = await store.storeMp4(7, mp4(), { taskId: 'video_range' })
    const whole = mp4()
    const sizes: number[] = []
    await expect(store.readOwnedRange(7, asset.assetId, (total) => { sizes.push(total); return { start: 4, end: 11 } })).resolves.toEqual({
      asset: { mimeType: 'video/mp4' }, totalBytes: whole.length, bytes: whole.subarray(4, 12),
    })
    expect(sizes).toEqual([whole.length])
    // Selecting nothing (HEAD, an unsatisfiable range) reads nothing past the signature.
    await expect(store.readOwnedRange(7, asset.assetId, () => null)).resolves.toEqual({ asset: { mimeType: 'video/mp4' }, totalBytes: whole.length, bytes: Buffer.alloc(0) })
    await expect(store.readOwnedRange(8, asset.assetId, () => null)).rejects.toThrow('该视频已不在本机')
    await expect(store.readOwnedRange(7, asset.assetId, (total) => ({ start: 0, end: total }))).rejects.toThrow('读取范围无效')

    // A second hard link, or bytes that are not an MP4 any more, are refused exactly like a whole read.
    const filePath = await store.resolveOwnedFilePath(7, asset.assetId)
    fs.linkSync(filePath, `${filePath}.link`)
    await expectReadFailed(store.readOwnedRange(7, asset.assetId, () => null), '无效或超过安全上限')
    fs.rmSync(`${filePath}.link`)
    fs.writeFileSync(filePath, Buffer.from('<html>not a video</html>'))
    await expect(store.readOwnedRange(7, asset.assetId, () => ({ start: 0, end: 3 }))).rejects.toThrow('MP4')
  })

  it('stores a film composed on this computer like a generated clip, without a task id', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-composed-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot })
    const first = await store.storeComposed(7, mp4())
    const second = await store.storeComposed(7, mp4())
    expect(first).toMatchObject({ mimeType: 'video/mp4', width: 1920, height: 1080, durationSeconds: 5.25 })
    expect(first).not.toHaveProperty('taskId')
    // Each export is its own work, even when two exports happen to be identical.
    expect(second.assetId).not.toBe(first.assetId)
    await expect(store.readOwned(7, first.assetId)).resolves.toMatchObject({ bytes: mp4() })
    await expect(store.resolveOwnedFilePath(7, first.assetId)).resolves.toMatch(new RegExp(`xingmang-${first.assetId}\\.mp4$`))
    await expect(store.storeComposed(7, Buffer.from('<html>not a film</html>'))).rejects.toThrow('仅支持 MP4')
    await expect(store.storeComposed(0, mp4())).rejects.toThrow('AI 视频账号标识格式错误')
    const small = new AiVideoAssetStore({ outputRoot, maximumVideoBytes: 16 })
    await expect(small.storeComposed(7, mp4())).rejects.toThrow('视频超过 512 MB 安全上限')
  })

  it('keeps the full-disk reason on a failed save so a paid clip can say it is charged (D38)', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-full-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })

    failTemporaryFileWrites()
    const error = await store.storeMp4(7, mp4(), { taskId: 'video_full' }).then(() => null, (reason: unknown) => reason)

    expect((error as Error).message).toBe('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服')
    expect(classifyStorageFailure(error)).toBe('disk-full')
    vi.restoreAllMocks()
    // Nothing half-written is left in the dated folder, and the clip lists as not stored.
    const accountRoot = path.join(outputRoot, 'user-7')
    for (const day of fs.readdirSync(accountRoot)) expect(fs.readdirSync(path.join(accountRoot, day))).toEqual([])
    await expect(store.listOwned(7)).resolves.toEqual([])
  })

  it('imports an MP4 file idempotently without changing the source', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-import-'))
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-source-'))
    roots.push(outputRoot, sourceRoot)
    const sourcePath = path.join(sourceRoot, 'reference.mp4')
    fs.writeFileSync(sourcePath, mp4())
    const store = new AiVideoAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })

    const first = await store.storeLocalFile(7, sourcePath)
    const second = await store.storeLocalFile(7, sourcePath)
    const assetDirectory = path.join(outputRoot, 'user-7', '2026-08-14')
    fs.copyFileSync(
      path.join(assetDirectory, first.fileName),
      path.join(assetDirectory, `xingmang-${'L'.repeat(43)}.mp4`),
    )

    expect(second.assetId).toBe(first.assetId)
    expect(fs.readFileSync(sourcePath)).toEqual(mp4())
    await expect(store.listOwned(7)).resolves.toEqual([expect.objectContaining({ assetId: first.assetId, mediaType: 'video' })])
  })

  it('offers save and reveal commands without an invalid copy-video action', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-actions-'))
    roots.push(outputRoot)
    const target = path.join(outputRoot, 'saved.mp4')
    let menuItems: ReadonlyArray<{ id: string; label: string; run(): Promise<void> }> = []
    const revealInFolder = vi.fn()
    const store = new AiVideoAssetStore({
      outputRoot,
      nativeOperations: {
        selectSavePath: async () => target,
        revealInFolder,
        showContextMenu: (items) => { menuItems = items },
      },
    })
    const asset = await store.storeMp4(7, mp4(), { taskId: 'video_123' })
    await store.contextMenu(7, asset.assetId)
    expect(menuItems.map(({ id }) => id)).toEqual(['save-as', 'reveal-in-folder'])
    await menuItems[0].run()
    await menuItems[1].run()
    expect(fs.readFileSync(target)).toEqual(mp4())
    expect(revealInFolder).toHaveBeenCalledOnce()
  })

  it('leaves no half-written film behind when a save fails part-way', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-save-'))
    const saveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-save-target-'))
    roots.push(outputRoot, saveRoot)
    const target = path.join(saveRoot, 'saved.mp4')
    let currentUserId = 7
    const store = new AiVideoAssetStore({
      outputRoot,
      nativeOperations: { selectSavePath: async () => target, revealInFolder: vi.fn(), showContextMenu: vi.fn() },
    })
    const asset = await store.storeComposed(7, mp4())
    const authorize = () => { if (currentUserId !== 7) throw new Error('账号已切换，请重新另存') }

    failTemporaryFileWrites()
    const error = await store.saveAs(7, asset.assetId, authorize).then(() => null, (reason: unknown) => reason)
    expect((error as Error).message).toBe('视频另存失败，请检查目标目录写入权限')
    expect(classifyStorageFailure(error)).toBe('disk-full')
    expect(fs.readdirSync(saveRoot)).toEqual([])

    vi.restoreAllMocks()
    currentUserId = 8
    await expect(store.saveAs(7, asset.assetId, authorize)).rejects.toThrow('账号已切换，请重新另存')
    expect(fs.readdirSync(saveRoot)).toEqual([])

    currentUserId = 7
    await expect(store.saveAs(7, asset.assetId, authorize)).resolves.toBe(true)
    expect(fs.readFileSync(target)).toEqual(mp4())
    expect(fs.readdirSync(saveRoot)).toEqual(['saved.mp4'])
  })

  it('offers the suggested file name in the save dialog, and the stored name without one', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-save-'))
    roots.push(outputRoot)
    const selectSavePath = vi.fn(async () => null)
    const store = new AiVideoAssetStore({ outputRoot, nativeOperations: { selectSavePath, revealInFolder: vi.fn(), showContextMenu: vi.fn() } })
    const asset = await store.storeComposed(7, mp4())
    await expect(store.saveAs(7, asset.assetId, undefined, '回家的猫.mp4')).resolves.toBe(false)
    expect(selectSavePath).toHaveBeenLastCalledWith('回家的猫.mp4')
    await expect(store.saveAs(7, asset.assetId)).resolves.toBe(false)
    expect(selectSavePath).toHaveBeenLastCalledWith(asset.fileName)
  })
})

describe('read-only recovered videos', () => {
  const deliveryId = '12345678-9abc-4def-ab12-000000000000'
  const assetId = 'eG06cmVjb3ZlcmVkOnYxOhI0VniavE3vqxIAAAAAAAA'

  function fixture() {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-recovered-video-')))
    roots.push(root)
    const outputRoot = path.join(root, 'classic')
    const folder = path.join(root, 'media', 'xm-account', 'user-7', 'recovered', 'v1', deliveryId)
    fs.mkdirSync(folder, { recursive: true })
    const source = path.join(folder, 'asset.mp4')
    fs.writeFileSync(source, mp4())
    const resolveRecoveryVideo = vi.fn(async (userId: number, id: string) => {
      if (userId !== 7 || id !== deliveryId) throw new Error('找回的视频不可用')
      return source
    })
    let revision = 1
    const captureRecoveryAuthorization = vi.fn(() => {
      const captured = revision
      return () => { if (captured !== revision) throw new Error('账号已切换') }
    })
    const target = path.join(root, 'export.mp4')
    const nativeOperations = {
      selectSavePath: vi.fn(async (): Promise<string | null> => target),
      revealInFolder: vi.fn(),
      showContextMenu: vi.fn(),
    }
    const options = { outputRoot, resolveRecoveryVideo, captureRecoveryAuthorization, nativeOperations }
    return { outputRoot, source, target, options, store: new AiVideoAssetStore(options), switchSession: () => { revision += 1 } }
  }

  it('encodes only canonical v4 delivery ids and rejects base64 aliases and ordinary ids', () => {
    expect(recoveryVideoId(deliveryId)).toBe(assetId)
    expect(recoveryDeliveryId(assetId)).toBe(deliveryId)
    expect(recoveryDeliveryId(assetId.slice(0, -1) + 'B')).toBeNull()
    expect(recoveryDeliveryId(assetId + '=')).toBeNull()
    expect(recoveryDeliveryId('x'.repeat(43))).toBeNull()
    for (const invalid of [deliveryId.toUpperCase(), deliveryId.slice(1), deliveryId.replace('4def', '1def'), deliveryId.replace('ab12', 'fb12')]) {
      expect(() => recoveryVideoId(invalid)).toThrow()
    }
    const badVersion = Buffer.from(assetId, 'base64url')
    badVersion[22] = 0x10
    expect(recoveryDeliveryId(badVersion.toString('base64url'))).toBeNull()
    fc.assert(fc.property(fc.uuid({ version: 4 }), (id) => {
      const encoded = recoveryVideoId(id)
      expect(encoded).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(Buffer.from(encoded, 'base64url').subarray(0, 16).toString()).toBe('xm:recovered:v1:')
      expect(recoveryDeliveryId(encoded)).toBe(id)
    }))
  })

  it('resolves each whole, metadata, range and shell read for this owner without importing or caching it', async () => {
    const { store, source, target, outputRoot, options } = fixture()
    const localUrl = `xingmang-asset://video/${assetId}`
    await expect(store.readOwned(7, assetId)).resolves.toMatchObject({ bytes: mp4(), asset: { assetId, localUrl, width: 1920 } })
    await expect(store.readOwnedMetadata(7, assetId)).resolves.toMatchObject({ assetId, localUrl, durationSeconds: 5.25 })
    await expect(store.readOwnedRange(7, assetId, () => ({ start: 4, end: 11 }))).resolves.toMatchObject({
      bytes: mp4().subarray(4, 12), totalBytes: mp4().length,
    })
    await expect(store.resolveOwnedFilePath(7, assetId)).resolves.toBe(source)
    expect(options.resolveRecoveryVideo).toHaveBeenCalledTimes(4)
    expect(options.resolveRecoveryVideo).toHaveBeenCalledWith(7, deliveryId)
    await expect(store.readOwned(8, assetId)).rejects.toThrow()
    await expect(store.saveAs(7, assetId)).resolves.toBe(true)
    expect(fs.readFileSync(target)).toEqual(mp4())
    await store.revealInFolder(7, assetId)
    expect(options.nativeOperations.revealInFolder).toHaveBeenCalledWith(source)
    expect(fs.existsSync(outputRoot)).toBe(false)
    expect(fs.readdirSync(path.dirname(source))).toEqual(['asset.mp4'])
  })

  it('serves the original video protocol including seeks and denies access after revocation', async () => {
    const { store, options } = fixture()
    const handler = createAiAssetProtocolHandler({
      identities: {
        read: () => ({ siteId: 'solov', realmId: 'xm-account', userId: '7', sessionRevision: 1, accountOrigin: 'https://example.invalid' }),
        assertCurrent: vi.fn(),
      },
      assets: { readOwned: vi.fn(), readOwnedVideoRange: store.readOwnedRange.bind(store) },
      canvasVideos: { readOwnedRange: vi.fn() },
      thumbnails: { resolve: vi.fn() },
    })
    const url = `xingmang-asset://video/${assetId}`
    const response = await handler(new Request(url, { headers: { range: 'bytes=4-7' } }))
    expect(response.status).toBe(206)
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(response.headers.get('content-range')).toBe(`bytes 4-7/${mp4().length}`)
    expect(await response.text()).toBe('ftyp')
    options.resolveRecoveryVideo.mockRejectedValueOnce(new Error('待核对'))
    const gone = await handler(new Request(url))
    expect(gone.status).toBe(404)
    expect(await gone.text()).toBe('')
  })

  it('never falls through to a similarly named legacy file and never accepts the reserved id for a write or delete', async () => {
    const { store, options, source, outputRoot } = fixture()
    const day = path.join(outputRoot, 'user-7', '2026-12-19')
    fs.mkdirSync(day, { recursive: true })
    const decoy = path.join(day, `xingmang-${assetId}.mp4`)
    fs.writeFileSync(decoy, mp4())
    await expect(store.removeOwned(7, assetId)).rejects.toThrow('只读')
    expect(options.resolveRecoveryVideo).not.toHaveBeenCalled()
    await expect(new AiVideoAssetStore({ outputRoot }).readOwned(7, assetId)).rejects.toThrow()
    options.resolveRecoveryVideo.mockRejectedValueOnce(new Error('待核对'))
    await expect(store.readOwnedRange(7, assetId, () => null)).rejects.toThrow()
    const colliding = new AiVideoAssetStore({ ...options, randomBytes: () => Buffer.from(assetId, 'base64url') })
    await expect(colliding.storeComposed(7, mp4())).rejects.toThrow()
    await expect(colliding.beginComposedWrite(7)).rejects.toThrow()
    expect(fs.readFileSync(source)).toEqual(mp4())
    expect(fs.readFileSync(decoy)).toEqual(mp4())
    await expect(store.listOwnedIndex(7)).resolves.toEqual([])
    await expect(store.listOwned(7)).resolves.toEqual([])
  })

  it('refuses saving back to a recovered original and never replaces its file', async () => {
    const { store, source, options } = fixture()
    const before = fs.statSync(source, { bigint: true })
    options.nativeOperations.selectSavePath.mockResolvedValue(source)
    await expect(store.saveAs(7, assetId)).rejects.toThrow()
    const ordinary = await store.storeComposed(7, mp4TailMoov(512))
    await expect(store.saveAs(7, ordinary.assetId)).rejects.toThrow()
    expect(fs.statSync(source, { bigint: true }).ino).toBe(before.ino)
    expect(fs.readFileSync(source)).toEqual(mp4())
    expect(fs.readdirSync(path.dirname(source))).toEqual(['asset.mp4'])
  })

  it('applies normal bounds, file identity, signature and path checks to recovered files, even for previews', async () => {
    const { store, source, options } = fixture()
    options.resolveRecoveryVideo.mockResolvedValueOnce('relative.mp4')
    await expect(store.readOwned(7, assetId)).rejects.toThrow()
    const small = new AiVideoAssetStore({ ...options, maximumVideoBytes: 16 })
    await expect(small.resolveOwnedFilePath(7, assetId)).rejects.toThrow()
    fs.linkSync(source, source + '.link')
    await expect(store.readOwnedRange(7, assetId, () => null)).rejects.toThrow()
    await expect(store.resolveOwnedFilePath(7, assetId)).rejects.toThrow()
    fs.rmSync(source + '.link')
    fs.writeFileSync(source, Buffer.alloc(mp4().length))
    await expect(store.resolveOwnedFilePath(7, assetId)).rejects.toThrow()
    await expect(store.readOwnedMetadata(7, assetId)).rejects.toThrow()
  })

  it('refuses a same-size MP4 swapped after the receipt check but before open', async () => {
    const { store, source } = fixture()
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      fs.renameSync(source, source + '.old')
      const replacement = mp4()
      replacement[replacement.length - 1] ^= 1
      fs.writeFileSync(source, replacement)
      return open(...args)
    })
    await expect(store.readOwned(7, assetId)).rejects.toThrow('视频文件读取失败')
    expect(fs.existsSync(source + '.old')).toBe(true)
  })

  it('rechecks the delivery after a save dialog and aborts a stale export before atomic publication', async () => {
    const { options, target, store, switchSession } = fixture()
    options.nativeOperations.selectSavePath.mockImplementationOnce(async () => {
      options.resolveRecoveryVideo.mockRejectedValueOnce(new Error('待核对'))
      return target
    })
    await expect(store.saveAs(7, assetId)).rejects.toThrow()
    expect(fs.existsSync(target)).toBe(false)

    const open = fs.promises.open
    let started = false
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const file = await open(...args)
      if (String(args[0]).endsWith('.tmp')) {
        started = true
        switchSession()
      }
      return file
    })
    await expect(store.saveAs(7, assetId)).rejects.toThrow()
    expect(started).toBe(true)
    expect(fs.readdirSync(path.dirname(target))).toEqual(['media'])
  })

  it('invalidates reads, pending saves and open menu actions even on a same-account re-login', async () => {
    const { store, target, options, switchSession } = fixture()
    await expect(store.readOwnedRange(7, assetId, () => { switchSession(); return null })).rejects.toThrow('账号已切换')
    options.nativeOperations.selectSavePath.mockImplementationOnce(async () => { switchSession(); return target })
    await expect(store.saveAs(7, assetId)).rejects.toThrow('账号已切换')
    expect(fs.existsSync(target)).toBe(false)
    await store.contextMenu(7, assetId)
    const menu = options.nativeOperations.showContextMenu.mock.calls[0][0]
    switchSession()
    await expect(menu[0].run()).rejects.toThrow('账号已切换')
    await expect(menu[1].run()).rejects.toThrow('账号已切换')
    expect(options.nativeOperations.selectSavePath).toHaveBeenCalledTimes(1)
    expect(options.nativeOperations.revealInFolder).not.toHaveBeenCalled()
  })
})

function mp4TailMoov(mdatPayloadBytes: number, durationMs = 5_250): Buffer {
  const movieHeader = Buffer.alloc(20)
  movieHeader.writeUInt32BE(1_000, 12)
  movieHeader.writeUInt32BE(durationMs, 16)
  const trackHeader = Buffer.alloc(84)
  trackHeader.writeUInt32BE(1_920 * 65_536, 76)
  trackHeader.writeUInt32BE(1_080 * 65_536, 80)
  const handler = Buffer.alloc(12)
  handler.write('vide', 8, 4, 'ascii')
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'binary')),
    box('mdat', Buffer.alloc(mdatPayloadBytes)),
    box('moov', Buffer.concat([
      box('mvhd', movieHeader),
      box('trak', Buffer.concat([box('tkhd', trackHeader), box('mdia', box('hdlr', handler))])),
    ])),
  ])
}

function fragmentedMp4(options: { mehdMs?: number; sidxSegmentsMs?: number[] }): Buffer {
  const movieHeader = Buffer.alloc(20)
  movieHeader.writeUInt32BE(1_000, 12)
  movieHeader.writeUInt32BE(0, 16)
  const trackHeader = Buffer.alloc(84)
  trackHeader.writeUInt32BE(1_280 * 65_536, 76)
  trackHeader.writeUInt32BE(720 * 65_536, 80)
  const handler = Buffer.alloc(12)
  handler.write('vide', 8, 4, 'ascii')

  const moovChildren: Buffer[] = [
    box('mvhd', movieHeader),
    box('trak', Buffer.concat([box('tkhd', trackHeader), box('mdia', box('hdlr', handler))])),
  ]
  if (options.mehdMs !== undefined) {
    const mehd = Buffer.alloc(8)
    mehd.writeUInt32BE(options.mehdMs, 4)
    moovChildren.push(box('mvex', box('mehd', mehd)))
  }

  const topLevel: Buffer[] = [
    box('ftyp', Buffer.from('iso5\0\0\0\0iso5', 'binary')),
    box('moov', Buffer.concat(moovChildren)),
  ]
  for (const ms of options.sidxSegmentsMs ?? []) {
    const payload = Buffer.alloc(24 + 12)
    payload.writeUInt32BE(1_000, 8) // timescale = 1000
    payload.writeUInt16BE(1, 22) // reference_count = 1
    payload.writeUInt32BE(ms, 28) // subsegment_duration
    topLevel.push(box('sidx', payload))
    topLevel.push(box('mdat', Buffer.from('frag')))
  }
  return Buffer.concat(topLevel)
}

function listAllFilesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...listAllFilesUnder(full))
    else files.push(full)
  }
  return files
}

describe('AiVideoAssetStore streaming composed export', () => {
  it('writes chunks sequentially and out-of-order (header patch), streams metadata and persists atomically', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-stream-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })
    const film = mp4TailMoov(1024, 6_500)
    const session = await store.beginComposedWrite(7)
    expect(session.maximumChunkBytes).toBe(MAXIMUM_VIDEO_STREAM_CHUNK_BYTES)

    // Simulate fastStart: false: write ftyp, write mdat placeholder with zeroed size, write moov at tail,
    // then seek back to patch the mdat header size before finish().
    const ftypEnd = 20
    const mdatStart = ftypEnd
    const placeholder = Buffer.from(film.subarray(mdatStart, mdatStart + 64))
    placeholder.writeUInt32BE(0, 0)

    await expect(session.writeChunk(0, film.subarray(0, ftypEnd))).resolves.toEqual({ writtenBytes: ftypEnd, totalBytes: ftypEnd })
    await expect(session.writeChunk(mdatStart, placeholder)).resolves.toEqual({ writtenBytes: 64, totalBytes: mdatStart + 64 })
    await expect(session.writeChunk(mdatStart + 64, film.subarray(mdatStart + 64))).resolves.toEqual({
      writtenBytes: film.length - (mdatStart + 64),
      totalBytes: film.length,
    })
    // Seek back to patch mdat header (position < totalBytes keeps totalBytes as film.length).
    await expect(session.writeChunk(mdatStart, film.subarray(mdatStart, mdatStart + 8))).resolves.toEqual({
      writtenBytes: 8,
      totalBytes: film.length,
    })

    const stored = await session.finish()
    expect(stored).toMatchObject({
      assetId: session.assetId,
      mimeType: 'video/mp4',
      width: 1920,
      height: 1080,
      durationSeconds: 6.5,
      localUrl: `xingmang-asset://video/${session.assetId}`,
    })
    // No temporary files remain after commit.
    const accountFiles = listAllFilesUnder(path.join(outputRoot, 'user-7'))
    expect(accountFiles.map((file) => path.basename(file))).toEqual([stored.fileName])

    const restarted = new AiVideoAssetStore({ outputRoot })
    await expect(restarted.readOwned(7, stored.assetId)).resolves.toMatchObject({ bytes: film })
    await expect(restarted.readOwnedRange(7, stored.assetId, () => ({ start: 0, end: 15 }))).resolves.toMatchObject({
      totalBytes: film.length,
      bytes: film.subarray(0, 16),
    })
  })

  it('skips large mdat payloads when extracting metadata from a file handle', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-stream-skip-'))
    roots.push(outputRoot)
    const largeMdatBytes = 4 * 1024 * 1024 // 4 MB mdat
    const film = mp4TailMoov(largeMdatBytes, 8_750)
    const filePath = path.join(outputRoot, 'large.mp4')
    fs.writeFileSync(filePath, film)

    const handle = await fs.promises.open(filePath, 'r')
    let totalBytesRead = 0
    const originalRead = handle.read.bind(handle)
    handle.read = (async (...args: Parameters<typeof handle.read>) => {
      const result = await originalRead(...args)
      totalBytesRead += result.bytesRead
      return result
    }) as typeof handle.read
    try {
      const metadata = await inspectMp4VideoMetadataFromHandle(handle, film.length)
      expect(metadata).toEqual({ width: 1920, height: 1080, durationSeconds: 8.75 })
      // Only reads opening header + top-level box headers + ftyp + moov — never the 4 MB mdat.
      expect(totalBytesRead).toBeLessThan(8 * 1024)
    } finally {
      await handle.close()
    }
  })

  it('reads fragmented MP4 duration from moov/mvex/mehd and sidx boxes', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-fmp4-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot })

    const withMehd = fragmentedMp4({ mehdMs: 12_340 })
    const s1 = await store.beginComposedWrite(7)
    await s1.writeChunk(0, withMehd)
    await expect(s1.finish()).resolves.toMatchObject({ width: 1280, height: 720, durationSeconds: 12.34 })

    const withSidx = fragmentedMp4({ sidxSegmentsMs: [3_000, 4_500] })
    const s2 = await store.beginComposedWrite(7)
    await s2.writeChunk(0, withSidx)
    await expect(s2.finish()).resolves.toMatchObject({ width: 1280, height: 720, durationSeconds: 7.5 })
  })

  it('enforces chunk/total bounds, rejects invalid MP4 and leaves zero temp files on error or abort', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-stream-bounds-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot, maximumVideoBytes: 128 })

    await expect(store.beginComposedWrite(0)).rejects.toThrow('AI 视频账号标识格式错误')

    // Invalid offsets / empty / oversize chunk (> 4 MB) are refused without corrupting session.
    const s1 = await store.beginComposedWrite(7)
    await expect(s1.writeChunk(-1, Buffer.from('a'))).rejects.toThrow('偏移无效')
    await expect(s1.writeChunk(1.5, Buffer.from('a'))).rejects.toThrow('偏移无效')
    await expect(s1.writeChunk(0, Buffer.alloc(0))).rejects.toThrow('分片为空')
    const oversizeChunk = { byteLength: MAXIMUM_VIDEO_STREAM_CHUNK_BYTES + 1 }
    Object.setPrototypeOf(oversizeChunk, Uint8Array.prototype)
    await expect(s1.writeChunk(0, oversizeChunk as Uint8Array)).rejects.toThrow('超过 4 MB 上限')

    // Exceeding maximumVideoBytes aborts and cleans up temp file immediately.
    await expect(s1.writeChunk(120, Buffer.alloc(16))).rejects.toThrow('视频超过 512 MB 安全上限')
    await expect(s1.finish()).rejects.toThrow('视频导出会话已结束')
    expect(listAllFilesUnder(path.join(outputRoot, 'user-7'))).toEqual([])

    // Invalid (non-MP4) payload fails at finish() and removes temp file.
    const s2 = await store.beginComposedWrite(7)
    await s2.writeChunk(0, Buffer.from('<html>not a film</html>'))
    await expect(s2.finish()).rejects.toThrow('仅支持 MP4')
    expect(listAllFilesUnder(path.join(outputRoot, 'user-7'))).toEqual([])

    // Idempotent abort() leaves zero temp files and locks further writes.
    const s3 = await store.beginComposedWrite(7)
    await s3.writeChunk(0, Buffer.from('0123456789abcdef'))
    await s3.abort()
    await s3.abort()
    await expect(s3.writeChunk(0, Buffer.from('a'))).rejects.toThrow('视频导出会话已结束')
    await expect(s3.finish()).rejects.toThrow('视频导出会话已结束')
    expect(listAllFilesUnder(path.join(outputRoot, 'user-7'))).toEqual([])
  })

  it('preserves disk-full OS cause and removes temp files when a streaming chunk write fails', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-stream-enospc-'))
    roots.push(outputRoot)
    const store = new AiVideoAssetStore({ outputRoot })
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      if (String(args[0]).endsWith('.tmp')) {
        handle.write = (async () => {
          throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
        }) as typeof handle.write
      }
      return handle
    })

    const session = await store.beginComposedWrite(7)
    const error = await session.writeChunk(0, mp4()).then(() => null, (reason: unknown) => reason)
    expect((error as Error).message).toBe('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服')
    expect(classifyStorageFailure(error)).toBe('disk-full')
    expect(listAllFilesUnder(path.join(outputRoot, 'user-7'))).toEqual([])
  })
})

describe('AiVideoAssetStore lookup by identifier', () => {
  function dayName(index: number): string {
    return new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10)
  }

  function accountWithDays(days: number): string {
    const outputRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-lookup-')))
    roots.push(outputRoot)
    for (let day = 0; day < days; day += 1) {
      const directory = path.join(outputRoot, 'user-7', dayName(day))
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, `xingmang-${String(day).padStart(2, '0').padEnd(43, 'x')}.mp4`), mp4())
    }
    return outputRoot
  }

  async function syncLstatsToMiss(outputRoot: string): Promise<number> {
    const lstatSync = vi.spyOn(fs, 'lstatSync')
    try {
      const store = new AiVideoAssetStore({ outputRoot })
      await expect(store.readOwned(7, 'M'.repeat(43))).rejects.toThrow(/^该视频已不在本机，可能已被移动或删除。$/)
      await expect(store.resolveOwnedFilePath(7, 'M'.repeat(43))).rejects.toThrow(/^该视频已不在本机，可能已被移动或删除。$/)
      return lstatSync.mock.calls.length
    } finally {
      lstatSync.mockRestore()
    }
  }

  it('misses at the same synchronous cost however many days the account has', async () => {
    expect(await syncLstatsToMiss(accountWithDays(40))).toBe(await syncLstatsToMiss(accountWithDays(1)))
  })

  it('reads a video removed outside the app as missing and reveals the located file', async () => {
    const outputRoot = accountWithDays(3)
    const revealInFolder = vi.fn()
    const store = new AiVideoAssetStore({
      outputRoot,
      now: () => new Date('2026-08-14T12:00:00.000Z'),
      nativeOperations: { selectSavePath: async () => null, revealInFolder, showContextMenu: vi.fn() },
    })
    const kept = await store.storeComposed(7, mp4())
    const gone = await store.storeComposed(7, mp4())
    await store.revealInFolder(7, kept.assetId)
    expect(revealInFolder).toHaveBeenCalledWith(await store.resolveOwnedFilePath(7, kept.assetId))
    fs.rmSync(await store.resolveOwnedFilePath(7, gone.assetId))

    // Not a raw ENOENT carrying the file's path.
    await expect(store.readOwned(7, gone.assetId)).rejects.toThrow(/^该视频已不在本机，可能已被移动或删除。$/)
    await expect(store.resolveOwnedFilePath(7, gone.assetId)).rejects.toThrow(/^该视频已不在本机，可能已被移动或删除。$/)
  })

  it.runIf(process.platform !== 'win32')('still runs the full file checks on a remembered location', async () => {
    const outputRoot = accountWithDays(1)
    const store = new AiVideoAssetStore({ outputRoot })
    const asset = await store.storeComposed(7, mp4())
    const filePath = await store.resolveOwnedFilePath(7, asset.assetId)
    const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-outside-')), 'outside.mp4')
    roots.push(path.dirname(outside))
    fs.writeFileSync(outside, mp4())
    fs.rmSync(filePath)
    fs.symlinkSync(outside, filePath)

    await expectReadFailed(store.readOwned(7, asset.assetId), '不能经过符号链接或目录联接')
    await expectReadFailed(store.resolveOwnedFilePath(7, asset.assetId), '单链接普通文件')
  })

  it.runIf(process.platform !== 'win32')('tells the customer only that the video could not be read when its folder became a link', async () => {
    const outputRoot = accountWithDays(1)
    const store = new AiVideoAssetStore({ outputRoot })
    const asset = await store.storeComposed(7, mp4())
    const filePath = await store.resolveOwnedFilePath(7, asset.assetId)
    const directory = path.dirname(filePath)
    const moved = `${directory}-moved`
    fs.renameSync(directory, moved)
    fs.symlinkSync(moved, directory)

    await expectReadFailed(store.readOwned(7, asset.assetId), '不能经过符号链接或目录联接')
    await expectReadFailed(store.readOwnedRange(7, asset.assetId, () => null), '不能经过符号链接或目录联接')
    await expectReadFailed(store.resolveOwnedFilePath(7, asset.assetId), '不能经过符号链接或目录联接')
  })
})

/** A profile whose 文档 was moved to "another disk" and left a junction behind (「C 盘搬家」). */
function relocatedDocuments(root: string): { home: string; documents: string } {
  const home = path.join(root, 'Users', 'alice')
  const moved = path.join(root, 'D', 'Documents')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(moved, { recursive: true })
  const documents = path.join(home, 'Documents')
  // Junctions need no privilege on Windows; POSIX ignores the type argument.
  fs.symlinkSync(moved, documents, 'junction')
  return { home, documents }
}

describe('AiVideoAssetStore on a relocated documents folder', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  it('stores, reads back and removes videos after 文档 was moved to another disk', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-relocated-')))
    roots.push(root)
    const { home, documents } = relocatedDocuments(root)
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    const outputRoot = path.join(documents, 'XingmangAI')
    const asset = await new AiVideoAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })
      .storeMp4(7, mp4(), { taskId: 'video_123' })
    const restarted = new AiVideoAssetStore({ outputRoot })

    await expect(restarted.readOwned(7, asset.assetId)).resolves.toMatchObject({ bytes: mp4() })
    await expect(restarted.resolveOwnedFilePath(7, asset.assetId)).resolves.toContain(`xingmang-${asset.assetId}.mp4`)
    await restarted.removeOwned(7, asset.assetId)
    await expect(restarted.readOwned(7, asset.assetId)).rejects.toThrow('该视频已不在本机')
  })

  it('keeps refusing the relocated folder while no policy accepts it', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-video-relocated-')))
    roots.push(root)
    const { documents } = relocatedDocuments(root)

    await expect(new AiVideoAssetStore({ outputRoot: path.join(documents, 'XingmangAI') }).storeMp4(7, mp4(), { taskId: 'video_123' }))
      .rejects.toThrow()
  })
})
