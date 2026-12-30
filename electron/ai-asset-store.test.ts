import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AI_OUTPUT_UNWRITABLE_ERROR_CODE,
  AiAssetStore,
  describeAiAssetDownloadFailure,
  inspectAiImage,
  isPublicAiAssetAddress,
  validateAiAssetRemoteUrl,
  type AiAssetContextMenuItem,
  type AiAssetNativeOperations,
} from './ai-asset-store'
import { encodePng } from './image-upscale'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { classifyStorageFailure } from './startup-failure'

const temporaryDirectories: string[] = []
// Local metadata tests use only a header. A successful download needs the entire stream.
const downloadPng = encodePng({ width: 20, height: 30, channels: 3, pixels: new Uint8Array(20 * 30 * 3) })

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ai-assets-'))
  temporaryDirectories.push(directory)
  return directory
}

function png(width = 2, height = 3): Buffer {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function jpeg(width = 4, height = 5): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ])
}

function webp(width = 6, height = 7): Buffer {
  const bytes = Buffer.alloc(30)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(22, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8X', 12, 'ascii')
  bytes.writeUInt32LE(10, 16)
  bytes.writeUIntLE(width - 1, 24, 3)
  bytes.writeUIntLE(height - 1, 27, 3)
  return bytes
}

function webpChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.write(type)
  header.writeUInt32LE(data.length, 4)
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)])
}

function webpWithMetadata(type: string, data: Buffer): Buffer {
  const file = Buffer.concat([
    Buffer.from('RIFF    WEBP'), webpChunk('EXIF', Buffer.from('abc')), webpChunk('ICCP', Buffer.alloc(2)),
    webpChunk(type, data),
  ])
  file.writeUInt32LE(file.length - 8, 4)
  return file
}

function fixedRandomBytes(): Buffer {
  return Buffer.alloc(32, 0x5a)
}

