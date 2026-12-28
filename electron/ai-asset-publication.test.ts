import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAssetMetadataStore } from './ai-asset-metadata-store'
import { AiAssetStore, readBoundedOwnedFile } from './ai-asset-store'
import { aiImageKeptInMemoryMessage, aiImageKeptUnsavedMessage, createAiImageService } from './ai-image-service'
import { createAiMediaAssetService } from './ai-media-asset-service'
import { AiUnsavedImageStash } from './ai-unsaved-image-stash'
import { AiVideoAssetStore } from './ai-video-asset-store'

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture(kind: 'image' | 'bytes' | 'stream') {
  const outputRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pub-')))
  roots.push(outputRoot)
  const bytes = kind === 'image'
    ? Buffer.from('89504e470d0a1a0a00000000494844520000000200000003', 'hex')
    : Buffer.from('000000146674797069736f6d0000000069736f6d0000000d6d646174766964656f', 'hex')
  const randomBytes = (size: number) => Buffer.alloc(size, 37)
  const id = randomBytes(32).toString('base64url')
  const directory = path.join(outputRoot, 'user-7', '2026-08-14')
  const name = 'xingmang-' + id + (kind === 'image' ? '.png' : '.mp4')
  const final = path.join(directory, name)
  const temporary = path.join(directory, '.' + name + '.' + randomBytes(16).toString('hex') + '.tmp')
  const publicationDirectory = path.join(outputRoot, 'private')
  const onPublicationRecordUnavailable = vi.fn<(code: string) => void>()
  const options = { outputRoot, publicationDirectory, randomBytes, onPublicationRecordUnavailable, now: () => new Date(2026, 7, 14, 12) }
  const stored = vi.fn(async () => {})
  const received = vi.fn(() => bytes)
  const keepUnsaved = vi.fn(async () => null)
  async function write() {
    const body = received()
    if (kind === 'image') return new AiAssetStore({ ...options, keepUnsaved }).storeBase64(7, body.toString('base64'))
    const videos = new AiVideoAssetStore(options)
    if (kind === 'bytes') return videos.storeMp4(7, body, { taskId: 'fixture' })
    const session = await videos.beginGeneratedWrite(7, 'fixture', stored)
    await session.writeChunk(0, body)
    return session.finish()
  }
  function reopen() {
    return kind === 'image' ? new AiAssetStore(options) : new AiVideoAssetStore(options)
  }
  return { options, bytes, directory, final, temporary, id, write, reopen, stored, received, keepUnsaved, publicationDirectory, onPublicationRecordUnavailable }
}

function refuseRecord(f: ReturnType<typeof fixture>, code: string, step = 'open') {
  const open = fs.promises.open
  const failure = Object.assign(new Error('private error: ' + f.publicationDirectory), { code })
  return vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    const file = String(args[0])
    if (args[1] !== 'wx' || path.dirname(file) !== f.publicationDirectory) return open(...args)
    if (step === 'collision') fs.writeFileSync(file, 'preexisting')
    if (step === 'open' || step === 'collision') throw failure
    const handle = await open(...args)
    if (step === 'write') handle.writeFile = async () => { await handle.write('partial'); throw failure }
    if (step === 'sync') handle.sync = async () => { throw failure }
    if (step === 'identity') handle.stat = async () => { throw failure }
    return handle
  })
}

// Deny deletion only after a real hard link has been created. A permanent,
// non-transient failure leaves the same disk state as exit just after link.
function interrupt(f: ReturnType<typeof fixture>, holdMs?: number) {
  let deadline = 0
  const original = fs.promises.rm
  return vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
    if (file === f.temporary && fs.existsSync(f.final)) {
      if (!deadline) deadline = Date.now() + (holdMs ?? 0)
      if (holdMs === undefined || Date.now() < deadline) {
        throw Object.assign(new Error('locked'), { code: holdMs === undefined ? 'EIO' : 'EBUSY' })
      }
    }
    await original(file, options)
  })
}

