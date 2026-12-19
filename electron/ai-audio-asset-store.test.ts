import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAudioAssetStore, inspectAudio, inspectAudioMetadata } from './ai-audio-asset-store'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { classifyStorageFailure } from './startup-failure'

const roots: string[] = []

function mp3(): Buffer {
  return Buffer.concat([
    Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'),
    Buffer.from('test audio fixture', 'ascii'),
  ])
}

function pcmWav(durationSeconds = 1): Buffer {
  const sampleRate = 8_000
  const blockAlign = 2
  const dataBytes = sampleRate * blockAlign * durationSeconds
  const bytes = Buffer.alloc(44 + dataBytes)
  bytes.write('RIFF', 0, 4, 'ascii')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVE', 8, 4, 'ascii')
  bytes.write('fmt ', 12, 4, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * blockAlign, 28)
  bytes.writeUInt16LE(blockAlign, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 4, 'ascii')
  bytes.writeUInt32LE(dataBytes, 40)
  return bytes
}

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(header.length + payload.length, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function m4a(): Buffer {
  const movieHeader = Buffer.alloc(20)
  movieHeader.writeUInt32BE(1_000, 12)
  movieHeader.writeUInt32BE(2_500, 16)
  const mediaHeader = Buffer.from(movieHeader)
  const handler = Buffer.alloc(12)
  handler.write('soun', 8, 4, 'ascii')
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A \0\0\0\0isom', 'binary')),
    box('moov', Buffer.concat([
      box('mvhd', movieHeader),
      box('trak', box('mdia', Buffer.concat([box('mdhd', mediaHeader), box('hdlr', handler)]))),
    ])),
    box('mdat', Buffer.from('audio')),
  ])
}

function audioFixtureRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-fixtures-'))
  roots.push(root)
  fs.writeFileSync(path.join(root, '音频素材.mp3'), mp3())
  fs.writeFileSync(path.join(root, '8月14日.wav'), pcmWav())
  return root
}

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