function storeOptions(outputRoot = path.join(temporaryDirectory(), 'output')) {
  return {
    outputRoot,
    now: () => new Date(2026, 7, 12, 12, 0, 0),
    randomBytes: fixedRandomBytes,
    dnsLookup: vi.fn(async () => ['93.184.216.34']),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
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

describe('image inspection', () => {
  it('recognizes PNG, JPEG, and WebP dimensions by magic bytes', () => {
    expect(inspectAiImage(png())).toMatchObject({ mimeType: 'image/png', width: 2, height: 3 })
    expect(inspectAiImage(jpeg())).toMatchObject({ mimeType: 'image/jpeg', width: 4, height: 5 })
    expect(inspectAiImage(webp())).toMatchObject({ mimeType: 'image/webp', width: 6, height: 7 })
  })

  it.each([1, 2, 5])('skips %i JPEG fill bytes without consuming the frame marker', (count) => {
    const image = jpeg(410, 305)
    const padded = Buffer.concat([image.subarray(0, 2), Buffer.alloc(count, 0xff), image.subarray(2)])
    expect(inspectAiImage(padded)).toMatchObject({ mimeType: 'image/jpeg', width: 410, height: 305 })
  })

  it.each([
    ['VP8X', webp().subarray(20)],
    ['VP8 ', Buffer.from([0, 0, 0, 0x9d, 1, 0x2a, 6, 0, 7, 0])],
    ['VP8L', Buffer.from([0x2f, 5, 0x80, 1, 0])],
  ] as const)('reads %s dimensions after even and odd WebP metadata chunks', (type, data) => {
    expect(inspectAiImage(webpWithMetadata(type, data))).toMatchObject({ mimeType: 'image/webp', width: 6, height: 7 })
  })

  it('never reads WebP dimensions outside the declared chunk', () => {
    const image = webp()
    image.writeUInt32LE(4, 16)
    expect(inspectAiImage(image).width).toBeUndefined()
    image.writeUInt32LE(0xffffffff, 16)
    expect(inspectAiImage(image).width).toBeUndefined()
  })

  it('rejects SVG/HTML and MIME spoofing', () => {
    expect(() => inspectAiImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'))
      .toThrow('仅支持 PNG、JPEG 或 WebP')
    expect(() => inspectAiImage(Buffer.from('<html>not an image</html>'), 'text/html'))
      .toThrow('仅支持 PNG、JPEG 或 WebP')
    expect(() => inspectAiImage(png(), 'image/jpeg')).toThrow('MIME 与实际内容不一致')
  })
})

describe('video image inputs', () => {
  it('returns an owned bounded image data URI without exposing a local path', async () => {
    const store = new AiAssetStore(storeOptions())
    const asset = await store.storeBase64(42, png().toString('base64'))
    await expect(store.readImageDataUri(42, asset.assetId)).resolves.toBe(
      `data:image/png;base64,${png().toString('base64')}`,
    )
    await expect(store.readImageDataUri(99, asset.assetId)).rejects.toThrow('无权访问')
  })
})

describe('AiAssetStore base64 and ownership', () => {
  it('imports a local image after validating bytes and account ownership', async () => {
    const sourceRoot = temporaryDirectory()
    const sourcePath = path.join(sourceRoot, 'reference.png')
    fs.writeFileSync(sourcePath, png(640, 480))
    const store = new AiAssetStore(storeOptions())

    const asset = await store.storeLocalFile(42, sourcePath)

    expect(asset).toMatchObject({ mimeType: 'image/png', width: 640, height: 480 })
    await expect(store.readOwned(99, asset.assetId)).rejects.toThrow('无权访问')
  })

  it('reuses a content-addressed asset for repeated local imports', async () => {
    const sourceRoot = temporaryDirectory()
    const sourcePath = path.join(sourceRoot, 'reference.png')
    fs.writeFileSync(sourcePath, png(640, 480))
    const options = storeOptions()
    const store = new AiAssetStore(options)

    const first = await store.storeLocalFile(42, sourcePath)
    const second = await store.storeLocalFile(42, sourcePath)
    const assetDirectory = path.join(options.outputRoot, 'user-42', '2026-08-12')
    fs.copyFileSync(
      path.join(assetDirectory, first.fileName),
      path.join(assetDirectory, `xingmang-${'L'.repeat(43)}.png`),
    )

    expect(second.assetId).toBe(first.assetId)
    await expect(store.listOwned(42)).resolves.toEqual([expect.objectContaining({ assetId: first.assetId })])
  })

  it('imports project bytes as a fresh validated asset so rollback cannot remove an earlier local image', async () => {
    const store = new AiAssetStore(storeOptions())
    const bytes = png()
    const existing = await store.storeLocalBytes(42, bytes)
    const imported = await store.storeProjectImage(42, bytes, 'image/png')
    expect(imported.assetId).not.toBe(existing.assetId)
    expect(imported).toMatchObject({ width: 2, height: 3, mimeType: 'image/png' })
    await store.removeOwned(42, imported.assetId)
    await expect(store.readOwned(42, existing.assetId)).resolves.toMatchObject({ bytes })
    await expect(store.storeProjectImage(42, bytes, 'image/jpeg')).rejects.toThrow('图片响应 MIME 与实际内容不一致')
    await expect(store.storeProjectImage(42, Buffer.alloc(0), 'image/png')).rejects.toThrow('图片内容无效')
  })

  it('reads a picked file within a caller limit and stores prepared bytes content-addressed', async () => {
    const sourceRoot = temporaryDirectory()
    const sourcePath = path.join(sourceRoot, 'screenshot.png')
    fs.writeFileSync(sourcePath, png(1280, 720))
    const store = new AiAssetStore(storeOptions())

    const bytes = await store.readLocalFile(sourcePath, 1024)
    await expect(store.readLocalFile(sourcePath, 10)).rejects.toThrow()
    await expect(store.readLocalFile('relative.png', 1024)).rejects.toThrow('路径无效')
    await expect(store.readLocalFile(sourcePath, 0)).rejects.toThrow('上限无效')
    const first = await store.storeLocalBytes(42, bytes)
    const second = await store.storeLocalBytes(42, bytes)

    expect(first).toMatchObject({ mimeType: 'image/png', width: 1280, height: 720 })
    expect(second.assetId).toBe(first.assetId)
    await expect(store.storeLocalBytes(42, Buffer.from('not an image'))).rejects.toThrow('图片内容无效')
  })

  it('rejects relative paths and files that are not valid images', async () => {
    const sourceRoot = temporaryDirectory()
    const invalidPath = path.join(sourceRoot, 'invalid.png')
    fs.writeFileSync(invalidPath, 'not an image')
    const store = new AiAssetStore(storeOptions())

    await expect(store.storeLocalFile(42, 'relative.png')).rejects.toThrow('路径无效')
    await expect(store.storeLocalFile(42, invalidPath)).rejects.toThrow('图片内容无效')
  })
  it('creates the output directory when the asset store initializes', () => {
    const options = storeOptions()
    expect(fs.existsSync(options.outputRoot)).toBe(false)

    const store = new AiAssetStore(options)
    store.ensureOutputDirectory()

    expect(fs.statSync(options.outputRoot).isDirectory()).toBe(true)
  })

  it('proves the account directory accepts a file before a paid request and leaves nothing behind', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)

    await store.assertWritable(42)

    expect(fs.readdirSync(path.join(options.outputRoot, 'user-42'))).toEqual([])
  })

  it('probes the output root itself when no account is given', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)

    await store.assertWritable()

    expect(fs.readdirSync(options.outputRoot)).toEqual([])
  })

  it('says in plain words that nothing was charged and what to do next when the location cannot be written', async () => {
    const blocker = path.join(temporaryDirectory(), 'not-a-directory')
    fs.writeFileSync(blocker, 'file')
    const store = new AiAssetStore({
      ...storeOptions(path.join(blocker, 'output')),
      unwritableGuidance: '请新建一个项目、换个文件夹再试。',
    })

    const error = await store.assertWritable(42).then(() => null, (reason: unknown) => reason)

    expect(error).toMatchObject({ code: AI_OUTPUT_UNWRITABLE_ERROR_CODE })
    expect((error as Error).message).toBe('保存位置无法写入，本次未扣费。请新建一个项目、换个文件夹再试。')
    // The OS reason stays on the cause for the log; the sentence on screen
    // carries no path, errno or permission jargon.
    expect((error as Error).cause).toBeInstanceOf(Error)
    expect((error as Error).message).not.toMatch(/权限|output|ENOTDIR|EEXIST/)
    await expect(new AiAssetStore(storeOptions(path.join(blocker, 'output'))).assertWritable(42))
      .rejects.toThrow('保存位置无法写入，本次未扣费。请联系客服协助处理。')
  })

  it('stops a paid request on a nearly full disk with the install check wording, before writing anything (D38)', async () => {
    const options = storeOptions()
    const measured: string[] = []
    const store = new AiAssetStore({
      ...options,
      readDiskSpace: async (target) => {
        measured.push(target)
        return { availableBytes: 120 * 1024 ** 2, totalBytes: 256 * 1024 ** 3, measuredPath: 'C:\\Users\\someone\\Documents', deviceId: 1 }
      },
    })

    await expect(store.assertWritable(42)).rejects.toThrow(/^C 盘空间不足，只剩 120 MB，至少需要 200 MB，请先清理 C 盘再试$/)
    expect(measured).toEqual([path.join(path.resolve(options.outputRoot), 'user-42')])
    // Measured before the probe: nothing was created, not even the account folder.
    expect(fs.existsSync(options.outputRoot)).toBe(false)
  })

  it('lets a paid request through when the disk has room or the free space cannot be read', async () => {
    const options = storeOptions()
    const roomy = new AiAssetStore({
      ...options,
      readDiskSpace: async () => ({ availableBytes: 200 * 1024 ** 2, totalBytes: 256 * 1024 ** 3, measuredPath: '/Users/someone', deviceId: 1 }),
    })
    const unreadable = new AiAssetStore({ ...options, readDiskSpace: async () => null })

    await expect(roomy.assertWritable(42)).resolves.toBeUndefined()
    await expect(unreadable.assertWritable(42)).resolves.toBeUndefined()
  })

  it('does not measure free space for the startup and diagnostics probe without an account', async () => {
    const readDiskSpace = vi.fn(async () => ({ availableBytes: 0, totalBytes: 1, measuredPath: '/', deviceId: 1 }))
    const store = new AiAssetStore({ ...storeOptions(), readDiskSpace })

    await expect(store.assertWritable()).resolves.toBeUndefined()
    expect(readDiskSpace).not.toHaveBeenCalled()
  })

  it('treats a pre-planted file at the probe name as unwritable instead of overwriting or deleting it', async () => {
    const options = storeOptions()
    const accountRoot = path.join(options.outputRoot, 'user-42')
    fs.mkdirSync(accountRoot, { recursive: true })
    const planted = path.join(accountRoot, `.write-check-${fixedRandomBytes().toString('hex')}.tmp`)
    fs.writeFileSync(planted, 'planted')
    const store = new AiAssetStore(options)

    await expect(store.assertWritable(42)).rejects.toThrow('保存位置无法写入')
    expect(fs.readFileSync(planted, 'utf8')).toBe('planted')
  })

  it.runIf(process.platform !== 'win32')('never writes through a symlink planted at the probe name', async () => {
    const options = storeOptions()
    const accountRoot = path.join(options.outputRoot, 'user-42')
    fs.mkdirSync(accountRoot, { recursive: true })
    const outside = path.join(temporaryDirectory(), 'outside.txt')
    fs.symlinkSync(outside, path.join(accountRoot, `.write-check-${fixedRandomBytes().toString('hex')}.tmp`))
    const store = new AiAssetStore(options)

    await expect(store.assertWritable(42)).rejects.toThrow('保存位置无法写入')
    expect(fs.existsSync(outside)).toBe(false)
  })

  it('stores under output/user/date and returns no absolute path', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)
    const asset = await store.storeBase64(42, `data:image/png;base64,${png().toString('base64')}`, {
      revisedPrompt: 'revised',
    })

    expect(asset).toMatchObject({
      mimeType: 'image/png',
      width: 2,
      height: 3,
      revisedPrompt: 'revised',
    })
    expect(Object.keys(asset).sort()).toEqual([
      'assetId', 'fileName', 'height', 'localUrl', 'mimeType', 'revisedPrompt', 'width',
    ])
    expect(JSON.stringify(asset)).not.toContain(path.resolve(options.outputRoot))
    expect(fs.existsSync(path.join(options.outputRoot, 'user-42', '2026-08-12', asset.fileName))).toBe(true)
  })

  it('accepts raw b64_json and restores ownership after a process restart', async () => {
    const options = storeOptions()
    const firstStore = new AiAssetStore(options)
    const asset = await firstStore.storeBase64(42, jpeg().toString('base64'))
    const restartedStore = new AiAssetStore({ ...options, randomBytes: () => Buffer.alloc(32, 0x33) })

    await expect(restartedStore.readOwned(42, asset.assetId)).resolves.toMatchObject({
      asset: { assetId: asset.assetId, mimeType: 'image/jpeg' },
      bytes: jpeg(),
    })
  })

  it('rejects forged ids, traversal, and cross-account ownership', async () => {
    const store = new AiAssetStore(storeOptions())
    const asset = await store.storeBase64(42, png().toString('base64'))

    await expect(store.readOwned(99, asset.assetId)).rejects.toThrow('无权访问')
    await expect(store.readOwned(42, '../secret')).rejects.toThrow('资产标识无效')
    await expect(store.readOwned(42, 'A'.repeat(43))).rejects.toThrow('该图片已不在本机')
  })

  it('enforces a bounded base64 decode before persisting', async () => {
    const options = storeOptions()
    const store = new AiAssetStore({ ...options, maximumImageBytes: 23 })
    await expect(store.storeBase64(42, png().toString('base64'))).rejects.toThrow('64 MB 安全上限')
    expect(fs.existsSync(options.outputRoot)).toBe(false)
  })

  it('removes only an owned safe asset and treats missing or cross-account targets as unauthorized', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)
    const stored = await store.storeBase64(42, png().toString('base64'))
    const filePath = path.join(options.outputRoot, 'user-42', '2026-08-12', stored.fileName)

    await expect(store.removeOwned(99, stored.assetId)).rejects.toThrow('无权访问')
    expect(fs.existsSync(filePath)).toBe(true)
    await expect(store.removeOwned(42, stored.assetId)).resolves.toBeUndefined()
    expect(fs.existsSync(filePath)).toBe(false)
    await expect(store.removeOwned(42, stored.assetId)).rejects.toThrow('该图片已不在本机')
  })

  it('reports an explicit output write-permission failure', async () => {
    const parent = temporaryDirectory()
    const outputRoot = path.join(parent, 'output')
    fs.writeFileSync(outputRoot, 'this blocks directory creation')
    const store = new AiAssetStore(storeOptions(outputRoot))

    await expect(store.storeBase64(42, png().toString('base64')))
      .rejects.toThrow('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服')
  })

  it('keeps the operating-system reason under a failed store so the run log shows it (S-1)', async () => {
    const store = new AiAssetStore(storeOptions())

    failTemporaryFileWrites()
    const error = await store.storeBase64(42, png().toString('base64')).then(() => null, (reason: unknown) => reason)

    // The person still reads the one sentence; the errno travels below it for the log.
    expect((error as Error).message).toBe('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服')
    expect((error as Error).cause).toMatchObject({ code: 'ENOSPC' })
    expect(classifyStorageFailure(error)).toBe('disk-full')
  })
})