function paidFixture(place: 'classic' | 'takeover' | 'memory' = 'classic') {
  const f = fixture('image')
  const root = path.join(f.options.outputRoot, 'stash')
  function openLibrary() {
    const images: AiAssetStore = new AiAssetStore({
      ...f.options, readDiskSpace: async () => null,
      keepUnsaved: (userId, bytes) => stash.keep(userId, bytes),
    })
    const stash = new AiUnsavedImageStash({
      root, target: images, scheduleRetry: () => undefined, maximumDiskBytes: place === 'memory' ? 0 : undefined,
      recovery: place === 'classic' ? undefined : {
        currentUserId: () => 7, capture: () => () => undefined,
        inspect: async () => 'complete', flush: async () => 'complete',
      },
    })
    const library = createAiMediaAssetService({
      images, videos: new AiVideoAssetStore(f.options), metadata: new AiAssetMetadataStore(f.options), trashItem: vi.fn(),
    })
    return { images, stash, library }
  }
  const initial = openLibrary()
  const send = vi.fn(async () => Response.json({ data: [{ b64_json: f.bytes.toString('base64') }] }))
  const model = 'gpt-image-2'
  const service = createAiImageService({
    baseUrl: 'https://example.test', assets: initial.images, fetchImpl: send,
    credentials: { resolveCredential: async group => ({
      group, models: [model], userId: 7, keyCreated: false, apiKey: '', keyId: 1, keyName: 'fixture',
    }) },
  })
  return { f, initial, openLibrary, service, send, model }
}

describe('paid image publication and stash recovery', () => {
  it.each(['EBUSY', 'EIO'])('restores only the original after cleanup fails with %s and the app restarts', async (code) => {
    const { f, openLibrary, service, send, model } = paidFixture()
    const remove = interrupt(f, code === 'EBUSY' ? Infinity : undefined)
    await expect(service.generate(4, { requestId: 'one', group: 'image', model, prompt: '一张图' }))
      .rejects.toThrow(aiImageKeptUnsavedMessage)
    remove.mockRestore()
    const original = fs.lstatSync(f.final, { bigint: true })
    expect(original.nlink).toBe(2n)

    const { images, stash, library } = openLibrary()
    if (code === 'EIO') await images.readOwned(7, f.id)
    await stash.flush(7)
    await stash.flush(7)
    // listOwned folds equal bytes. The actual library counts every distinct id.
    await expect(library.listOwnedPage(7, { mediaType: 'image' })).resolves.toMatchObject({
      total: 1, items: [{ assetId: f.id }],
    })
    await expect(images.listOwnedIndex(7)).resolves.toMatchObject([{ assetId: f.id }])
    await expect(images.readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
    expect(fs.readdirSync(f.directory)).toEqual([path.basename(f.final)])
    expect(fs.lstatSync(f.final, { bigint: true })).toMatchObject({ ino: original.ino, nlink: 1n })
    expect(fs.readdirSync(f.publicationDirectory)).toEqual([])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['stash first', 'read first', 'concurrent'])('reuses the original after an exclusive lock clears (%s)', async (order) => {
    const { f, openLibrary, service, send, model } = paidFixture()
    const remove = interrupt(f)
    const open = fs.promises.open
    const locked = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      if (args[0] === f.final) throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      return open(...args)
    })
    await expect(service.generate(4, { requestId: 'once', group: 'image', model, prompt: '一张图' }))
      .rejects.toThrow(aiImageKeptUnsavedMessage)
    locked.mockRestore()
    remove.mockRestore()
    const original = fs.lstatSync(f.final, { bigint: true })
    expect(original.nlink).toBe(2n)
    const { images, stash, library } = openLibrary()
    if (order === 'read first') await images.readOwned(7, f.id)
    const flush = stash.flush(7)
    if (order === 'concurrent') await images.readOwned(7, f.id)
    await expect(flush).resolves.toBe(1)
    await expect(stash.flush(7)).resolves.toBe(0)
    await expect(library.listOwnedPage(7)).resolves.toMatchObject({ total: 1, items: [{ assetId: f.id }] })
    await expect(library.listOwnedLibrary(7)).resolves.toMatchObject({ total: 1, counts: { image: 1 }, items: [{ assetId: f.id }] })
    await expect(images.listOwnedIndex(7)).resolves.toMatchObject([{ assetId: f.id }])
    await expect(images.readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
    expect(fs.readdirSync(f.directory)).toEqual([path.basename(f.final)])
    expect(fs.lstatSync(f.final, { bigint: true })).toMatchObject({ ino: original.ino, nlink: 1n })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['classic', 'takeover', 'memory'] as const)('counts only the readable copy when the receipt is lost (%s)', async (place) => {
    const { f, initial, openLibrary, service, send, model } = paidFixture(place)
    const remove = fs.promises.rm
    const interrupted = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (file !== f.temporary) return remove(file, options)
      fs.unlinkSync(path.join(f.publicationDirectory, fs.readdirSync(f.publicationDirectory)[0]))
      throw Object.assign(new Error('interrupted'), { code: 'EIO' })
    })
    await expect(service.generate(4, { requestId: 'once', group: 'image', model, prompt: '一张图' }))
      .rejects.toThrow(place === 'memory' ? aiImageKeptInMemoryMessage : aiImageKeptUnsavedMessage)
    interrupted.mockRestore()
    const { stash } = place === 'memory' ? initial : openLibrary()
    await expect(stash.flush(7)).resolves.toBe(1)
    await expect(stash.flush(7)).resolves.toBe(0)
    const { images, library } = openLibrary()
    const page = await library.listOwnedPage(7, { mediaType: 'image' })
    expect(page.items).toHaveLength(1)
    const assetId = page.items[0].assetId
    await expect(images.readOwned(7, assetId)).resolves.toMatchObject({ bytes: f.bytes })
    expect(page.total).toBe(1)
    await expect(images.listOwnedIndex(7)).resolves.toMatchObject([{ assetId }])
    await expect(library.listOwnedLibrary(7)).resolves.toMatchObject({ total: 1, counts: { image: 1 }, items: [{ assetId }] })
    expect(fs.lstatSync(f.temporary).nlink).toBe(2)
    expect(fs.lstatSync(f.final).nlink).toBe(2)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('keeps two deliberate generations even if they return identical bytes', async () => {
    const f = fixture('image')
    const images = new AiAssetStore({ ...f.options, randomBytes: undefined })
    const first = await images.storeBase64(7, f.bytes.toString('base64'))
    const second = await images.storeBase64(7, f.bytes.toString('base64'))
    expect(first.assetId).not.toBe(second.assetId)
    expect(fs.readdirSync(f.directory).sort()).toEqual([first.fileName, second.fileName].sort())
    await expect(images.listOwnedIndex(7)).resolves.toHaveLength(2)
  })

  it('keeps the paid bytes in the stash if the receipt disappears during cleanup', async () => {
    const f = fixture('image')
    const root = path.join(f.options.outputRoot, 'stash')
    const stash = new AiUnsavedImageStash({ root, target: new AiAssetStore(f.options), scheduleRetry: () => undefined })
    const images = new AiAssetStore({ ...f.options, keepUnsaved: (userId, bytes) => stash.keep(userId, bytes) })
    const remove = fs.promises.rm
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (file !== f.temporary) return remove(file, options)
      const [receipt] = fs.readdirSync(f.publicationDirectory)
      fs.unlinkSync(path.join(f.publicationDirectory, receipt))
      throw Object.assign(new Error('interrupted'), { code: 'EIO' })
    })
    await expect(images.storeBase64(7, f.bytes.toString('base64'))).rejects.toThrow()
    await expect(images.readOwned(7, f.id)).rejects.toThrow()
    const directory = path.join(root, 'user-7')
    expect(fs.readdirSync(directory).map(name => fs.readFileSync(path.join(directory, name)))).toEqual([f.bytes])
  })
})