describe('AiAudioAssetStore', () => {
  it('recognizes MP3 and WAV fixtures by content', () => {
    const fixtureRoot = audioFixtureRoot()
    expect(inspectAudio(fs.readFileSync(path.join(fixtureRoot, '音频素材.mp3')))).toEqual({ mimeType: 'audio/mpeg', extension: 'mp3' })
    expect(inspectAudio(fs.readFileSync(path.join(fixtureRoot, '8月14日.wav')))).toEqual({ mimeType: 'audio/wav', extension: 'wav' })
    expect(() => inspectAudio(Buffer.from('<html>not audio</html>'))).toThrow('音频内容无效')
    expect(inspectAudioMetadata(pcmWav())).toEqual({ durationSeconds: 1 })
    expect(inspectAudioMetadata(m4a())).toEqual({ durationSeconds: 2.5 })
    expect(inspectAudioMetadata(fs.readFileSync(path.join(fixtureRoot, '音频素材.mp3')))).toEqual({})
  })

  it('reads audio metadata without loading large payloads, including a trailing M4A moov', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-metadata-'))
    const sourceRoot = audioFixtureRoot()
    roots.push(outputRoot)
    const store = new AiAudioAssetStore({ outputRoot })
    const sample = m4a()
    const headerLength = sample.readUInt32BE(0)
    const movieEnd = headerLength + sample.readUInt32BE(headerLength)
    const tailMoov = Buffer.concat([sample.subarray(0, headerLength), box('mdat', Buffer.alloc(512 * 1024)), sample.subarray(headerLength, movieEnd)])
    // Track duration and movie duration disagree. Prefer audio, as a full read does.
    tailMoov.writeUInt32BE(4_500, tailMoov.indexOf('mdhd') + 20)
    fs.writeFileSync(path.join(sourceRoot, 'large.m4a'), tailMoov)
    fs.writeFileSync(path.join(sourceRoot, 'large.wav'), pcmWav(20))
    fs.writeFileSync(path.join(sourceRoot, 'large.mp3'), Buffer.concat([mp3(), Buffer.alloc(512 * 1024)]))
    const assets = await Promise.all(['large.m4a', 'large.wav', 'large.mp3'].map((name) => store.storeLocalFile(7, path.join(sourceRoot, name))))
    expect(assets.map((asset) => asset.durationSeconds)).toEqual([4.5, 20, undefined])
    const originalOpen = fs.promises.open
    const wholeRead = vi.fn()
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args)
      vi.spyOn(handle, 'readFile').mockImplementation(wholeRead)
      return handle
    })
    for (const asset of assets) await expect(store.readOwnedMetadata(7, asset.assetId)).resolves.toEqual(asset)
    expect(wholeRead).not.toHaveBeenCalled()
    await expect(store.readOwnedMetadata(8, assets[0].assetId)).rejects.toThrow('该音频已不在本机')
  })

  it('keeps the WAV duration when an ancillary chunk pushes the layout beyond the prefix', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-ancillary-'))
    const sourceRoot = audioFixtureRoot()
    roots.push(outputRoot)
    const store = new AiAudioAssetStore({ outputRoot })
    const sample = pcmWav(2)
    const junk = Buffer.alloc(8 + 128 * 1024)
    junk.write('JUNK')
    junk.writeUInt32LE(junk.length - 8, 4)
    const bytes = Buffer.concat([sample.subarray(0, 12), junk, sample.subarray(12)])
    bytes.writeUInt32LE(bytes.length - 8, 4)
    const source = path.join(sourceRoot, 'ancillary.wav')
    fs.writeFileSync(source, bytes)
    const asset = await store.storeLocalFile(7, source)
    await expect(store.readOwnedMetadata(7, asset.assetId)).resolves.toMatchObject({ durationSeconds: 2 })
  })

  it('returns a provable WAV duration after import and restart', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-duration-'))
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-duration-source-'))
    roots.push(outputRoot, sourceRoot)
    const sourcePath = path.join(sourceRoot, 'one-second.wav')
    fs.writeFileSync(sourcePath, pcmWav())
    const stored = await new AiAudioAssetStore({ outputRoot }).storeLocalFile(36, sourcePath)

    expect(stored.durationSeconds).toBe(1)
    await expect(new AiAudioAssetStore({ outputRoot }).readOwned(36, stored.assetId)).resolves.toMatchObject({
      asset: { durationSeconds: 1 },
    })
    await expect(new AiAudioAssetStore({ outputRoot }).listOwned(36)).resolves.toEqual([
      expect.objectContaining({ assetId: stored.assetId, durationSeconds: 1 }),
    ])
  })

  it.each([
    ['音频素材.mp3', 'audio/mpeg', '.mp3'],
    ['8月14日.wav', 'audio/wav', '.wav'],
  ])('imports %s as an owned copy and leaves the source unchanged', async (fileName, mimeType, extension) => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-assets-'))
    roots.push(outputRoot)
    const fixtureRoot = audioFixtureRoot()
    const sourcePath = path.join(fixtureRoot, fileName)
    const before = fs.readFileSync(sourcePath)
    const store = new AiAudioAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })
    const asset = await store.storeLocalFile(36, sourcePath)
    expect(asset).toMatchObject({ mimeType, localUrl: `xingmang-asset://audio/${asset.assetId}` })
    expect(asset.fileName).toMatch(new RegExp(`^xingmang-[A-Za-z0-9_-]{43}\\${extension}$`))
    const owned = await store.readOwned(36, asset.assetId)
    expect(owned.bytes).toEqual(before)
    expect(fs.readFileSync(sourcePath)).toEqual(before)
    await expect(store.readOwned(37, asset.assetId)).rejects.toThrow('该音频已不在本机')
    await expect(store.listOwned(36)).resolves.toEqual([expect.objectContaining({ assetId: asset.assetId, mediaType: 'audio' })])
  })

  it('reuses one asset and one list item for repeated local audio imports', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-dedupe-'))
    roots.push(outputRoot)
    const fixtureRoot = audioFixtureRoot()
    const sourcePath = path.join(fixtureRoot, '8月14日.wav')
    const store = new AiAudioAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })

    const first = await store.storeLocalFile(36, sourcePath)
    const second = await store.storeLocalFile(36, sourcePath)
    const assetDirectory = path.join(outputRoot, 'user-36', '2026-08-14')
    fs.copyFileSync(
      path.join(assetDirectory, first.fileName),
      path.join(assetDirectory, `xingmang-${'L'.repeat(43)}.wav`),
    )

    expect(second.assetId).toBe(first.assetId)
    await expect(store.listOwned(36)).resolves.toEqual([expect.objectContaining({ assetId: first.assetId })])
  })

  it('offers save and reveal commands for audio assets', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-actions-'))
    roots.push(outputRoot)
    const fixtureRoot = audioFixtureRoot()
    const target = path.join(outputRoot, 'saved.wav')
    let menuItems: ReadonlyArray<{ id: string; label: string; run(): Promise<void> }> = []
    const revealInFolder = vi.fn()
    const store = new AiAudioAssetStore({ outputRoot, nativeOperations: {
      selectSavePath: async () => target, revealInFolder, showContextMenu: (items) => { menuItems = items },
    } })
    const asset = await store.storeLocalFile(36, path.join(fixtureRoot, '8月14日.wav'))
    await store.contextMenu(36, asset.assetId)
    expect(menuItems.map(({ id }) => id)).toEqual(['save-as', 'reveal-in-folder'])
    await menuItems[0].run()
    await menuItems[1].run()
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(path.join(fixtureRoot, '8月14日.wav')))
    expect(revealInFolder).toHaveBeenCalledOnce()
  })

  it('keeps the file being replaced intact when an audio save fails part-way', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-save-'))
    const saveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-save-target-'))
    roots.push(outputRoot, saveRoot)
    const fixtureRoot = audioFixtureRoot()
    const target = path.join(saveRoot, 'saved.wav')
    fs.writeFileSync(target, 'previous recording')
    const store = new AiAudioAssetStore({ outputRoot, nativeOperations: {
      selectSavePath: async () => target, revealInFolder: vi.fn(), showContextMenu: vi.fn(),
    } })
    const asset = await store.storeLocalFile(36, path.join(fixtureRoot, '8月14日.wav'))

    failTemporaryFileWrites()
    const error = await store.saveAs(36, asset.assetId).then(() => null, (reason: unknown) => reason)
    expect((error as Error).message).toBe('音频另存失败，请检查目标目录写入权限')
    expect(classifyStorageFailure(error)).toBe('disk-full')
    expect(fs.readFileSync(target, 'utf8')).toBe('previous recording')
    expect(fs.readdirSync(saveRoot)).toEqual(['saved.wav'])

    vi.restoreAllMocks()
    await expect(store.saveAs(36, asset.assetId)).resolves.toBe(true)
    expect(fs.readFileSync(target)).toEqual(pcmWav())
  })

  it('keeps the operating-system reason under a failed import so the run log shows it (S-1)', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-full-'))
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-full-source-'))
    roots.push(outputRoot, sourceRoot)
    const sourcePath = path.join(sourceRoot, 'one-second.wav')
    fs.writeFileSync(sourcePath, pcmWav())
    const store = new AiAudioAssetStore({ outputRoot })

    failTemporaryFileWrites()
    const error = await store.storeLocalFile(36, sourcePath).then(() => null, (reason: unknown) => reason)

    expect((error as Error).message).toBe('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服')
    expect(classifyStorageFailure(error)).toBe('disk-full')
  })

  it('reads only the requested byte range of an owned audio asset under full integrity checks', async () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-range-'))
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-range-src-'))
    roots.push(outputRoot, sourceRoot)
    const wavBytes = pcmWav(2)
    const m4aBytes = m4a()
    const wavPath = path.join(sourceRoot, 'track.wav')
    const m4aPath = path.join(sourceRoot, 'track.m4a')
    const mp3Path = path.join(sourceRoot, 'track.mp3')
    fs.writeFileSync(wavPath, wavBytes)
    fs.writeFileSync(m4aPath, m4aBytes)
    fs.writeFileSync(mp3Path, mp3())

    const store = new AiAudioAssetStore({ outputRoot, now: () => new Date('2026-08-14T12:00:00.000Z') })
    const wavAsset = await store.storeLocalFile(36, wavPath)
    const m4aAsset = await store.storeLocalFile(36, m4aPath)
    const mp3Asset = await store.storeLocalFile(36, mp3Path)

    const seenTotals: number[] = []
    await expect(store.readOwnedRange(36, wavAsset.assetId, (total) => {
      seenTotals.push(total)
      return { start: 100, end: 255 }
    })).resolves.toEqual({
      asset: { mimeType: 'audio/wav' },
      totalBytes: wavBytes.length,
      bytes: wavBytes.subarray(100, 256),
    })
    expect(seenTotals).toEqual([wavBytes.length])

    await expect(store.readOwnedRange(36, m4aAsset.assetId, () => ({ start: 0, end: 15 }))).resolves.toEqual({
      asset: { mimeType: 'audio/mp4' },
      totalBytes: m4aBytes.length,
      bytes: m4aBytes.subarray(0, 16),
    })
    await expect(store.readOwnedRange(36, mp3Asset.assetId, () => ({ start: 3, end: 9 }))).resolves.toEqual({
      asset: { mimeType: 'audio/mpeg' },
      totalBytes: mp3().length,
      bytes: mp3().subarray(3, 10),
    })

    // Probe-only (select => null) reads only the opening magic bytes, never the rest of the file.
    let bytesReadFromHandle = 0
    const open = fs.promises.open
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      const originalRead = handle.read.bind(handle)
      handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
        const result = await originalRead(...readArgs)
        bytesReadFromHandle += result.bytesRead
        return result
      }) as typeof handle.read
      return handle
    })
    await expect(store.readOwnedRange(36, wavAsset.assetId, () => null)).resolves.toEqual({
      asset: { mimeType: 'audio/wav' },
      totalBytes: wavBytes.length,
      bytes: Buffer.alloc(0),
    })
    expect(bytesReadFromHandle).toBeLessThanOrEqual(12)
    openSpy.mockRestore()

    // Ownership isolation and invalid ranges.
    await expect(store.readOwnedRange(37, wavAsset.assetId, () => null)).rejects.toThrow('该音频已不在本机')
    await expect(store.readOwnedRange(36, wavAsset.assetId, (total) => ({ start: 0, end: total }))).rejects.toThrow('读取范围无效')
    await expect(store.readOwnedRange(36, wavAsset.assetId, () => ({ start: 10, end: 5 }))).rejects.toThrow('读取范围无效')
    await expect(store.readOwnedRange(36, wavAsset.assetId, () => ({ start: -1, end: 5 }))).rejects.toThrow('读取范围无效')

    // Hard links, tampered content, TOCTOU changes and external deletion are rejected.
    const filePath = await store.resolveOwnedFilePath(36, wavAsset.assetId)
    fs.linkSync(filePath, `${filePath}.link`)
    await expect(store.readOwnedRange(36, wavAsset.assetId, () => null)).rejects.toThrow('无效或超过安全上限')
    fs.rmSync(`${filePath}.link`)

    await expect(store.readOwnedRange(36, wavAsset.assetId, () => {
      fs.appendFileSync(filePath, Buffer.from('extra'))
      return { start: 0, end: 15 }
    })).rejects.toThrow('在读取过程中发生变化')

    fs.writeFileSync(filePath, Buffer.from('<html>not audio</html>'))
    await expect(store.readOwnedRange(36, wavAsset.assetId, () => ({ start: 0, end: 3 }))).rejects.toThrow('音频内容无效')

    fs.rmSync(filePath)
    await expect(store.readOwnedRange(36, wavAsset.assetId, () => null)).rejects.toThrow(/^该音频已不在本机，可能已被移动或删除。$/)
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

