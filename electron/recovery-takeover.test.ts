import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { mediaRootTooDeep } from './media-root-setup'
import { createAiVideoService } from './ai-video-service'
import { AiVideoTaskStore } from './ai-video-task-store'
import { accountRealms } from './realm-account'
import { resolveRealmDataRoots } from './realm-data-roots'
import * as recoveryFiles from './recovery-files'
import { recoveryHomeCases, withRecoveryHome } from './recovery-home.test-support'
import { createRecoveryInbox } from './recovery-inbox'
import { tryRecoveryLock } from './recovery-lock'
import { createStoredClipProbe } from './recovery-stored-clips'
import { recoveryVideoId } from './recovery-video-id'
import { inspectRecoveredWorks } from './vault-recovered'

const now = '2026-12-21T00:00:00.000Z'
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const oldClip = 'a'.repeat(43)
const folders: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
})

function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

function task(id: string, extra: object = {}) {
  return { version: 2, userId: 7, taskId: id, group: '视频', model: 'model', requestId: 'request-' + id, createdAt: now, prompt: '海浪', ...extra }
}

/** Every file below a directory with its bytes, to prove that nothing old moved or changed. */
function tree(directory: string): Record<string, string> {
  if (!fs.existsSync(directory)) return {}
  const entries = fs.readdirSync(directory, { recursive: true, withFileTypes: true })
  return Object.fromEntries(entries.map((entry) => {
    const file = path.join(entry.parentPath, entry.name)
    return [path.relative(directory, file), entry.isFile() ? hash(fs.readFileSync(file)) : 'directory']
  }))
}

interface FixtureOptions {
  siteId?: 'solov' | 'solov-api'
  base?: string
  userData?: string
}

function fixture(options: FixtureOptions = {}) {
  const siteId = options.siteId ?? 'solov'
  const base = options.base ?? fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-takeover-'))
  if (!options.base) folders.push(base)
  const userData = options.userData ?? path.join(base, 'app')
  fs.mkdirSync(userData, { recursive: true })
  const real = fs.realpathSync.native(userData)
  const realmId = siteId === 'solov' ? 'xm-account' : 'api-account'
  const old = resolveRealmDataRoots(real, realmId).rootDirectory
  const chatFile = path.join(old, 'chat-video-tasks', 'user-7', 'video-tasks.json')
  const canvasFile = path.join(old, 'canvas-video-tasks', 'user-7', 'video-tasks.json')
  const image = path.join(old, 'ai-unsaved-images', 'user-7', hash(png) + '.png')
  const realm = path.join(real, 'recovery-inbox', 'v1', realmId)
  const inbox = path.join(realm, 'user-7')
  const library = path.join(base, 'works')
  const custom = path.join(base, '星芒AI素材')
  let revision = 1
  const identities = createActiveIdentityReader({ siteId, realmId, accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => revision,
    getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
  })
  const legacy = vi.fn(async () => path.join(base, 'legacy.mp4'))
  const hasClassicWork = vi.fn(() => false)
  const shared = {
    userData, identities, assertReady() {}, resolveLegacyVideo: legacy,
    media: { localVolumes: async () => [path.parse(base).root], excludedRoots: [library] },
  }
  const manager = createRecoveryInbox({
    ...shared,
    takeover: { hasClassicWork, hasActiveGeneration: () => false, mayAlreadyBeStored: createStoredClipProbe({ libraryRoots: async () => [library] }) },
  })
  /** Exactly how 0.2.28 builds it: no takeover option. */
  const classicManager = () => createRecoveryInbox(shared)
  const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/content')
    ? new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
    : Response.json({ id: String(input).split('/').at(-1), status: 'completed' }))
  function service(source: 'chat-video' | 'canvas-video' = 'chat-video', inboxFor = manager) {
    const directory = path.join(old, source + '-tasks')
    const forbidden = async (): Promise<never> => { throw new Error('unexpected classic operation') }
    return createAiVideoService({
      baseUrl: 'https://relay.example.test', credentials: { resolveCredential: forbidden }, fetchImpl,
      readRecoveryKey: async () => 'cached', tasks: new AiVideoTaskStore({ rootDirectory: directory }),
      assets: { storeMp4: forbidden, readImageDataUri: forbidden, prepareProject: forbidden },
      recovery: { inbox: inboxFor, source, afterTakeoverDirectory: directory + '-after-takeover', generationEnabled: siteId === 'solov' },
    })
  }
  const records = async () => [...(await manager.snapshot(manager.capture(7)))!.index.byId.values()]
  return {
    base, userData, old, chatFile, canvasFile, image, realm, inbox, library, custom, legacy, hasClassicWork, manager,
    classicManager, fetchImpl, service, records, relogin: () => { revision += 2 },
  }
}