describe('AiAssetStore lookup by identifier', () => {
  function writeRawImage(outputRoot: string, date: string, assetId: string): string {
    const directory = path.join(outputRoot, 'user-42', date)
    fs.mkdirSync(directory, { recursive: true })
    const filePath = path.join(directory, `xingmang-${assetId}.png`)
    fs.writeFileSync(filePath, png())
    return filePath
  }

  function dayName(index: number): string {
    return new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10)
  }

  async function syncLstatsToLookUp(outputRoot: string, assetId: string, present: boolean): Promise<number> {
    const lstatSync = vi.spyOn(fs, 'lstatSync')
    try {
      const read = new AiAssetStore(storeOptions(outputRoot)).readOwned(42, assetId)
      if (present) await expect(read).resolves.toMatchObject({ bytes: png() })
      else await expect(read).rejects.toThrow(/^该图片已不在本机，可能已被移动或删除。$/)
      return lstatSync.mock.calls.length
    } finally {
      lstatSync.mockRestore()
    }
  }

  it('looks an image up after restart at the same synchronous cost however many days the account has', async () => {
    // Asset ids only need the right shape here; the files are written directly.
    const target = 'T'.repeat(43)
    const missing = 'M'.repeat(43)
    const busy = fs.realpathSync.native(temporaryDirectory())
    for (let day = 1; day <= 40; day += 1) writeRawImage(busy, dayName(day), `${String(day).padStart(2, '0')}`.padEnd(43, 'x'))
    writeRawImage(busy, dayName(0), target)
    const quiet = fs.realpathSync.native(temporaryDirectory())
    writeRawImage(quiet, dayName(0), target)

    // A miss tries every folder and extension. Each try used to run a
    // synchronous lstat and realpath on every component of a file that did
    // not exist; now the walk runs once for the account folder and once for
    // the file that is finally opened.
    expect(await syncLstatsToLookUp(busy, missing, false)).toBe(await syncLstatsToLookUp(quiet, missing, false))
    expect(await syncLstatsToLookUp(busy, target, true)).toBe(await syncLstatsToLookUp(quiet, target, true))
  })

  it('hydrates a library page from the index without searching the folders again', async () => {
    const outputRoot = fs.realpathSync.native(temporaryDirectory())
    for (let day = 0; day < 10; day += 1) writeRawImage(outputRoot, dayName(day), `${String(day).padStart(2, '0')}`.padEnd(43, 'x'))
    const store = new AiAssetStore(storeOptions(outputRoot))
    const index = await store.listOwnedIndex(42)
    expect(index).toHaveLength(10)

    const readdir = vi.spyOn(fs.promises, 'readdir')
    for (const entry of index) await expect(store.readOwned(42, entry.assetId)).resolves.toMatchObject({ bytes: png() })
    expect(readdir).not.toHaveBeenCalled()
  })

  it('reads an image removed outside the app as missing and finds a copy put back in another folder', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)
    const stored = await store.storeBase64(42, png().toString('base64'))
    const original = path.join(options.outputRoot, 'user-42', '2026-08-12', stored.fileName)
    fs.rmSync(original)

    // Not a raw ENOENT carrying the file's path.
    await expect(store.readOwned(42, stored.assetId)).rejects.toThrow(/^该图片已不在本机，可能已被移动或删除。$/)
    const restored = writeRawImage(options.outputRoot, '2026-08-01', stored.assetId)
    await expect(store.readOwned(42, stored.assetId)).resolves.toMatchObject({ bytes: png() })
    await expect(store.resolveOwnedFilePath(42, stored.assetId)).resolves.toBe(restored)
  })

  it('says a picture removed outside the app is gone when it is copied or saved, before touching the clipboard or a save dialog (D37)', async () => {
    const nativeOperations = { copyImage: vi.fn(), selectSavePath: vi.fn(async () => path.join(temporaryDirectory(), 'saved.png')) }
    const options = { ...storeOptions(), nativeOperations }
    const store = new AiAssetStore(options)
    const stored = await store.storeBase64(42, png().toString('base64'))
    fs.rmSync(path.join(options.outputRoot, 'user-42', '2026-08-12', stored.fileName))

    const gone = '该图片已不在本机，可能已被移动或删除。'
    await expect(store.copy(42, stored.assetId)).rejects.toThrow(gone)
    await expect(store.saveAs(42, stored.assetId)).rejects.toThrow(gone)
    expect(nativeOperations.copyImage).not.toHaveBeenCalled()
    expect(nativeOperations.selectSavePath).not.toHaveBeenCalled()
  })

  it.runIf(process.platform !== 'win32')('still runs the full file checks on a remembered location', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)
    const stored = await store.storeBase64(42, png().toString('base64'))
    const filePath = path.join(options.outputRoot, 'user-42', '2026-08-12', stored.fileName)
    const outside = path.join(temporaryDirectory(), 'outside.png')
    fs.writeFileSync(outside, png(9, 9))
    fs.rmSync(filePath)
    fs.symlinkSync(outside, filePath)

    await expect(store.readOwned(42, stored.assetId)).rejects.toThrow('不能经过符号链接或目录联接')
    await expect(new AiAssetStore(options).readOwned(42, stored.assetId)).rejects.toThrow('不能经过符号链接或目录联接')
  })
})