describe('AiAudioAssetStore lookup by identifier', () => {
  function accountWithDays(days: number): string {
    const outputRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-lookup-')))
    roots.push(outputRoot)
    for (let day = 0; day < days; day += 1) {
      const directory = path.join(outputRoot, 'user-7', new Date(Date.UTC(2026, 0, 1) + day * 86_400_000).toISOString().slice(0, 10))
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, `xingmang-${String(day).padStart(2, '0').padEnd(43, 'x')}.mp3`), mp3())
    }
    return outputRoot
  }

  async function syncLstatsToMiss(outputRoot: string): Promise<number> {
    const lstatSync = vi.spyOn(fs, 'lstatSync')
    try {
      const store = new AiAudioAssetStore({ outputRoot })
      await expect(store.readOwned(7, 'M'.repeat(43))).rejects.toThrow(/^该音频已不在本机，可能已被移动或删除。$/)
      await expect(store.resolveOwnedFilePath(7, 'M'.repeat(43))).rejects.toThrow(/^该音频已不在本机，可能已被移动或删除。$/)
      return lstatSync.mock.calls.length
    } finally {
      lstatSync.mockRestore()
    }
  }

  it('misses at the same synchronous cost however many days the account has', async () => {
    expect(await syncLstatsToMiss(accountWithDays(40))).toBe(await syncLstatsToMiss(accountWithDays(1)))
  })

  it('reads audio removed outside the app as missing instead of a raw file-system error', async () => {
    const fixtures = audioFixtureRoot()
    const store = new AiAudioAssetStore({ outputRoot: accountWithDays(3) })
    const asset = await store.storeLocalFile(7, path.join(fixtures, '8月14日.wav'))
    await expect(store.readOwned(7, asset.assetId)).resolves.toMatchObject({ asset: { mimeType: 'audio/wav' } })
    fs.rmSync(await store.resolveOwnedFilePath(7, asset.assetId))

    await expect(store.readOwned(7, asset.assetId)).rejects.toThrow(/^该音频已不在本机，可能已被移动或删除。$/)
    await expect(store.resolveOwnedFilePath(7, asset.assetId)).rejects.toThrow(/^该音频已不在本机，可能已被移动或删除。$/)
  })

  // 删到回收站、在文件夹中显示、导入画布项目都只拿这条路径交给系统，没有再读一遍的那道核对。
  it('does not hand out a path that really leads somewhere else, like the video store', async () => {
    const fixtures = audioFixtureRoot()
    const store = new AiAudioAssetStore({ outputRoot: accountWithDays(1) })
    const asset = await store.storeLocalFile(7, path.join(fixtures, '8月14日.wav'))
    const filePath = await store.resolveOwnedFilePath(7, asset.assetId)
    const elsewhere = path.join(path.dirname(path.dirname(filePath)), 'elsewhere.wav')
    const realpath = fs.promises.realpath
    const redirected = vi.spyOn(fs.promises, 'realpath').mockImplementation(async (target, options) => (
      target === filePath ? elsewhere : realpath(target, options)
    ))
    try {
      await expect(store.resolveOwnedFilePath(7, asset.assetId)).rejects.toThrow('AI 音频资产不能经过符号链接或目录联接')
    } finally {
      redirected.mockRestore()
    }
  })

  it('reads audio that vanished right before its real location was checked as missing', async () => {
    const fixtures = audioFixtureRoot()
    const store = new AiAudioAssetStore({ outputRoot: accountWithDays(1) })
    const asset = await store.storeLocalFile(7, path.join(fixtures, '8月14日.wav'))
    const filePath = await store.resolveOwnedFilePath(7, asset.assetId)
    const realpath = fs.promises.realpath
    const vanished = vi.spyOn(fs.promises, 'realpath').mockImplementation(async (target, options) => {
      if (target !== filePath) return realpath(target, options)
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    })
    try {
      await expect(store.resolveOwnedFilePath(7, asset.assetId)).rejects.toThrow(/^该音频已不在本机，可能已被移动或删除。$/)
    } finally {
      vanished.mockRestore()
    }
  })
})