function seedEverything(f: ReturnType<typeof fixture>) {
  const projectId = randomUUID()
  save(f.chatFile, {
    version: 2, userId: 7, tasks: [task('waiting')],
    finished: [{ requestId: 'request-done', taskId: 'done', assetId: oldClip, finishedAt: now }],
    unconfirmed: [{ requestId: 'unknown', submittedAt: now }],
  })
  save(f.canvasFile, { version: 2, userId: 7, tasks: [task('canvas', { projectId })] })
  save(f.image, png)
  save(path.join(f.base, 'legacy.mp4'), mp4)
  return projectId
}

describe('1.0 takeover of an existing account', () => {
  it('opens only delivered media from the active account without changing any original or fetching again', async () => {
    const f = fixture()
    seedEverything(f)
    const { siteId, origin } = accountRealms['xm-account']
    const context = {
      identity: { siteId, realmId: 'xm-account', userId: '7', sessionRevision: 1, accountOrigin: origin },
      userData: f.userData, legacyOutputRoot: f.library, assertCurrent() {},
    }
    const list = () => inspectRecoveredWorks(context, f.manager.capture)
    expect(await list()).toEqual([])
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    expect(await list()).toEqual([])
    await f.service().resumeUser(7)
    await f.service('canvas-video').resumeUser(7)
    await f.manager.images.flush(7)
    const before = tree(f.base)
    const calls = f.fetchImpl.mock.calls.length
    const found = await list()
    expect(found.map(row => row.kind).sort()).toEqual(['image', 'video', 'video'])
    for (const row of found) {
      if (!('readRecovered' in row)) throw new Error('missing selection')
      const asset = await row.readRecovered(context)
      expect(asset.bytes).toEqual(row.kind === 'image' ? png : mp4)
      expect(asset.extension).toBe(row.kind === 'image' ? 'png' : 'mp4')
    }
    expect(tree(f.base)).toEqual(before)
    expect(f.fetchImpl).toHaveBeenCalledTimes(calls)
    const video = found.find(row => row.kind === 'video')
    if (!video || !('readRecovered' in video)) throw new Error('missing clip')
    const file = path.join(f.custom, 'xm-account', 'user-7', 'recovered', 'v1', video.id, 'asset.mp4')
    const altered = Buffer.from(mp4)
    altered[altered.length - 1] = 1
    fs.writeFileSync(file, altered)
    await expect(video.readRecovered(context)).rejects.toThrow()
    fs.writeFileSync(file, mp4)
    const other = fixture({ siteId: 'solov-api', base: f.base })
    expect(await inspectRecoveredWorks(context, other.manager.capture)).toEqual([])
    f.relogin()
    await expect(video.readRecovered(context)).rejects.toThrow()
    expect(await list()).toHaveLength(3)
    expect(f.fetchImpl).toHaveBeenCalledTimes(calls)
  })

  it('only signals new deliveries for this login, including both sources of video', async () => {
    const f = fixture()
    seedEverything(f)
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    const delivered = vi.fn()
    const stop = f.manager.onDelivered(7, delivered)
    await f.service().resumeUser(7)
    await f.service('canvas-video').resumeUser(7)
    await f.manager.images.flush(7)
    await f.manager.images.flush(7)
    await f.service().resumeUser(7)
    const expected = (await f.records()).filter(r => r.phase === 'delivered' && r.asset.origin === 'media')
    expect(expected).toHaveLength(3)
    expect(delivered.mock.calls.map(([id]) => id).sort()).toEqual(expected.map(r => r.deliveryId).sort())
    f.relogin()
    save(f.chatFile, { version: 2, userId: 7, tasks: [task('next')] })
    await f.manager.takeOver(7)
    await f.service().resumeUser(7)
    expect((await f.records()).find(r => r.taskId === 'next')?.phase).toBe('delivered')
    expect(delivered).toHaveBeenCalledTimes(3)
    stop()
  })

  it.each(['video', 'image'] as const)('finishes the interrupted first %s receipt only with independent evidence', async kind => {
    const f = fixture()
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    const original = kind === 'image' ? f.image : f.chatFile
    const before = kind === 'image' ? png : Buffer.from(JSON.stringify({ version: 2, userId: 7, tasks: [task('waiting')] }))
    save(original, before)
    const unlink = fs.unlinkSync
    let staged = ''
    const fault = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (String(file).includes(path.sep + 'records' + path.sep) && String(file).endsWith('.tmp')) {
        staged = String(file)
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      unlink(file)
    })
    await expect(f.manager.takeOver(7)).rejects.toThrow()
    fault.mockRestore()
    const bytes = fs.readFileSync(staged)
    const { deliveryId } = JSON.parse(bytes.toString())
    const final = path.join(path.dirname(staged), deliveryId + '.json')
    expect(fs.lstatSync(final).nlink).toBe(2)
    f.relogin()
    const reopened = fixture({ base: f.base })
    fs.unlinkSync(original)
    await expect(reopened.manager.takeOver(7)).rejects.toThrow()
    save(original, kind === 'image' ? Buffer.concat([png, Buffer.from([1])]) :
      { version: 2, userId: 7, tasks: [task('waiting', { requestId: 'different' })] })
    await expect(reopened.manager.takeOver(7)).rejects.toThrow()
    expect(fs.readFileSync(staged)).toEqual(bytes)
    expect(fs.lstatSync(final).nlink).toBe(2)
    save(original, before)
    await expect(reopened.manager.takeOver(7)).resolves.toMatchObject({ created: false, mediaRoot: 'ready' })
    expect(fs.existsSync(staged)).toBe(false)
    expect(fs.lstatSync(final).nlink).toBe(1)
    expect(fs.readFileSync(final)).toEqual(bytes)
    if (kind === 'image') {
      expect(await reopened.manager.images.flush(7)).toBe('complete')
      expect(await reopened.manager.images.flush(7)).toBe('complete')
      expect(reopened.fetchImpl).not.toHaveBeenCalled()
    } else {
      const service = reopened.service()
      const video = await service.resumeVideoTask(1, 7, 'waiting')
      await expect(service.resumeVideoTask(2, 7, 'waiting')).resolves.toMatchObject({ assetId: video.assetId })
      expect(reopened.fetchImpl).toHaveBeenCalledTimes(2)
    }
    expect(await reopened.records()).toMatchObject([{ deliveryId, phase: 'delivered' }])
  })

  it.each(['recovered', 'objects'])('retains a prepared image after a commit interrupted in %s', async stage => {
    const f = fixture()
    save(f.image, png)
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    const unlink = fs.unlinkSync
    let leftover = ''
    const fault = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (!leftover && String(file).includes(path.sep + stage + path.sep)) {
        leftover = String(file)
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      unlink(file)
    })
    expect(await f.manager.images.flush(7)).toBe('review')
    fault.mockRestore()
    expect(fs.lstatSync(leftover).nlink).toBe(2)
    expect(await f.manager.images.flush(7)).toBe('complete')
    expect(fs.existsSync(leftover)).toBe(false)
    const [record] = await f.records()
    expect(record).toMatchObject({ phase: 'delivered', asset: { sha256: hash(png) } })
    expect(await f.manager.images.flush(7)).toBe('complete')
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('registers every unfinished item once and leaves the old files as they were', async () => {
    const f = fixture()
    const projectId = seedEverything(f)
    const before = tree(path.dirname(path.dirname(f.chatFile)))
    const [first, second] = await Promise.allSettled([f.manager.takeOver(7), f.manager.takeOver(7)])
    expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected'])
    expect(await f.manager.takeOver(7)).toEqual({ created: false, waiting: 3, needsReview: 1, mediaRoot: 'missing' })
    const records = await f.records()
    expect(records).toHaveLength(5)
    expect(records.find((r) => r.taskId === 'waiting')).toMatchObject({ phase: 'pending', reason: null, source: 'chat-video' })
    expect(records.find((r) => r.taskId === 'canvas')).toMatchObject({ phase: 'pending', reason: null, projectId })
    expect(records.find((r) => r.taskId === 'done')).toMatchObject({ phase: 'delivered', asset: { origin: 'legacy', assetId: oldClip } })
    expect(records.find((r) => r.requestId === 'unknown')).toMatchObject({ phase: 'pending', reason: 'unconfirmed' })
    expect(records.find((r) => r.source === 'stashed-image')).toMatchObject({ phase: 'pending', imageSha256: hash(png) })
    expect(tree(path.dirname(path.dirname(f.chatFile)))).toEqual(before)
    expect(fs.readdirSync(f.realm).filter((name) => name.endsWith('.takeover'))).toEqual([])
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('takes over an account with no unfinished work', async () => {
    const f = fixture()
    expect(await f.manager.takeOver(7)).toEqual({ created: true, waiting: 0, needsReview: 0, mediaRoot: 'missing' })
    f.relogin()
    expect(await f.manager.takeOver(7)).toMatchObject({ created: false })
  })

  it('fetches the old work once a folder is chosen, and 0.2.28 opens the same results without another request', async () => {
    const f = fixture()
    const projectId = seedEverything(f)
    await f.manager.takeOver(7)
    // Before a folder is chosen nothing is downloaded and nothing is lost.
    await expect(f.service().resumeVideoTask(1, 7, 'waiting')).rejects.toThrow(/待核对/)
    expect(f.fetchImpl).not.toHaveBeenCalled()
    await f.manager.chooseFirstRoot(7, f.custom)
    expect(await f.manager.takeOver(7)).toMatchObject({ created: false, mediaRoot: 'ready' })
    const clip = await f.service().resumeVideoTask(1, 7, 'waiting')
    const canvasClip = await f.service('canvas-video').resumeVideoTask(1, 7, 'canvas', projectId)
    expect(await f.manager.images.flush(7)).toBe('complete')
    expect(f.fetchImpl).toHaveBeenCalledTimes(4)

    const classic = f.classicManager()
    expect(await f.service('chat-video', classic).resumeVideoTask(2, 7, 'waiting')).toMatchObject({ assetId: clip.assetId })
    expect(await f.service('canvas-video', classic).resumeVideoTask(2, 7, 'canvas', projectId)).toMatchObject({ assetId: canvasClip.assetId })
    expect(await f.service('chat-video', classic).resumeRequest(2, 7, 'request-done')).toMatchObject({ assetId: oldClip })
    expect(await classic.images.flush(7)).toBe('complete')
    await expect(f.service('chat-video', classic).resumeRequest(2, 7, 'unknown')).rejects.toThrow(/待核对/)

    f.relogin()
    expect(await f.manager.takeOver(7)).toEqual({ created: false, waiting: 0, needsReview: 1, mediaRoot: 'ready' })
    expect(await f.records()).toHaveLength(5)
    expect(f.fetchImpl).toHaveBeenCalledTimes(4)
    for (const [, init] of f.fetchImpl.mock.calls) expect(init?.method).toBe('GET')
  })

  it('lets 0.2.28 finish work that 1.0 registered but had not fetched yet', async () => {
    const f = fixture()
    save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    const classic = f.classicManager()
    const clip = await f.service('chat-video', classic).resumeRequest(1, 7, 'request-waiting')
    const [record] = await f.records()
    expect(clip?.assetId).toBe(recoveryVideoId(record.deliveryId))
    expect(record).toMatchObject({ phase: 'delivered', asset: { origin: 'media' } })
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each(recoveryHomeCases)('is recognised by both versions when the profile moved (%s)', async (kind) => {
    await withRecoveryHome(kind, async ({ userData, realUserData }) => {
      const f = fixture({ userData })
      save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true, waiting: 1 })
      expect(fs.existsSync(path.join(realUserData, 'recovery-inbox', 'v1', 'xm-account', 'user-7', 'state.json'))).toBe(true)
      await f.manager.chooseFirstRoot(7, f.custom)
      const classic = f.classicManager()
      expect(classic.capture(7).isClassic()).toBe(false)
      expect(await f.service('chat-video', classic).resumeVideoTask(1, 7, 'waiting')).toMatchObject({ taskId: 'waiting' })
    })
  })

  it('keeps the same numbered user on the other site untouched', async () => {
    const f = fixture()
    const other = fixture({ siteId: 'solov-api', base: f.base })
    save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
    save(other.chatFile, { version: 2, userId: 7, tasks: [task('theirs')] })
    await f.manager.takeOver(7)
    expect(other.manager.capture(7).isClassic()).toBe(true)
    await other.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    await other.manager.chooseFirstRoot(7, f.custom)
    expect((await f.records()).map((r) => r.taskId)).toEqual(['waiting'])
    expect((await other.records()).map((r) => r.taskId)).toEqual(['theirs'])
    expect(fs.readdirSync(f.custom).sort()).toEqual(['.xingmang-media-root.json', 'api-account', 'xm-account'])
  })

  describe('interruptions leave the old version in charge', () => {
    it.each(['receipt', 'state', 'switch'] as const)('stops at the %s write and succeeds on the next try', async (step) => {
      const f = fixture()
      seedEverything(f)
      const before = tree(path.dirname(path.dirname(f.chatFile)))
      const full = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      if (step === 'switch') {
        vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementationOnce(() => { throw full })
      } else {
        const write = recoveryFiles.writeRecoveryJson
        let calls = 0
        vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
          if (step === 'state' ? path.basename(file) === 'state.json' : ++calls === 3) throw full
          return write(file, ...rest)
        })
      }
      await expect(f.manager.takeOver(7)).rejects.toThrow('disk full')
      vi.restoreAllMocks()
      expect(f.manager.capture(7).isClassic()).toBe(true)
      expect(f.classicManager().capture(7).isClassic()).toBe(true)
      expect(fs.existsSync(f.inbox)).toBe(false)
      expect(tree(path.dirname(path.dirname(f.chatFile)))).toEqual(before)
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true, waiting: 3, needsReview: 1 })
    })

    it('discards what a power cut left behind, but never another account\'s', async () => {
      const f = fixture()
      const stale = path.join(f.realm, '.user-7.' + randomUUID() + '.takeover')
      const neighbour = path.join(f.realm, '.user-71.' + randomUUID() + '.takeover')
      save(path.join(stale, 'records', 'ab', 'half.json'), 'x')
      save(path.join(neighbour, 'records', 'keep.json'), 'x')
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true })
      expect(fs.existsSync(stale)).toBe(false)
      expect(fs.existsSync(path.join(neighbour, 'records', 'keep.json'))).toBe(true)
    })

    it('waits for running classic work, including work that starts during the inventory', async () => {
      const f = fixture()
      f.hasClassicWork.mockReturnValue(true)
      await expect(f.manager.takeOver(7)).rejects.toThrow(/正在找回/)
      f.hasClassicWork.mockReset().mockReturnValueOnce(false).mockReturnValue(true)
      await expect(f.manager.takeOver(7)).rejects.toThrow(/正在找回/)
      expect(f.manager.capture(7).isClassic()).toBe(true)
      f.hasClassicWork.mockReturnValue(false)
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true })
    })

    it('does not switch over when an old table changed after it was read', async () => {
      const f = fixture()
      save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
      const write = recoveryFiles.writeRecoveryJson
      vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
        if (path.basename(file) === 'state.json') save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting'), task('late')] })
        return write(file, ...rest)
      })
      await expect(f.manager.takeOver(7)).rejects.toThrow(/正在找回/)
      vi.restoreAllMocks()
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true, waiting: 2 })
    })

    it('does not switch over for an account that changed meanwhile', async () => {
      const f = fixture()
      const write = recoveryFiles.writeRecoveryJson
      vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
        await write(file, ...rest)
        f.relogin()
      })
      await expect(f.manager.takeOver(7)).rejects.toThrow()
      expect(fs.existsSync(f.inbox)).toBe(false)
    })

    it('lets only one process prepare the switch', async () => {
      const f = fixture()
      fs.mkdirSync(f.realm, { recursive: true })
      const release = tryRecoveryLock(path.join(f.realm, '.user-7.takeover.lock'))
      await expect(f.manager.takeOver(7)).rejects.toThrow(/正在找回/)
      release?.()
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true })
    })

    it('takes over what it can when one old table or a stray file cannot be read', async () => {
      const f = fixture()
      const projectId = seedEverything(f)
      const readable = fs.readFileSync(f.chatFile)
      save(f.chatFile, Buffer.from('{"version":2,'))
      const stray = path.join(path.dirname(f.image), 'desktop.ini')
      save(stray, Buffer.from('x'))
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true, waiting: 2, needsReview: 1 })
      expect((await f.records()).find((r) => r.taskId === 'canvas')).toMatchObject({ projectId, reason: null })
      expect(fs.readFileSync(f.chatFile, 'utf8')).toBe('{"version":2,')
      expect(fs.existsSync(stray)).toBe(true)
      // The request may be one that the unreadable table lists as paid.
      await expect(f.service().generate(1, { ...task('x'), expectedUserId: 7, prompt: '海浪', seconds: '5', requestId: 'anything' })).rejects.toThrow(/待核对/)
      expect(f.fetchImpl).not.toHaveBeenCalled()
      save(f.chatFile, readable)
      expect(await f.manager.takeOver(7)).toMatchObject({ created: false, waiting: 3, needsReview: 1 })
    })

    it('does not report clips that were delivered once and deleted since as unknown', async () => {
      const f = fixture()
      const finished = (id: string) => ({ requestId: 'request-' + id, taskId: id, assetId: oldClip, finishedAt: now })
      save(f.chatFile, { version: 2, userId: 7, tasks: [], finished: [finished('deleted')] })
      save(f.canvasFile, { version: 2, userId: 7, tasks: [], finished: [finished('shot')] })
      expect(await f.manager.takeOver(7)).toMatchObject({ waiting: 0, needsReview: 0 })
      expect((await f.records()).map((r) => r.reason)).toEqual(['unavailable', 'unavailable'])
    })

    it('never treats a folder table without an inbox as a new account', async () => {
      const f = fixture()
      fs.mkdirSync(path.join(f.userData, 'media-roots', 'v1', 'xm-account', 'user-7'), { recursive: true })
      await expect(f.manager.takeOver(7)).rejects.toThrow(/待核对/)
      expect(fs.existsSync(f.inbox)).toBe(false)
    })
  })

  it('continues an inventory that an older build left half done, keeping its paid tasks fetchable', async () => {
    const f = fixture()
    save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
    fs.mkdirSync(path.join(f.inbox, 'records'), { recursive: true })
    save(path.join(f.inbox, 'state.json'), { version: 1, siteId: 'solov', userId: '7', revision: 1, updatedAt: now, phase: 'scanning' })
    expect(await f.manager.takeOver(7)).toEqual({ created: false, waiting: 1, needsReview: 0, mediaRoot: 'missing' })
    expect(JSON.parse(fs.readFileSync(path.join(f.inbox, 'state.json'), 'utf8'))).toMatchObject({ phase: 'active', revision: 2 })
  })

  describe('a clip that was saved but never listed', () => {
    const clipId = 'b'.repeat(43)
    function unlisted(f: ReturnType<typeof fixture>, origin?: object, listed = false) {
      save(f.chatFile, {
        version: 2, userId: 7, tasks: [task('waiting')],
        finished: listed ? [{ requestId: 'other', taskId: 'other', assetId: clipId, finishedAt: now }] : [],
      })
      save(path.join(f.library, 'user-7', '2026-12-21', 'xingmang-' + clipId + '.mp4'), mp4)
      save(path.join(f.library, 'user-7', 'asset-metadata.json'), {
        version: 4, userId: 7, items: origin ? [{ assetId: clipId, updatedAt: now, ...origin }] : [],
      })
      save(path.join(f.base, 'legacy.mp4'), mp4)
    }

    it.each([
      ['the same prompt', { source: 'generated', prompt: '海浪' }, false, 1],
      ['no note yet', undefined, false, 1],
      ['another prompt', { source: 'generated', prompt: '森林' }, false, 0],
      ['an imported file', { source: 'imported' }, false, 0],
      ['a listed clip', { source: 'generated', prompt: '海浪' }, true, 0],
    ] as const)('handles %s', async (_name, origin, listed, needsReview) => {
      const f = fixture()
      unlisted(f, origin, listed)
      expect(await f.manager.takeOver(7)).toMatchObject({ created: true, waiting: 1 - needsReview, needsReview })
    })

    it('still fetches the paid clip when the old library cannot be read', async () => {
      const f = fixture()
      unlisted(f)
      save(path.join(f.library, 'user-7', 'asset-metadata.json'), Buffer.from('{'))
      expect(await f.manager.takeOver(7)).toMatchObject({ waiting: 1, needsReview: 0 })
    })
  })

  describe('after going back to a version that ignores the inbox', () => {
    it('picks up work that version left unfinished', async () => {
      const f = fixture()
      await f.manager.takeOver(7)
      save(f.chatFile, { version: 2, userId: 7, tasks: [task('later')], unconfirmed: [{ requestId: 'unclear', submittedAt: now }] })
      save(f.image, png)
      f.relogin()
      expect(await f.manager.takeOver(7)).toMatchObject({ created: false, waiting: 2, needsReview: 1 })
      expect(await f.manager.takeOver(7)).toMatchObject({ waiting: 2, needsReview: 1 })
      expect(await f.records()).toHaveLength(3)
    })

    it('uses the clip that version already collected instead of fetching it again', async () => {
      const f = fixture()
      save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
      await f.manager.takeOver(7)
      const [before] = await f.records()
      save(f.chatFile, {
        version: 2, userId: 7, tasks: [],
        finished: [{ requestId: 'request-waiting', taskId: 'waiting', assetId: oldClip, finishedAt: now }],
      })
      save(path.join(f.base, 'legacy.mp4'), mp4)
      const [after] = await f.records()
      expect(after).toMatchObject({ deliveryId: before.deliveryId, revision: 2, phase: 'delivered', asset: { origin: 'legacy', assetId: oldClip } })
      const classic = f.classicManager()
      expect(await f.service('chat-video', classic).resumeRequest(1, 7, 'request-waiting')).toMatchObject({ assetId: oldClip })
      expect(f.fetchImpl).not.toHaveBeenCalled()
    })

    it('keeps a second order under a reused request id for review without blocking the account', async () => {
      const f = fixture()
      save(f.chatFile, { version: 2, userId: 7, tasks: [task('first')] })
      await f.manager.takeOver(7)
      save(f.chatFile, { version: 2, userId: 7, tasks: [task('second', { requestId: 'request-first' }), task('third')] })
      expect(await f.manager.takeOver(7)).toMatchObject({ waiting: 2, needsReview: 1 })
      const second = (await f.records()).find((r) => r.taskId === 'second')
      expect(second).toMatchObject({ requestId: null, reason: 'conflict' })
      // 0.2.28 must still be able to parse and use the whole inbox.
      expect((await f.classicManager().snapshot(f.classicManager().capture(7)))?.index.byId.size).toBe(3)
    })
  })
})