describe('AiAssetStore listing', () => {
  it('scans owned assets after restart and never returns another user assets', async () => {
    const options = storeOptions()
    const firstStore = new AiAssetStore(options)
    const owned = await firstStore.storeBase64(42, png().toString('base64'))
    await firstStore.storeBase64(99, jpeg().toString('base64'))
    const restartedStore = new AiAssetStore({ ...options, randomBytes: () => Buffer.alloc(32, 0x33) })

    await expect(restartedStore.listOwned(42)).resolves.toEqual([
      expect.objectContaining({ assetId: owned.assetId, mimeType: 'image/png' }),
    ])
    expect(JSON.stringify(await restartedStore.listOwned(42))).not.toContain('user-99')
  })

  it('omits malformed and missing files while keeping valid owned assets', async () => {
    const options = storeOptions()
    const store = new AiAssetStore(options)
    const valid = await store.storeBase64(42, png().toString('base64'))
    const directory = path.join(options.outputRoot, 'user-42', '2026-08-12')
    fs.writeFileSync(path.join(directory, `xingmang-${'m'.repeat(43)}.png`), 'not an image')
    const missingId = 'n'.repeat(43)
    fs.writeFileSync(path.join(directory, `xingmang-${missingId}.png`), png())
    fs.rmSync(path.join(directory, `xingmang-${missingId}.png`))

    await expect(store.listOwned(42)).resolves.toEqual([
      expect.objectContaining({ assetId: valid.assetId }),
    ])
  })

  it.runIf(process.platform === 'win32')('rejects a reparse directory instead of following it', async () => {
    const options = storeOptions()
    const external = temporaryDirectory()
    const accountRoot = path.join(options.outputRoot, 'user-42')
    fs.mkdirSync(accountRoot, { recursive: true })
    fs.mkdirSync(path.join(external, '2026-08-12'), { recursive: true })
    fs.symlinkSync(external, path.join(accountRoot, '2026-08-12'), 'junction')
    const store = new AiAssetStore(options)

    await expect(store.listOwned(42)).rejects.toThrow(/符号链接|目录联接|读取/)
  })

  it('uses 200 by default and allows an explicit bounded maximum of 500', async () => {
    const options = storeOptions()
    const directory = path.join(options.outputRoot, 'user-42', '2026-08-12')
    fs.mkdirSync(directory, { recursive: true })
    for (let index = 0; index < 510; index += 1) {
      // A zero-filled buffer with only the final uint changed produces
      // base64url names that can differ by case only. NTFS is case-insensitive,
      // so those fixtures silently overwrite one another and undercount.
      const assetId = createHash('sha256').update(`asset-${index}`).digest()
      fs.writeFileSync(path.join(directory, `xingmang-${assetId.toString('base64url')}.png`), png(index + 1, index + 1))
    }
    const store = new AiAssetStore(options)

    await expect(store.listOwned(42)).resolves.toHaveLength(200)
    await expect(store.listOwned(42, 500)).resolves.toHaveLength(500)
    await expect(store.listOwned(42, 501)).rejects.toThrow('列表数量无效')
  })

  it('folds historical random identifiers with identical image content in the asset list', async () => {
    const options = storeOptions()
    const directory = path.join(options.outputRoot, 'user-42', '2026-08-12')
    fs.mkdirSync(directory, { recursive: true })
    for (const label of ['first', 'second']) {
      const assetId = createHash('sha256').update(label).digest('base64url')
      fs.writeFileSync(path.join(directory, `xingmang-${assetId}.png`), png(20, 20))
    }

    await expect(new AiAssetStore(options).listOwned(42)).resolves.toHaveLength(1)
  })

  it('pages, filters and searches 100 owned assets with stable metadata', async () => {
    const options = storeOptions()
    const directory = path.join(options.outputRoot, 'user-42', '2026-08-12')
    fs.mkdirSync(directory, { recursive: true })
    for (let index = 0; index < 100; index += 1) {
      const assetId = createHash('sha256').update(`paged-asset-${index}`).digest('base64url')
      fs.writeFileSync(path.join(directory, `xingmang-${assetId}.png`), png(index + 1, index + 2))
    }
    const store = new AiAssetStore(options)

    const first = await store.listOwnedPage(42, { offset: 0, limit: 24, mediaType: 'image' })
    const second = await store.listOwnedPage(42, { offset: 24, limit: 24 })
    expect(first).toMatchObject({ offset: 0, limit: 24, total: 100, hasMore: true })
    expect(first.items).toHaveLength(24)
    expect(second.items).toHaveLength(24)
    expect(new Set([...first.items, ...second.items].map((asset) => asset.assetId))).toHaveLength(48)
    expect(first.items[0]).toMatchObject({ mediaType: 'image', thumbnailUrl: expect.stringMatching(/^xingmang-asset:\/\/image\//) })

    const target = first.items[0]
    await expect(store.listOwnedPage(42, { search: target.assetId })).resolves.toMatchObject({
      total: 1,
      items: [expect.objectContaining({ assetId: target.assetId })],
    })
    await expect(store.listOwnedPage(42, { offset: 501 })).rejects.toThrow('分页位置无效')
    await expect(store.listOwnedPage(42, { limit: 101 })).rejects.toThrow('分页数量无效')
  })
})

describe('AiAssetStore remote URL safety', () => {
  it('rejects non-HTTPS, credentials, localhost, and private or reserved DNS answers before fetch', async () => {
    expect(() => validateAiAssetRemoteUrl('http://example.com/image.png')).toThrow('HTTPS')
    expect(() => validateAiAssetRemoteUrl('https://user:pass@example.com/image.png')).toThrow('HTTPS')
    expect(() => validateAiAssetRemoteUrl('https://localhost/image.png')).toThrow('HTTPS')
    expect(isPublicAiAssetAddress('127.0.0.1')).toBe(false)
    expect(isPublicAiAssetAddress('10.0.0.1')).toBe(false)
    expect(isPublicAiAssetAddress('::1')).toBe(false)
    expect(isPublicAiAssetAddress('93.184.216.34')).toBe(true)

    const fetchImpl = vi.fn()
    const store = new AiAssetStore({
      ...storeOptions(),
      dnsLookup: vi.fn(async () => ['192.168.1.2']),
      fetchImpl,
    })
    await expect(store.storeRemoteUrl(42, 'https://example.com/image.png')).rejects.toThrow('私网、回环或保留地址')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('validates every redirect hop and refuses a redirect to a private host', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { Location: 'https://internal.example/image.png' },
    }))
    const dnsLookup = vi.fn(async (hostname: string) => (
      hostname === 'internal.example' ? ['10.0.0.1'] : ['93.184.216.34']
    ))
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, dnsLookup })

    await expect(store.storeRemoteUrl(42, 'https://cdn.example/image.png')).rejects.toThrow('私网、回环或保留地址')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(dnsLookup).toHaveBeenCalledTimes(2)
  })

  it('uses the proxy-aware fetch only for the exact xAI image host', async () => {
    const image = downloadPng
    const fetchImpl = vi.fn(async () => new Response(image, {
      status: 200, headers: { 'Content-Type': 'image/png' },
    }))
    const trustedProxyFetchImpl = vi.fn(async () => new Response(image, {
      status: 200, headers: { 'Content-Type': 'image/png' },
    }))
    const dnsLookup = vi.fn(async () => ['10.64.0.7'])
    const proxyStore = new AiAssetStore({
      ...storeOptions(), fetchImpl, trustedProxyFetchImpl, dnsLookup,
    })

    await expect(proxyStore.storeRemoteUrl(42, 'https://imgen.x.ai/result.png')).resolves.toMatchObject({
      mimeType: 'image/png', width: 20, height: 30,
    })
    expect(trustedProxyFetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(dnsLookup).not.toHaveBeenCalled()
    await expect(new AiAssetStore({
      ...storeOptions(), fetchImpl, trustedProxyFetchImpl, dnsLookup: vi.fn(async () => ['10.64.0.7']),
    }).storeRemoteUrl(42, 'https://cdn.example/result.png')).rejects.toThrow('私网、回环或保留地址')
  })

  it('revalidates redirects from the trusted xAI host before following them', async () => {
    const trustedProxyFetchImpl = vi.fn(async () => new Response(null, {
      status: 302, headers: { Location: 'https://internal.example/result.png' },
    }))
    const fetchImpl = vi.fn()
    const store = new AiAssetStore({
      ...storeOptions(), fetchImpl, trustedProxyFetchImpl,
      dnsLookup: vi.fn(async () => ['127.0.0.1']),
    })

    await expect(store.storeRemoteUrl(42, 'https://imgen.x.ai/result.png')).rejects.toThrow('私网、回环或保留地址')
    expect(trustedProxyFetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('streams a public PNG into the owned output store with manual redirects disabled', async () => {
    const image = downloadPng
    const fetchImpl = vi.fn(async () => new Response(image, {
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(image.length) },
    }))
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    const asset = await store.storeRemoteUrl(42, 'https://cdn.example/image.png')

    expect(asset).toMatchObject({ mimeType: 'image/png', width: 20, height: 30 })
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://cdn.example/image.png',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
      ['93.184.216.34'],
    )
  })

  it('rejects remote MIME spoofing and stream overflow', async () => {
    const spoofed = new AiAssetStore({
      ...storeOptions(),
      fetchImpl: vi.fn(async () => new Response(png(), { headers: { 'Content-Type': 'text/html' } })),
    })
    await expect(spoofed.storeRemoteUrl(42, 'https://cdn.example/image')).rejects.toThrow('响应类型不受支持')

    const oversized = new AiAssetStore({
      ...storeOptions(),
      maximumImageBytes: 16,
      fetchImpl: vi.fn(async () => new Response(png(), { headers: { 'Content-Type': 'image/png' } })),
    })
    await expect(oversized.storeRemoteUrl(42, 'https://cdn.example/image')).rejects.toThrow('64 MB 安全上限')
  })
})

describe('AiAssetStore remote image retries', () => {
  const imageInit = { status: 200, headers: { 'Content-Type': 'image/png' } }
  const link = 'https://download.example/files/abc.png?token=signed-secret'

  function sequenceFetch(...steps: Array<() => Response | Promise<Response>>) {
    let call = 0
    return vi.fn(async (_input: string, _init: RequestInit, _addresses: readonly string[]) => {
      const step = steps[Math.min(call, steps.length - 1)]
      call += 1
      return step()
    })
  }

  function failureOf(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(() => null, (reason: unknown) => reason)
  }

  it.each([
    ['missing PNG end chunk', () => new Response(downloadPng.subarray(0, -12), imageInit)],
    ['partial PNG end chunk', () => new Response(downloadPng.subarray(0, -1))],
    ['short WebP RIFF', () => new Response(webp().subarray(0, -1), { headers: { 'content-type': 'image/webp' } })],
    ['missing JPEG end marker', () => new Response(jpeg().subarray(0, -2))],
    ['unlabelled error page', () => new Response(Buffer.from('<html>wait</html>'))],
    ['binary error page', () => new Response(Buffer.from('wait'), { headers: { 'content-type': 'application/octet-stream' } })],
    ['missing body', () => new Response(null, { headers: { 'content-length': String(downloadPng.length) } })],
    ['early EOF', () => new Response(downloadPng, { headers: { 'content-length': String(downloadPng.length + 1) } })],
  ] as const)('retries the paid link after %s before handing any bytes to the desk', async (_reason, badResponse) => {
    const fetchImpl = sequenceFetch(badResponse, () => new Response(downloadPng, imageInit))
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadRetryDelaysMs: [0] })
    await expect(store.downloadPaidImage(link)).resolves.toEqual(downloadPng)
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[link, 'GET'], [link, 'GET']])
  })

  it('reports exhausted WebP downloads without publishing or stashing any partial file', async () => {
    const options = storeOptions()
    const keepUnsaved = vi.fn()
    const fetchImpl = sequenceFetch(() => new Response(webp().subarray(0, -1)))
    const store = new AiAssetStore({ ...options, fetchImpl, keepUnsaved, downloadRetryDelaysMs: [0, 0] })
    const error = await failureOf(store.storeRemoteUrl(42, link))
    expect(describeAiAssetDownloadFailure(error)).toEqual({ attempts: 3, host: 'download.example' })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(keepUnsaved).not.toHaveBeenCalled()
    expect(fs.existsSync(options.outputRoot)).toBe(false)
  })

  it('enforces the download deadline even if a partial body ignores the request signal', async () => {
    const cancel = vi.fn()
    let fallback: ReturnType<typeof setTimeout> | undefined
    const fetchImpl = sequenceFetch(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(downloadPng.subarray(0, -12))
        fallback = setTimeout(() => controller.close(), 250)
      },
      cancel,
    }), imageInit))
    try {
      const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadTimeoutMs: 20, downloadRetryDelaysMs: [] })
      await expect(store.downloadPaidImage(link)).rejects.toThrow('图片下载超时')
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      clearTimeout(fallback)
    }
  })

  it('accepts complete WebP and JPEG downloads with an opaque or absent content type', async () => {
    const images = [webpWithMetadata('VP8X', webp().subarray(20)), jpeg()]
    const fetchImpl = sequenceFetch(
      () => new Response(images[0], { headers: { 'content-type': 'application/octet-stream' } }),
      () => new Response(images[1]),
    )
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadRetryDelaysMs: [] })
    for (const image of images) await expect(store.downloadPaidImage(link)).resolves.toEqual(image)
  })

  it('fetches a paid image link again when it was not live yet, and stores it once it answers', async () => {
    const fetchImpl = sequenceFetch(
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 403 }),
      () => new Response(downloadPng, imageInit),
    )
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadRetryDelaysMs: [0, 0, 0, 0] })

    await expect(store.storeRemoteUrl(42, link)).resolves.toMatchObject({ mimeType: 'image/png', width: 20, height: 30 })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(fetchImpl.mock.calls.every(([url]) => url === link)).toBe(true)
  })

  it('fetches again after a dropped connection, a busy server, a failed DNS answer or a cut-off body', async () => {
    const fetchImpl = sequenceFetch(
      () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) },
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 429 }),
      () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('terminated')) } }), imageInit),
      () => new Response(downloadPng, imageInit),
    )
    let lookups = 0
    const dnsLookup = vi.fn(async () => {
      lookups += 1
      if (lookups === 1) throw Object.assign(new Error('getaddrinfo EAI_AGAIN download.example'), { code: 'EAI_AGAIN' })
      return ['93.184.216.34']
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, dnsLookup, downloadRetryDelaysMs: [0, 0, 0, 0, 0] })

    await expect(store.storeRemoteUrl(42, link)).resolves.toMatchObject({ width: 20 })
    expect(dnsLookup).toHaveBeenCalledTimes(6)
    expect(fetchImpl).toHaveBeenCalledTimes(5)
  })

  it('gives up after the last retry, saying how many tries it took, the host and the network code, but never the link', async () => {
    const fetchImpl = sequenceFetch(() => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadRetryDelaysMs: [0, 0] })

    const error = await failureOf(store.storeRemoteUrl(42, link))

    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('socket hang up')
    expect(error).toMatchObject({ code: 'AI_IMAGE_DOWNLOAD_FAILED' })
    expect(describeAiAssetDownloadFailure(error)).toEqual({ attempts: 3, host: 'download.example', networkCode: 'ECONNRESET' })
    expect(JSON.stringify({ ...(error as object), message: (error as Error).message })).not.toContain('signed-secret')
  })

  it('does not fetch again what another try cannot change', async () => {
    const privateLookup = vi.fn(async () => ['198.18.0.7'])
    const neverFetched = vi.fn()
    const privateStore = new AiAssetStore({ ...storeOptions(), fetchImpl: neverFetched, dnsLookup: privateLookup, downloadRetryDelaysMs: [0, 0] })
    const privateError = await failureOf(privateStore.storeRemoteUrl(42, link))
    expect((privateError as Error).message).toContain('私网、回环或保留地址')
    expect(describeAiAssetDownloadFailure(privateError)).toMatchObject({ attempts: 1 })
    expect(privateLookup).toHaveBeenCalledOnce()
    expect(neverFetched).not.toHaveBeenCalled()

    for (const status of [400, 401, 410]) {
      const refused = sequenceFetch(() => new Response(null, { status }))
      const store = new AiAssetStore({ ...storeOptions(), fetchImpl: refused, downloadRetryDelaysMs: [0, 0] })
      await expect(store.storeRemoteUrl(42, link)).rejects.toThrow(`图片下载失败，服务返回 ${status}`)
      expect(refused).toHaveBeenCalledOnce()
    }

    const html = sequenceFetch(() => new Response(png(), { headers: { 'Content-Type': 'text/html' } }))
    await expect(new AiAssetStore({ ...storeOptions(), fetchImpl: html, downloadRetryDelaysMs: [0, 0] }).storeRemoteUrl(42, link))
      .rejects.toThrow('响应类型不受支持')
    expect(html).toHaveBeenCalledOnce()

    const oversized = sequenceFetch(() => new Response(png(), imageInit))
    await expect(new AiAssetStore({ ...storeOptions(), maximumImageBytes: 16, fetchImpl: oversized, downloadRetryDelaysMs: [0, 0] })
      .storeRemoteUrl(42, link)).rejects.toThrow('64 MB 安全上限')
    expect(oversized).toHaveBeenCalledOnce()

    const looping = vi.fn(async () => new Response(null, { status: 302, headers: { Location: link } }))
    await expect(new AiAssetStore({ ...storeOptions(), fetchImpl: looping, downloadRetryDelaysMs: [0, 0] }).storeRemoteUrl(42, link))
      .rejects.toThrow(/^图片下载发生循环重定向$/)
    expect(looping).toHaveBeenCalledOnce()
  })

  it('waits between tries and stops before a pause would run past the one download deadline', async () => {
    const fetchImpl = sequenceFetch(() => new Response(null, { status: 404 }))
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadTimeoutMs: 1_000, downloadRetryDelaysMs: [300, 800] })

    const startedAt = Date.now()
    const error = await failureOf(store.storeRemoteUrl(42, link))

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(280)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(describeAiAssetDownloadFailure(error)).toMatchObject({ attempts: 2, host: 'download.example' })
  })

  it('refuses a retry schedule that is too long or not in whole milliseconds', () => {
    expect(() => new AiAssetStore({ ...storeOptions(), downloadRetryDelaysMs: Array.from({ length: 9 }, () => 0) }))
      .toThrow('AI 图片下载重试配置无效')
    expect(() => new AiAssetStore({ ...storeOptions(), downloadRetryDelaysMs: [-1] })).toThrow('AI 图片下载重试配置无效')
    expect(() => new AiAssetStore({ ...storeOptions(), downloadRetryDelaysMs: [1.5] })).toThrow('AI 图片下载重试配置无效')
    expect(() => new AiAssetStore({ ...storeOptions(), downloadRetryDelaysMs: [10 * 60_000 + 1] })).toThrow('AI 图片下载重试配置无效')
  })

  it('reads nothing into an error that is not a failed download', () => {
    expect(describeAiAssetDownloadFailure(new Error('磁盘已满'))).toBeNull()
    expect(describeAiAssetDownloadFailure(null)).toBeNull()
    expect(describeAiAssetDownloadFailure(Object.assign(new Error('x'), { code: 'AI_IMAGE_DOWNLOAD_FAILED' }))).toEqual({ attempts: 1 })
  })

  it('asks only once when told not to retry, so an expired link answers at once instead of after the retry pauses', async () => {
    const fetchImpl = sequenceFetch(() => new Response(null, { status: 404 }))
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadRetryDelaysMs: [60_000, 60_000] })

    const startedAt = Date.now()
    const error = await failureOf(store.storeRemoteUrl(42, link, undefined, { retry: false }))

    expect(Date.now() - startedAt).toBeLessThan(10_000)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(describeAiAssetDownloadFailure(error)).toEqual({ attempts: 1, host: 'download.example', httpStatus: 404 })
  })
})