describe('AiAudioAssetStore on a relocated documents folder', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  it('imports, reads back and removes audio after 文档 was moved to another disk', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-relocated-')))
    roots.push(root)
    const { home, documents } = relocatedDocuments(root)
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    const sourcePath = path.join(documents, '音频素材.mp3')
    fs.writeFileSync(sourcePath, mp3())
    const outputRoot = path.join(documents, 'XingmangAI')

    const stored = await new AiAudioAssetStore({ outputRoot }).storeLocalFile(36, sourcePath)
    const restarted = new AiAudioAssetStore({ outputRoot })

    await expect(restarted.readOwned(36, stored.assetId)).resolves.toMatchObject({ bytes: mp3() })
    await expect(restarted.resolveOwnedFilePath(36, stored.assetId)).resolves.toContain(`xingmang-${stored.assetId}`)
    await restarted.removeOwned(36, stored.assetId)
    await expect(restarted.readOwned(36, stored.assetId)).rejects.toThrow()
  })

  it('keeps refusing the relocated folder while no policy accepts it', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-relocated-')))
    roots.push(root)
    const { documents } = relocatedDocuments(root)
    const sourcePath = path.join(documents, '音频素材.mp3')
    fs.writeFileSync(sourcePath, mp3())
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-audio-output-'))
    roots.push(outputRoot)

    await expect(new AiAudioAssetStore({ outputRoot }).storeLocalFile(36, sourcePath)).rejects.toThrow()
  })
})