describe.each(['image', 'bytes', 'stream'] as const)('exclusive publication of %s', (kind) => {
  it.each(['ENOSPC', 'EROFS', 'EBUSY'])('saves despite a private record creation failure (%s) and warns once', async (code) => {
    const f = fixture(kind)
    refuseRecord(f, code)
    f.onPublicationRecordUnavailable.mockImplementation(() => { throw new Error('log unavailable') })
    await expect(f.write()).resolves.toMatchObject({ assetId: f.id })
    expect(f.onPublicationRecordUnavailable.mock.calls).toEqual([[code]])
    expect(f.received).toHaveBeenCalledTimes(1)
    expect(f.stored).toHaveBeenCalledTimes(kind === 'stream' ? 1 : 0)
    expect(f.keepUnsaved).not.toHaveBeenCalled()
    expect(fs.lstatSync(f.final).nlink).toBe(1)
    expect(fs.existsSync(f.temporary)).toBe(false)
    await expect(f.reopen().readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
  })

  it('continues if the private record directory cannot be created', async () => {
    const f = fixture(kind)
    const mkdir = fs.mkdirSync
    vi.spyOn(fs, 'mkdirSync').mockImplementation((...args: Parameters<typeof mkdir>) => {
      if (args[0] === f.publicationDirectory) throw Object.assign(new Error('read-only'), { code: 'EROFS', syscall: 'mkdir' })
      return mkdir(...args)
    })
    await expect(f.write()).resolves.toMatchObject({ assetId: f.id })
    expect(f.onPublicationRecordUnavailable.mock.calls).toEqual([['EROFS']])
    expect(fs.existsSync(f.publicationDirectory)).toBe(false)
    await expect(f.reopen().readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
  })

  it.each(['EEXIST', 'ELOOP', 'UNKNOWN'])('keeps refusing a non-write record error (%s)', async (code) => {
    const f = fixture(kind)
    refuseRecord(f, code)
    await expect(f.write()).rejects.toThrow()
    expect(f.onPublicationRecordUnavailable).not.toHaveBeenCalled()
    expect(fs.existsSync(f.final)).toBe(false)
  })

  it.each(['write', 'sync'])('leaves no recoverable record after an interrupted unrecorded publication (%s)', async (step) => {
    const f = fixture(kind)
    const open = refuseRecord(f, 'ENOSPC', step)
    const remove = interrupt(f)
    await expect(f.write()).rejects.toThrow()
    open.mockRestore()
    remove.mockRestore()
    if (kind === 'image') expect(f.keepUnsaved).toHaveBeenCalledTimes(1)
    expect(f.onPublicationRecordUnavailable.mock.calls).toEqual([['ENOSPC']])
    expect(fs.readdirSync(f.publicationDirectory)).toEqual([])
    const before = fs.lstatSync(f.final, { bigint: true })
    expect(before.nlink).toBe(2n)
    await expect(f.reopen().readOwned(7, f.id)).rejects.toThrow()
    expect(fs.lstatSync(f.temporary, { bigint: true })).toMatchObject({ ino: before.ino, nlink: 2n })
    expect(fs.lstatSync(f.final, { bigint: true })).toMatchObject({ ino: before.ino, nlink: 2n })
  })

  it.each(['collision', 'identity'])('never treats a record safety failure as a missing journal (%s)', async (step) => {
    const f = fixture(kind)
    refuseRecord(f, 'EBUSY', step)
    await expect(f.write()).rejects.toThrow()
    expect(f.onPublicationRecordUnavailable).not.toHaveBeenCalled()
    expect(fs.existsSync(f.final)).toBe(false)
    if (step === 'collision') {
      const [record] = fs.readdirSync(f.publicationDirectory)
      expect(fs.readFileSync(path.join(f.publicationDirectory, record), 'utf8')).toBe('preexisting')
    }
  })

  it.each([100, 1000])('keeps the published file during a %d ms sharing violation', async (ms) => {
    const f = fixture(kind)
    const remove = interrupt(f, ms)
    await expect(f.write()).resolves.toMatchObject({ assetId: f.id })
    expect(remove.mock.calls.filter(([name]) => name === f.temporary).length).toBeGreaterThan(1)
    expect(remove.mock.calls.some(([name]) => name === f.final)).toBe(false)
    expect(fs.existsSync(f.temporary)).toBe(false)
    expect(fs.lstatSync(f.final).nlink).toBe(1)
    await expect(f.reopen().readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
    expect(f.received).toHaveBeenCalledTimes(1)
    expect(f.keepUnsaved).not.toHaveBeenCalled()
    expect(f.stored).toHaveBeenCalledTimes(kind === 'stream' ? 1 : 0)
    expect(f.onPublicationRecordUnavailable).not.toHaveBeenCalled()
  })

  it('finishes a proven interrupted link after restart without asking for the payload again', async () => {
    const f = fixture(kind)
    const remove = interrupt(f)
    await expect(f.write()).rejects.toThrow()
    remove.mockRestore()
    const original = fs.lstatSync(f.temporary, { bigint: true })
    expect(original.nlink).toBe(2n)
    expect(fs.lstatSync(f.final, { bigint: true }).ino).toBe(original.ino)
    await expect(readBoundedOwnedFile(f.final, 1024)).rejects.toThrow()
    await expect(f.reopen().readOwned(8, f.id)).rejects.toThrow()
    expect(fs.lstatSync(f.temporary).nlink).toBe(2)
    await expect(f.reopen().readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
    expect(fs.lstatSync(f.final, { bigint: true })).toMatchObject({ ino: original.ino, nlink: 1n })
    expect(fs.existsSync(f.temporary)).toBe(false)
    expect(f.received).toHaveBeenCalledTimes(1)
    expect(f.stored).not.toHaveBeenCalled()
  })

  it('handles an ambiguous cleanup error only when the exact committed file remains', async () => {
    const f = fixture(kind)
    const original = fs.promises.rm
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      await original(file, options)
      if (file === f.temporary) throw Object.assign(new Error('unknown outcome'), { code: 'EIO' })
    })
    await expect(f.write()).resolves.toMatchObject({ assetId: f.id })
    await expect(f.reopen().readOwned(7, f.id)).resolves.toMatchObject({ bytes: f.bytes })
    expect(fs.readdirSync(f.publicationDirectory)).toEqual([])
  })

  it('rechecks the staged name and never removes a replacement during backoff', async () => {
    const f = fixture(kind)
    const original = fs.promises.rm
    let calls = 0
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (file === f.temporary && calls++ === 0) {
        fs.renameSync(f.temporary, f.temporary + '.held')
        fs.writeFileSync(f.temporary, 'replacement')
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      await original(file, options)
    })
    await expect(f.write()).rejects.toThrow()
    expect(calls).toBe(1)
    if (kind === 'image') expect(f.keepUnsaved).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(f.temporary, 'utf8')).toBe('replacement')
    expect(fs.lstatSync(f.final).nlink).toBe(2)
    await expect(f.reopen().readOwned(7, f.id)).rejects.toThrow()
  })

  it.each(['missing', 'different owner', 'digest', 'replacement', 'third link', 'swapped pair'])(
    'refuses to finish with invalid evidence (%s)', async (reason) => {
      const f = fixture(kind)
      const remove = interrupt(f)
      await expect(f.write()).rejects.toThrow()
      remove.mockRestore()
      const records = fs.readdirSync(f.publicationDirectory)
      expect(records).toHaveLength(1)
      const record = path.join(f.publicationDirectory, records[0])
      const copy = fs.readFileSync(record, 'utf8')
      if (reason === 'missing') fs.renameSync(record, path.join(f.directory, records[0]))
      if (reason === 'different owner') fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(copy), userId: 8 }))
      if (reason === 'digest') fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(copy), digest: '0'.repeat(64) }))
      if (reason === 'replacement') {
        fs.renameSync(record, record + '.original')
        fs.writeFileSync(record, copy)
      }
      if (reason === 'third link') fs.linkSync(f.final, f.final + '.extra')
      if (reason === 'swapped pair') {
        fs.renameSync(f.final, f.final + '.original')
        fs.renameSync(f.temporary, f.temporary + '.original')
        fs.writeFileSync(f.temporary, f.bytes)
        fs.linkSync(f.temporary, f.final)
      }
      await expect(f.reopen().readOwned(7, f.id)).rejects.toThrow()
      expect(fs.lstatSync(f.temporary).nlink).toBe(reason === 'third link' ? 3 : 2)
      expect(fs.readFileSync(f.final)).toEqual(f.bytes)
    },
  )

  it('refuses extra links even on a cached path and never reuses a completed record', async () => {
    const f = fixture(kind)
    await f.write()
    const store = f.reopen()
    await store.readOwned(7, f.id)
    expect(fs.readdirSync(f.publicationDirectory)).toEqual([])
    fs.linkSync(f.final, f.temporary)
    await expect(store.readOwned(7, f.id)).rejects.toThrow()
    await expect(store.resolveOwnedFilePath(7, f.id)).rejects.toThrow()
    expect(fs.lstatSync(f.temporary).nlink).toBe(2)
  })

  it('never claims or deletes matching names or bytes without a publication record, including wx collisions', async () => {
    const f = fixture(kind)
    fs.mkdirSync(f.directory, { recursive: true })
    fs.writeFileSync(f.temporary, f.bytes)
    fs.linkSync(f.temporary, f.final)
    await expect(f.reopen().readOwned(7, f.id)).rejects.toThrow()
    await expect(f.write()).rejects.toThrow()
    expect(fs.lstatSync(f.temporary).nlink).toBe(2)
    expect(fs.lstatSync(f.final).nlink).toBe(2)
    expect(fs.readFileSync(f.final)).toEqual(f.bytes)
  })

  it('keeps an unrelated existing destination and removes only the new private temp', async () => {
    const f = fixture(kind)
    fs.mkdirSync(f.directory, { recursive: true })
    fs.writeFileSync(f.final, 'unrelated')
    await expect(f.write()).rejects.toThrow('冲突')
    expect(fs.readFileSync(f.final, 'utf8')).toBe('unrelated')
    expect(fs.existsSync(f.temporary)).toBe(false)
  })
})