describe('AiAssetStore native operations', () => {
  it('supports copy, save-as, reveal, and an ownership-checked context menu', async () => {
    const savedPath = path.join(temporaryDirectory(), 'saved.png')
    let menuItems: readonly AiAssetContextMenuItem[] = []
    const nativeOperations: AiAssetNativeOperations = {
      copyImage: vi.fn(),
      selectSavePath: vi.fn(async () => savedPath),
      revealInFolder: vi.fn(),
      showContextMenu: vi.fn(async (items) => { menuItems = items }),
    }
    const store = new AiAssetStore({ ...storeOptions(), nativeOperations })
    const asset = await store.storeBase64(42, png().toString('base64'))

    await store.copy(42, asset.assetId)
    await expect(store.saveAs(42, asset.assetId)).resolves.toBe(true)
    await store.revealInFolder(42, asset.assetId)
    await store.contextMenu(42, asset.assetId)

    expect(nativeOperations.copyImage).toHaveBeenCalledWith(png(), 'image/png')
    expect(fs.readFileSync(savedPath)).toEqual(png())
    expect(nativeOperations.revealInFolder).toHaveBeenCalledWith(expect.stringContaining(asset.fileName))
    expect(menuItems.map((item) => item.id)).toEqual(['copy', 'save-as', 'reveal-in-folder'])
    await menuItems[0].run()
    expect(nativeOperations.copyImage).toHaveBeenCalledTimes(2)
    await expect(store.contextMenu(99, asset.assetId)).rejects.toThrow('无权访问')
  })

  it('re-checks account authorization when a delayed native menu action runs', async () => {
    let menuItems: readonly AiAssetContextMenuItem[] = []
    let currentUserId = 42
    const store = new AiAssetStore({
      ...storeOptions(),
      nativeOperations: {
        copyImage: vi.fn(),
        showContextMenu: vi.fn(async (items) => { menuItems = items }),
      },
    })
    const asset = await store.storeBase64(42, png().toString('base64'))
    await store.contextMenu(42, asset.assetId, () => {
      if (currentUserId !== 42) throw new Error('账号已切换')
    })

    currentUserId = 99
    await expect(menuItems[0].run()).rejects.toThrow('账号已切换')
  })

  it('treats a canceled save dialog as a normal no-op', async () => {
    const store = new AiAssetStore({
      ...storeOptions(),
      nativeOperations: { selectSavePath: vi.fn(async () => null) },
    })
    const asset = await store.storeBase64(42, png().toString('base64'))
    await expect(store.saveAs(42, asset.assetId)).resolves.toBe(false)
  })

  it('keeps the file being replaced intact when the save fails part-way', async () => {
    const directory = temporaryDirectory()
    const savedPath = path.join(directory, 'saved.png')
    fs.writeFileSync(savedPath, 'previous picture')
    const store = new AiAssetStore({
      ...storeOptions(),
      nativeOperations: { selectSavePath: vi.fn(async () => savedPath) },
    })
    const asset = await store.storeBase64(42, png().toString('base64'))

    failTemporaryFileWrites()
    const error = await store.saveAs(42, asset.assetId).then(() => null, (reason: unknown) => reason)
    expect((error as Error).message).toBe('图片另存失败，请检查目标目录写入权限')
    // A full target disk is not a permission problem: the log has to be able to tell (S-1).
    expect(classifyStorageFailure(error)).toBe('disk-full')
    expect(fs.readFileSync(savedPath, 'utf8')).toBe('previous picture')
    expect(fs.readdirSync(directory)).toEqual(['saved.png'])

    vi.restoreAllMocks()
    await expect(store.saveAs(42, asset.assetId)).resolves.toBe(true)
    expect(fs.readFileSync(savedPath)).toEqual(png())
    expect(fs.readdirSync(directory)).toEqual(['saved.png'])
  })

  it.runIf(process.platform !== 'win32')('gives a saved copy the ordinary 0644 permissions', async () => {
    const savedPath = path.join(temporaryDirectory(), 'saved.png')
    const store = new AiAssetStore({
      ...storeOptions(),
      nativeOperations: { selectSavePath: vi.fn(async () => savedPath) },
    })
    const asset = await store.storeBase64(42, png().toString('base64'))
    await expect(store.saveAs(42, asset.assetId)).resolves.toBe(true)
    expect(fs.statSync(savedPath).mode & 0o777).toBe(0o644)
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

describe('AiAssetStore on a relocated documents folder', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  it('imports, lists and reads back images after 文档 was moved to another disk', async () => {
    const { home, documents } = relocatedDocuments(fs.realpathSync.native(temporaryDirectory()))
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    const sourcePath = path.join(documents, 'reference.png')
    fs.writeFileSync(sourcePath, png(640, 480))
    const options = storeOptions(path.join(documents, 'XingmangAI'))

    const asset = await new AiAssetStore(options).storeLocalFile(42, sourcePath)
    const restarted = new AiAssetStore(options)

    await expect(restarted.readOwned(42, asset.assetId)).resolves.toMatchObject({
      asset: expect.objectContaining({ assetId: asset.assetId, width: 640, height: 480 }),
    })
    await expect(restarted.listOwned(42)).resolves.toEqual([expect.objectContaining({ assetId: asset.assetId })])
  })

  it('keeps refusing the relocated folder while no policy accepts it', async () => {
    const { documents } = relocatedDocuments(fs.realpathSync.native(temporaryDirectory()))
    const sourcePath = path.join(documents, 'reference.png')
    fs.writeFileSync(sourcePath, png(640, 480))

    await expect(new AiAssetStore(storeOptions()).storeLocalFile(42, sourcePath)).rejects.toThrow()
  })
})

describe('AiAssetStore remote image redirects', () => {
  const imageInit = { status: 200, headers: { 'Content-Type': 'image/png' } }

  function hop(status: number, location: string | null, options: { onCancel?: () => void; url?: string } = {}): Response {
    const body = status === 304 ? null : new ReadableStream<Uint8Array>({ cancel: options.onCancel })
    const response = new Response(body, { status, headers: location === null ? {} : { Location: location } })
    if (options.url) Object.defineProperty(response, 'url', { value: options.url })
    return response
  }

  function chainFetch(responses: Record<string, () => Response>) {
    return vi.fn(async (input: string) => {
      const respond = responses[input]
      if (!respond) throw new Error(`unexpected request ${input}`)
      return respond()
    })
  }

  function requestedUrls(fetchImpl: { mock: { calls: unknown[][] } }): string[] {
    return fetchImpl.mock.calls.map(([url]) => String(url))
  }

  it.each([301, 302, 303, 307, 308])('follows a %i across hosts up to three times, checking each host', async (status) => {
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => hop(status, 'https://b.example/image.png'),
      'https://b.example/image.png': () => hop(status, 'https://c.example/image.png'),
      'https://c.example/image.png': () => hop(status, 'https://d.example/image.png'),
      'https://d.example/image.png': () => new Response(downloadPng, imageInit),
    })
    const dnsLookup = vi.fn(async (_hostname: string) => ['93.184.216.34'])
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, dnsLookup })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).resolves.toMatchObject({ width: 20, height: 30 })
    expect(requestedUrls(fetchImpl)).toEqual([
      'https://a.example/image.png',
      'https://b.example/image.png',
      'https://c.example/image.png',
      'https://d.example/image.png',
    ])
    expect(dnsLookup.mock.calls.map(([hostname]) => hostname)).toEqual(['a.example', 'b.example', 'c.example', 'd.example'])
    for (const call of fetchImpl.mock.calls as unknown as Array<[string, RequestInit, readonly string[]]>) {
      expect(call[1]).toMatchObject({
        method: 'GET',
        headers: { Accept: 'image/png,image/jpeg,image/webp' },
        redirect: 'manual',
      })
      expect(call[1].signal).toBeInstanceOf(AbortSignal)
      expect(call[2]).toEqual(['93.184.216.34'])
    }
  })

  it.each([301, 302, 303, 307, 308])('refuses a fourth %i without requesting its target', async (status) => {
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => hop(status, 'https://b.example/image.png'),
      'https://b.example/image.png': () => hop(status, 'https://c.example/image.png'),
      'https://c.example/image.png': () => hop(status, 'https://d.example/image.png'),
      'https://d.example/image.png': () => hop(status, 'https://e.example/image.png'),
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(/^图片下载重定向次数过多$/)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('refuses a redirect loop before requesting the same image again', async () => {
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => hop(302, 'https://b.example/image.png'),
      'https://b.example/image.png': () => hop(302, 'https://a.example/image.png'),
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(/^图片下载发生循环重定向$/)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('refuses a redirect without a target and drops its body', async () => {
    const onCancel = vi.fn()
    const fetchImpl = chainFetch({ 'https://a.example/image.png': () => hop(302, null, { onCancel }) })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(/^图片下载重定向缺少 Location$/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it.each([
    ['http://b.example/image.png', '图片远程地址必须是公开且不含凭据的 HTTPS 地址'],
    ['https://user:pass@b.example/image.png', '图片远程地址必须是公开且不含凭据的 HTTPS 地址'],
    ['https://b.example/image.png#preview', '图片远程地址必须是公开且不含凭据的 HTTPS 地址'],
    ['https://localhost/image.png', '图片远程地址必须是公开且不含凭据的 HTTPS 地址'],
    ['https://cdn.localhost/image.png', '图片远程地址必须是公开且不含凭据的 HTTPS 地址'],
    [`https://b.example/${'x'.repeat(4_096)}.png`, '图片远程地址格式错误'],
    ['https://[::1/image.png', 'Invalid URL'],
  ])('refuses a redirect to %s without requesting it, and drops its body', async (location, message) => {
    const onCancel = vi.fn()
    const fetchImpl = chainFetch({ 'https://a.example/image.png': () => hop(302, location, { onCancel }) })
    const dnsLookup = vi.fn(async (_hostname: string) => ['93.184.216.34'])
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, dnsLookup })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(message)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(dnsLookup).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('resolves a relative redirect target against the hop that sent it', async () => {
    const fetchImpl = chainFetch({
      'https://a.example/v1/image.png': () => hop(302, '/v2/image.png?size=large'),
      'https://a.example/v2/image.png?size=large': () => new Response(downloadPng, imageInit),
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/v1/image.png')).resolves.toMatchObject({ width: 20 })
    expect(requestedUrls(fetchImpl)).toEqual(['https://a.example/v1/image.png', 'https://a.example/v2/image.png?size=large'])
  })

  it.each([300, 304])('leaves a %i unfollowed and reports it as a failed download', async (status) => {
    const fetchImpl = chainFetch({ 'https://a.example/image.png': () => hop(status, 'https://b.example/image.png') })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(`图片下载失败，服务返回 ${status}`)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('refuses an image that reports it came from somewhere other than the hop it asked, and drops its body', async () => {
    const onCancel = vi.fn()
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => {
        const response = new Response(new ReadableStream<Uint8Array>({ cancel: onCancel }), imageInit)
        Object.defineProperty(response, 'url', { value: 'https://b.example/image.png' })
        return response
      },
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(/^图片下载绕过了受限重定向策略$/)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('checks a reported URL against the allow-list before comparing it with the hop', async () => {
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => {
        const response = new Response(downloadPng, imageInit)
        Object.defineProperty(response, 'url', { value: 'http://a.example/image.png' })
        return response
      },
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png'))
      .rejects.toThrow(/^图片远程地址必须是公开且不含凭据的 HTTPS 地址$/)
  })

  it('drops the body of a redirect past the limit', async () => {
    const onCancel = vi.fn()
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => hop(302, 'https://b.example/image.png'),
      'https://b.example/image.png': () => hop(302, 'https://c.example/image.png'),
      'https://c.example/image.png': () => hop(302, 'https://d.example/image.png'),
      'https://d.example/image.png': () => hop(302, 'https://e.example/image.png', { onCancel }),
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(/^图片下载重定向次数过多$/)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('accepts an image that reports exactly the hop it asked', async () => {
    const fetchImpl = chainFetch({
      'https://a.example/image.png': () => hop(302, 'https://b.example/image.png', { url: 'https://a.example/image.png' }),
      'https://b.example/image.png': () => {
        const response = new Response(downloadPng, imageInit)
        Object.defineProperty(response, 'url', { value: 'https://b.example/image.png' })
        return response
      },
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).resolves.toMatchObject({ width: 20 })
  })

  it('picks the fetch for each hop by its own host: the proxy-aware one for imgen.x.ai, a DNS-checked one elsewhere', async () => {
    const trustedProxyFetchImpl = vi.fn(async (input: string) => (
      input === 'https://imgen.x.ai/result.png'
        ? hop(302, 'https://cdn.example/result.png')
        : new Response(downloadPng, imageInit)
    ))
    const fetchImpl = chainFetch({
      'https://cdn.example/result.png': () => new Response(downloadPng, imageInit),
      'https://cdn.example/moved.png': () => hop(302, 'https://IMGEN.X.AI/final.png'),
    })
    const dnsLookup = vi.fn(async (_hostname: string) => ['93.184.216.34'])
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, trustedProxyFetchImpl, dnsLookup })

    await expect(store.storeRemoteUrl(42, 'https://imgen.x.ai/result.png')).resolves.toMatchObject({ width: 20 })
    expect(requestedUrls(trustedProxyFetchImpl)).toEqual(['https://imgen.x.ai/result.png'])
    expect(trustedProxyFetchImpl.mock.calls[0]).toHaveLength(2)
    expect(fetchImpl).toHaveBeenCalledWith('https://cdn.example/result.png', expect.objectContaining({ redirect: 'manual' }), ['93.184.216.34'])
    expect(dnsLookup.mock.calls.map(([hostname]) => hostname)).toEqual(['cdn.example'])

    // Fixed random bytes give every stored image the same id, so the second download needs its own store.
    const secondStore = new AiAssetStore({ ...storeOptions(), fetchImpl, trustedProxyFetchImpl, dnsLookup })
    await expect(secondStore.storeRemoteUrl(42, 'https://cdn.example/moved.png')).resolves.toMatchObject({ width: 20 })
    expect(requestedUrls(trustedProxyFetchImpl)).toEqual(['https://imgen.x.ai/result.png', 'https://imgen.x.ai/final.png'])
    expect(dnsLookup.mock.calls.map(([hostname]) => hostname)).toEqual(['cdn.example', 'cdn.example'])
  })

  it('downloads a signed storage URL directly and through a redirect, keeping its query exactly as sent', async () => {
    const signed = 'https://oaidalleapiprodscus.blob.core.windows.net/private/org-1/user-2/img-3.png'
      + '?st=2026-10-18T15%3A00%3A00Z&se=2026-10-18T17%3A00%3A00Z&sp=r&sv=2024-08-04&sr=b&sig=abc%2Bdef%2F123%3D'
    const fetchImpl = chainFetch({
      [signed]: () => new Response(downloadPng, imageInit),
      'https://files.relay.example/v1/images/abc': () => hop(302, signed),
    })

    await expect(new AiAssetStore({ ...storeOptions(), fetchImpl }).storeRemoteUrl(42, signed))
      .resolves.toMatchObject({ width: 20 })
    await expect(new AiAssetStore({ ...storeOptions(), fetchImpl }).storeRemoteUrl(42, 'https://files.relay.example/v1/images/abc'))
      .resolves.toMatchObject({ width: 20 })
    expect(requestedUrls(fetchImpl)).toEqual([signed, 'https://files.relay.example/v1/images/abc', signed])
  })

  it('times out a download that stalls after a redirect', async () => {
    const fetchImpl = vi.fn(async (input: string, init: RequestInit) => {
      if (input === 'https://a.example/image.png') return hop(302, 'https://b.example/image.png')
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    })
    const store = new AiAssetStore({ ...storeOptions(), fetchImpl, downloadTimeoutMs: 20 })

    await expect(store.storeRemoteUrl(42, 'https://a.example/image.png')).rejects.toThrow(/^图片下载超时$/)
    expect(requestedUrls(fetchImpl)).toEqual(['https://a.example/image.png', 'https://b.example/image.png'])
  })
})