describe('first media folder', () => {
  async function ready() {
    const f = fixture()
    await f.manager.takeOver(7)
    return f
  }

  it('refuses a folder before the account is taken over', async () => {
    const f = fixture()
    await expect(f.manager.chooseFirstRoot(7, f.custom)).rejects.toThrow()
    expect(fs.existsSync(f.custom)).toBe(false)
  })

  it('refuses a folder too deep to hold a work, before creating anything', async () => {
    const f = await ready()
    const deep = path.join(f.base, ...Array.from({ length: 12 }, () => 'x'.repeat(60)))
    await expect(f.manager.chooseFirstRoot(7, deep)).rejects.toThrow('这个位置太深，请选短一点的。')
    expect(fs.existsSync(path.join(f.base, 'x'.repeat(60)))).toBe(false)
    expect(mediaRootTooDeep('D:\\' + 'x'.repeat(132), 'win32')).toBe(false)
    expect(mediaRootTooDeep('D:\\' + 'x'.repeat(133), 'win32')).toBe(true)
  })

  it('accepts an empty folder that a file manager has looked at', async () => {
    const f = await ready()
    save(path.join(f.custom, '.DS_Store'), Buffer.from('x'))
    save(path.join(f.custom, 'desktop.ini'), Buffer.from('x'))
    await f.manager.chooseFirstRoot(7, f.custom)
    expect(await f.manager.takeOver(7)).toMatchObject({ mediaRoot: 'ready' })
    await expect(f.manager.chooseFirstRoot(7, path.join(f.base, 'another'))).rejects.toThrow('已经设置过')
    expect(fs.existsSync(path.join(f.base, 'another'))).toBe(false)
  })

  it.each(['files', 'folder', 'app data', 'old works', 'above app data', 'bad marker', 'account folder name', 'relative'] as const)(
    'writes nothing into an unsuitable folder: %s', async (problem) => {
      const f = await ready()
      let target = f.custom
      if (problem === 'files') save(path.join(f.custom, '合同.docx'), Buffer.from('x'))
      if (problem === 'folder') fs.mkdirSync(path.join(f.custom, '照片'), { recursive: true })
      if (problem === 'app data') target = path.join(f.userData, 'media')
      if (problem === 'old works') target = path.join(f.library, 'new')
      if (problem === 'above app data') target = f.base
      if (problem === 'bad marker') save(path.join(f.custom, '.xingmang-media-root.json'), { version: 1, rootId: 'x' })
      if (problem === 'account folder name') target = path.join(f.base, 'xm-account')
      if (problem === 'relative') target = 'media'
      const before = tree(f.base)
      await expect(f.manager.chooseFirstRoot(7, target)).rejects.toThrow()
      const after = tree(f.base)
      for (const name of Object.keys(after)) if (name.endsWith('.lock')) delete after[name]
      expect(after).toEqual(Object.fromEntries(Object.entries(before).filter(([name]) => !name.endsWith('.lock'))))
      expect(await f.manager.takeOver(7)).toMatchObject({ mediaRoot: 'missing' })
    })

  it('refuses a folder on a disk that is not built in', async () => {
    const f = await ready()
    const elsewhere = createRecoveryInbox({
      userData: f.userData, assertReady() {}, resolveLegacyVideo: f.legacy, media: { localVolumes: async () => [] },
      identities: createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test' }, {
        getSessionRevision: () => 1, getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
      }),
      takeover: { hasClassicWork: () => false, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false },
    })
    await expect(elsewhere.chooseFirstRoot(7, f.custom)).rejects.toThrow()
    expect(fs.existsSync(f.custom)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('never follows a link to the folder', async () => {
    const f = await ready()
    const outside = path.join(f.base, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, f.custom)
    await expect(f.manager.chooseFirstRoot(7, f.custom)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it.each(['.xingmang-media-root.json', 'manifest.json', 'roots.json'])('continues after stopping before or after %s', async (name) => {
    for (const when of ['before', 'after'] as const) {
      const f = await ready()
      const write = recoveryFiles.writeRecoveryJson
      const spy = vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
        if (path.basename(file) === name && when === 'before') throw new Error('power cut')
        await write(file, ...rest)
        if (path.basename(file) === name) throw new Error('power cut')
      })
      await expect(f.manager.chooseFirstRoot(7, f.custom)).rejects.toThrow('power cut')
      spy.mockRestore()
      if (name === 'roots.json' && when === 'after') {
        await expect(f.manager.chooseFirstRoot(7, f.custom)).rejects.toThrow('已经设置过')
      } else {
        expect(await f.manager.takeOver(7)).toMatchObject({ mediaRoot: 'missing' })
        await f.manager.chooseFirstRoot(7, f.custom)
      }
      expect(await f.manager.takeOver(7)).toMatchObject({ mediaRoot: 'ready' })
      expect(await f.classicManager().images.flush(7)).toBe('complete')
    }
  })

  it('does not replace a lost table once work was delivered, nor claim an older account folder', async () => {
    const f = fixture()
    save(f.chatFile, { version: 2, userId: 7, tasks: [task('waiting')] })
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.custom)
    await f.service().resumeVideoTask(1, 7, 'waiting')
    fs.rmSync(path.join(f.userData, 'media-roots'), { recursive: true })
    await expect(f.manager.chooseFirstRoot(7, path.join(f.base, 'fresh'))).rejects.toThrow(/记录丢失/)
    fs.rmSync(path.join(f.userData, 'recovery-inbox'), { recursive: true })
    f.relogin()
    const reinstalled = createReinstalled(f)
    await reinstalled.takeOver(7)
    const before = tree(f.custom)
    await expect(reinstalled.chooseFirstRoot(7, f.custom)).rejects.toThrow(/以前的作品/)
    expect(tree(f.custom)).toEqual(before)
  })
})

function createReinstalled(f: ReturnType<typeof fixture>) {
  return createRecoveryInbox({
    userData: f.userData, assertReady() {}, resolveLegacyVideo: f.legacy,
    media: { localVolumes: async () => [path.parse(f.base).root] },
    identities: createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test' }, {
      getSessionRevision: () => 1, getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
    }),
    takeover: { hasClassicWork: () => false, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false },
  })
}
