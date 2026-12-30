import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { AiAssetStore } from './ai-asset-store'
import { AiUnsavedImageStash } from './ai-unsaved-image-stash'
import { AiVideoAssetStore } from './ai-video-asset-store'
import { createAiVideoService } from './ai-video-service'
import { AiVideoTaskStore } from './ai-video-task-store'
import { createRecoveryAccount, probeRecoveryOwnership, recoverySnapshot } from './recovery-account'
import { ownershipProbeRoot } from './recovery-files'
import { invalidateRecoveryHomeScope, recoveryHomeCases, withRecoveryHome } from './recovery-home.test-support'
import { createRecoveryInbox } from './recovery-inbox'
import * as locks from './recovery-lock'
import { recoveryRecordPath } from './recovery-record-index'
import { recoveryVideoId } from './recovery-video-id'
import {
  activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy,
} from './relocated-folders'
import { canCreateSymbolicLink } from './symlink-capability.test-support'

const now = '2026-12-21T00:00:00.000Z'
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const pngTwo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9QzwAEjDAGNzYAAIoaB/5yQ6vFAAAAAElFTkSuQmCC', 'base64')
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const initialPolicy = activeRelocatedFolderPolicy()
const tempDirectories: string[] = []

afterEach(() => {
  invalidateRecoveryHomeScope()
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(initialPolicy)
  for (const dir of tempDirectories.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

function saveJsonOrBytes(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

function makeTempDir(prefix = 'xm-recovery-account-'): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix))
  tempDirectories.push(dir)
  return dir
}

function account(userData: string) {
  const identities = createActiveIdentityReader({
    siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test',
  }, {
    getSessionRevision: () => 1,
    getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
  })
  return createRecoveryAccount({ userData, identities, assertReady() {} })
}

function takeoverFixture(userData: string, realUserData: string) {
  const owner = { siteId: 'solov' as const, userId: '7' }
  const realmId = 'xm-account' as const
  const scope = path.join(realmId, 'user-7')
  const realInbox = path.join(realUserData, 'recovery-inbox', 'v1', scope)
  const mediaRootDir = makeTempDir('xm-recovery-media-')
  const custom = path.join(mediaRootDir, '素材')
  const mount = path.parse(custom).root
  const rootId = '433c991a-ffba-410c-87d1-96f9d586a356'
  const deliveryId = randomUUID()
  const root = path.join(custom, scope)
  const recordFile = recoveryRecordPath(realInbox, deliveryId)
  const stateFile = path.join(realInbox, 'state.json')
  const task = {
    version: 2 as const, userId: 7, taskId: 'paid-1', group: '视频', model: 'model', requestId: 'request-1', createdAt: now,
  }
  const retry = {
    ...task, expectedUserId: 7, prompt: '原作品', seconds: '5', recoveryRetry: true,
  }
  const record = {
    ...owner, version: 1, revision: 1, updatedAt: now, deliveryId, source: 'chat-video',
    taskId: task.taskId, requestId: task.requestId, projectId: null, imageSha256: null,
    phase: 'pending', reason: null, attempt: null, asset: null,
  }
  const stashedLegacyImage = path.join(realUserData, 'ai-unsaved-images', 'user-7', sha256(png) + '.png')
  const chatTaskFile = path.join(realUserData, 'chat-video-tasks', 'user-7', 'video-tasks.json')

  fs.mkdirSync(custom, { recursive: true })
  saveJsonOrBytes(stateFile, { ...owner, version: 1, phase: 'scanning', revision: 1, updatedAt: now })
  saveJsonOrBytes(recordFile, record)
  saveJsonOrBytes(path.join(custom, '.xingmang-media-root.json'), { version: 1, rootId })
  saveJsonOrBytes(path.join(root, 'manifest.json'), { version: 1, ...owner, rootId, generation: 1, predecessorRootIds: [] })
  fs.mkdirSync(path.join(root, 'objects', 'v1'), { recursive: true })
  saveJsonOrBytes(path.join(realUserData, 'media-roots', 'v1', scope, 'roots.json'), {
    version: 1, ...owner, generation: 1, activeRootId: rootId, fallbackRootIds: [],
    locations: [{
      rootId,
      volumeId: String(fs.statSync(custom, { bigint: true }).dev),
      pathHint: path.relative(mount, custom).split(path.sep).join('/'),
    }],
  })
  saveJsonOrBytes(chatTaskFile, { version: 2, userId: 7, tasks: [task] })
  saveJsonOrBytes(stashedLegacyImage, png)

  let revision = 1
  const relogin = () => { revision += 2 }
  const identities = createActiveIdentityReader({ siteId: 'solov', realmId, accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => revision,
    getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
  })
  const inbox = createRecoveryInbox({
    userData,
    identities,
    assertReady() {},
    media: { localVolumes: async () => [mount] },
    resolveLegacyVideo: async () => path.join(mediaRootDir, 'legacy.mp4'),
  })
  const fetchImpl = vi.fn<typeof fetch>(async (url) => (
    String(url).endsWith('/content')
      ? new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
      : Response.json({ id: task.taskId, status: 'completed' })
  ))
  const forbidden = vi.fn(async (): Promise<never> => { throw new Error('unexpected classic operation') })
  const afterTakeoverDirectory = path.join(ownershipProbeRoot(userData), 'chat-video-tasks-after-takeover')
  const video = createAiVideoService({
    baseUrl: 'https://relay.example.test',
    credentials: { resolveCredential: forbidden },
    fetchImpl,
    pollIntervalMs: 1,
    readRecoveryKey: async () => 'cached',
    tasks: new AiVideoTaskStore({ rootDirectory: path.join(realUserData, 'chat-video-tasks') }),
    assets: { storeMp4: forbidden, readImageDataUri: forbidden, prepareProject: forbidden },
    recovery: { inbox, source: 'chat-video', generationEnabled: true, afterTakeoverDirectory },
  })
  const outputRoot = path.join(mediaRootDir, 'output')
  const assetStore = new AiAssetStore({ outputRoot })
  const stash = new AiUnsavedImageStash({
    root: path.join(userData, 'ai-unsaved-images'),
    target: assetStore,
    recovery: inbox.images,
    scheduleRetry: () => undefined,
  })
  const videoAssets = new AiVideoAssetStore({
    outputRoot,
    resolveRecoveryVideo: inbox.resolveVideo,
    captureRecoveryAuthorization: inbox.captureAuthorization,
  })

  return {
    owner, realmId, scope, realInbox, custom, root, rootId, deliveryId, recordFile, stateFile, task, retry,
    record, stashedLegacyImage, chatTaskFile, mediaRootDir, outputRoot, relogin, identities, inbox, fetchImpl,
    forbidden, video, assetStore, stash, videoAssets,
  }
}

async function assertFullTakeoverRecoveryFlow(
  f: ReturnType<typeof takeoverFixture>,
  expectedPhysicalUserData: string,
) {
  const session = f.inbox.capture(7)
  expect(session.userData).toBe(expectedPhysicalUserData)
  expect(session.oldRoot).toBe(expectedPhysicalUserData)
  expect(session.inbox).toBe(f.realInbox)
  expect(session.isClassic()).toBe(false)
  await expect(f.inbox.images.inspect(7)).resolves.toBe('complete')

  // 1. Recover legacy works (both stashed image and video)
  await expect(f.inbox.images.flush(7)).resolves.toBe('complete')
  const scan = await f.inbox.snapshot(f.inbox.capture(7))
  const imageRecord = scan?.index.byImage.get(sha256(png))
  expect(imageRecord).toMatchObject({ phase: 'delivered', source: 'stashed-image', siteId: 'solov' })
  expect(fs.readFileSync(path.join(f.root, 'recovered', 'v1', imageRecord!.deliveryId, 'asset.png'))).toEqual(png)
  expect(fs.readFileSync(f.stashedLegacyImage)).toEqual(png)
  expect(JSON.parse(fs.readFileSync(f.stateFile, 'utf8'))).toMatchObject({ phase: 'active' })

  const expectedVideoId = recoveryVideoId(f.deliveryId)
  const [resumed, manual, polled, retried] = await Promise.all([
    f.video.resumeUser(7),
    f.video.resumeRequest(2, 7, f.task.requestId),
    f.video.resumeVideoTask(3, 7, f.task.taskId),
    f.video.generate(4, f.retry),
  ])
  expect(resumed.map((clip) => clip.assetId)).toEqual([expectedVideoId])
  expect(manual?.assetId).toBe(expectedVideoId)
  expect(polled.assetId).toBe(expectedVideoId)
  expect(retried.assetId).toBe(expectedVideoId)
  expect((await f.videoAssets.readOwned(7, expectedVideoId)).bytes).toEqual(mp4)
  expect(f.fetchImpl.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
    ['GET', '/v1/videos/paid-1'],
    ['GET', '/v1/videos/paid-1/content'],
  ])

  // 2. Save temp staged image (post-takeover staging) and restore cleanly
  await expect(f.stash.keep(7, pngTwo)).resolves.toBe('disk')
  const stagedFile = path.join(expectedPhysicalUserData, 'ai-unsaved-images-after-takeover', 'user-7', sha256(pngTwo) + '.png')
  expect(fs.readFileSync(stagedFile)).toEqual(pngTwo)
  await expect(f.stash.flush(7)).resolves.toBe(1)
  expect(fs.existsSync(stagedFile)).toBe(false)
  const restored = await f.assetStore.listOwned(7)
  expect(restored).toHaveLength(1)
  expect((await f.assetStore.readOwned(7, restored[0].assetId)).bytes).toEqual(pngTwo)

  // 3. Retry across relogin without sending extra API requests
  f.relogin()
  await expect(f.video.resumeRequest(5, 7, f.task.requestId)).resolves.toMatchObject({ assetId: expectedVideoId })
  await expect(f.video.generate(6, f.retry)).resolves.toMatchObject({ assetId: expectedVideoId })
  expect(f.fetchImpl).toHaveBeenCalledTimes(2)
  expect(f.forbidden).not.toHaveBeenCalled()
}

describe('recovery ownership probes', () => {
  for (const kind of recoveryHomeCases) {
    it(`pins the session to the verified physical userData root and checks both markers through ${kind}`, async ({ skip }) => {
      const result = await withRecoveryHome(kind, ({ userData, realUserData }) => {
        const reader = account(userData)
        const session = reader.capture()
        expect(session.userData).toBe(realUserData)
        expect(session.oldRoot).toBe(realUserData)
        expect(session.isClassic()).toBe(true)
        const suffix = path.join('v1', 'xm-account', 'user-7')
        expect(session.inbox).toBe(path.join(realUserData, 'recovery-inbox', suffix))
        const media = path.join(realUserData, 'media-roots', suffix)
        fs.mkdirSync(media, { recursive: true })
        expect(() => reader.capture().isClassic()).toThrow()
        const inbox = path.join(realUserData, 'recovery-inbox', suffix)
        fs.mkdirSync(inbox, { recursive: true })
        expect(reader.capture().isClassic()).toBe(false)
        fs.rmdirSync(inbox)
        fs.rmdirSync(media)
        expect(() => reader.capture().isClassic()).toThrow()
      })
      if (result === 'unsupported') skip()
    })

    it(`keeps strict probes when the same-user exception is off through ${kind}`, async ({ skip }) => {
      const result = await withRecoveryHome(kind, ({ userData }) => {
        setRelocatedFolderPolicy(null)
        expect(() => account(userData).capture().isClassic()).toThrow()
      })
      if (result === 'unsupported') skip()
    })
  }

  it('does not follow a link outside the permitted home lineage', async () => {
    await withRecoveryHome('home', ({ userData, realUserData }) => {
      setRelocatedFolderPolicy({
        homeDirectories: [path.join(realUserData, 'another-home')],
        acceptsTarget: () => true,
      })
      expect(() => account(userData).capture().isClassic()).toThrow()
    })
  })

  it('does not normalize invalid path components into evidence of non-takeover', async () => {
    await withRecoveryHome('plain', ({ userData }) => {
      const invalid = [userData, 'other', '..'].join(path.sep)
      expect(() => account(invalid).capture().isClassic()).toThrow()
    })
  })

  it('requires the same resolved directory before clearing a relocated owner', async () => {
    await withRecoveryHome('home', ({ userData, home }) => {
      let permitted = true
      setRelocatedFolderPolicy({
        homeDirectories: [home],
        acceptsTarget: () => {
          const allowed = permitted
          permitted = false
          return allowed
        },
      })
      expect(() => account(userData).capture().isClassic()).toThrow()
    })
  })

  it.each([
    ['classic', null], ['inbox', 'recovery-inbox'], ['media', 'media-roots'],
  ] as const)('rechecks the relocated root before reporting %s ownership', async (expected, marker) => {
    await withRecoveryHome('appdata', ({ userData, home, realUserData }) => {
      const suffix = path.join('v1', 'xm-account', 'user-7')
      if (marker) fs.mkdirSync(path.join(realUserData, marker, suffix), { recursive: true })
      expect(probeRecoveryOwnership(userData, suffix)).toBe(expected)

      const acceptsTarget = vi.fn(() => false).mockReturnValueOnce(true)
      setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget })
      expect(() => probeRecoveryOwnership(userData, suffix)).toThrow()
      expect(acceptsTarget).toHaveBeenCalledTimes(2)
    })
  })

  for (const name of ['recovery-inbox', 'media-roots']) {
    it(`never applies the home exception to the ${name} marker`, async () => {
      await withRecoveryHome('appdata', ({ realUserData, userData, home }) => {
        const target = path.join(home, 'unrelated')
        fs.mkdirSync(target)
        fs.symlinkSync(target, path.join(realUserData, name), linkType)
        setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
        expect(() => account(userData).capture().isClassic()).toThrow()
      })
    })
  }
})

describe('2571-9 relocated recovery flows and strict boundaries', () => {
  for (const kind of ['home', 'appdata', 'plain'] as const) {
    it(`recovers works, stages temp images and retries without extra requests for ${kind}`, async () => {
      await withRecoveryHome(kind, async ({ userData, realUserData }) => {
        const f = takeoverFixture(userData, realUserData)
        await assertFullTakeoverRecoveryFlow(f, realUserData)
      })
    }, 25_000)
  }

  it('pins api-account oldRoot and inbox to the same verified physical userData root when relocated', async () => {
    await withRecoveryHome('appdata', async ({ userData, realUserData }) => {
      const apiIdentities = createActiveIdentityReader({
        siteId: 'solov-api', realmId: 'api-account', accountOrigin: 'https://unit.test',
      }, {
        getSessionRevision: () => 1,
        getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
      })
      const apiAccount = createRecoveryAccount({ userData, identities: apiIdentities, assertReady() {} })
      const realOldRoot = path.join(realUserData, 'realms', 'api-account')
      const realInbox = path.join(realUserData, 'recovery-inbox', 'v1', 'api-account', 'user-7')
      fs.mkdirSync(realInbox, { recursive: true })
      const session = apiAccount.capture(7)
      expect(session.userData).toBe(realUserData)
      expect(session.oldRoot).toBe(realOldRoot)
      expect(session.inbox).toBe(realInbox)
      expect(session.isClassic()).toBe(false)
    })
  })

  it('supports real Windows 8.3 short paths with 1.0 takeover recovery', async ({ skip }) => {
    const result = await withRecoveryHome('short', async ({ userData, realUserData }) => {
      const f = takeoverFixture(userData, realUserData)
      await assertFullTakeoverRecoveryFlow(f, realUserData)
    })
    if (result === 'unsupported') skip()
  }, 25_000)

  it.runIf(process.platform === 'win32')('supports Windows case variation and relocated AppData with 1.0 takeover recovery', async () => {
    await withRecoveryHome('appdata', async ({ home, realUserData }) => {
      const variedUserData = home[0].toLowerCase() + path.join(home, 'appdata', 'manager').slice(1)
      const f = takeoverFixture(variedUserData, realUserData)
      await assertFullTakeoverRecoveryFlow(f, realUserData)
    })
  }, 25_000)

  it.runIf(process.platform === 'win32')('supports Windows PROGRA~1 short alias plus relocated root with 1.0 takeover recovery', async () => {
    const base = makeTempDir('xm-83-reloc-')
    const longParent = path.join(base, 'Program Files Fixture')
    const profile = path.join(longParent, 'RollbackProfile')
    const relocated = path.join(base, 'RelocatedAppData')
    const realUserData = path.join(relocated, 'Manager')
    fs.mkdirSync(profile, { recursive: true })
    fs.mkdirSync(realUserData, { recursive: true })
    fs.symlinkSync(relocated, path.join(profile, 'AppData'), 'junction')

    const shortParent = path.join(base, 'PROGRA~1')
    const nativeShortExists = Boolean(fs.lstatSync(shortParent, { throwIfNoEntry: false }))
    if (!nativeShortExists) {
      const origLstat = fs.lstatSync
      const origStat = fs.statSync
      const origRealpath = fs.realpathSync
      const origNative = fs.realpathSync.native
      const origPromisesReaddir = fs.promises.readdir
      const origPromisesLstat = fs.promises.lstat
      const shortLower = shortParent.toLowerCase()
      const matchesShort = (target: string) => {
        const lower = path.win32.resolve(target).toLowerCase()
        return lower === shortLower || lower.startsWith(shortLower + '\\')
      }
      const rewriteShort = (target: string) => {
        const resolved = path.win32.resolve(target)
        return matchesShort(resolved) ? longParent + resolved.slice(shortParent.length) : target
      }
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, opts?: Parameters<typeof origLstat>[1]) => (
        origLstat(rewriteShort(String(p)), opts as never)
      )) as typeof fs.lstatSync)
      vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, opts?: Parameters<typeof origStat>[1]) => (
        origStat(rewriteShort(String(p)), opts as never)
      )) as typeof fs.statSync)
      vi.spyOn(fs.promises, 'readdir').mockImplementation(((p: fs.PathLike, opts?: Parameters<typeof origPromisesReaddir>[1]) => (
        origPromisesReaddir(rewriteShort(String(p)), opts as never)
      )) as typeof fs.promises.readdir)
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((p: fs.PathLike, opts?: Parameters<typeof origPromisesLstat>[1]) => (
        origPromisesLstat(rewriteShort(String(p)), opts as never)
      )) as typeof fs.promises.lstat)
      const realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, opts?: Parameters<typeof origRealpath>[1]) => (
        matchesShort(String(p)) ? path.win32.resolve(String(p)) : origRealpath(p, opts as never)
      )) as typeof fs.realpathSync)
      realpathSpy.native = ((p: fs.PathLike, opts?: Parameters<typeof origNative>[1]) => (
        origNative(rewriteShort(String(p)), opts as never)
      )) as typeof fs.realpathSync.native
    }

    configureRelocatedFolderAccess('same-user', { homeDirectory: profile })
    const userData = path.join(shortParent, 'RollbackProfile', 'appdata', 'manager')
    const f = takeoverFixture(userData, realUserData)
    await assertFullTakeoverRecoveryFlow(f, realUserData)
  }, 25_000)

  it('shares the existence check within the inbox walk and pins the chain separately before locking', async () => {
    const userData = makeTempDir()
    const inbox = path.join(userData, 'recovery-inbox', 'v1', 'xm-account', 'user-7')
    fs.mkdirSync(inbox, { recursive: true })
    const session = account(userData).capture()
    const lookups = vi.spyOn(fs, 'lstatSync')
    const acquire = locks.tryRecoveryLock
    let beforeLock = 0
    vi.spyOn(locks, 'tryRecoveryLock').mockImplementationOnce((file) => {
      beforeLock = lookups.mock.calls.filter(([name, options]) => name === inbox && options?.throwIfNoEntry === false).length
      return acquire(file)
    })
    await expect(session.locked(async () => 'held')).resolves.toBe('held')
    // Session pin check, strict path walk, then the independent lock pin.
    expect(beforeLock).toBe(3)
    fs.renameSync(inbox, inbox + '.old')
    fs.mkdirSync(inbox)
    await expect(session.locked(async () => 'never')).rejects.toThrow()
  })

  it('rechecks the pinned inbox when its directory is replaced during lock acquisition', async () => {
    const userData = makeTempDir()
    const inbox = path.join(userData, 'recovery-inbox', 'v1', 'xm-account', 'user-7')
    fs.mkdirSync(inbox, { recursive: true })
    const session = account(userData).capture()
    const acquire = locks.tryRecoveryLock
    const operation = vi.fn(async () => 'never')
    vi.spyOn(locks, 'tryRecoveryLock').mockImplementationOnce((file) => {
      fs.renameSync(inbox, inbox + '.old')
      fs.mkdirSync(inbox)
      return acquire(file)
    })
    await expect(session.locked(operation)).rejects.toThrow(/待核对/)
    expect(operation).not.toHaveBeenCalled()
  })

  it('rejects a relocated custom mediaDirectory passed to locked()', async () => {
    await withRecoveryHome('appdata', async ({ home, userData, realUserData }) => {
      takeoverFixture(userData, realUserData)
      const relocatedMediaTarget = path.join(path.dirname(realUserData), 'custom-media')
      fs.mkdirSync(relocatedMediaTarget, { recursive: true })
      const relocatedMedia = path.join(home, 'AppData', 'custom-media')
      const session = account(userData).capture()
      const ran = vi.fn()
      await expect(session.locked(async () => { ran() }, relocatedMedia)).rejects.toThrow(/符号链接|目录联接/)
      expect(ran).not.toHaveBeenCalled()
    })
  })

  it('rejects relocated roots in trusted-only mode before and after capture()', async () => {
    for (const kind of ['home', 'appdata'] as const) {
      await withRecoveryHome(kind, async ({ home, userData, realUserData }) => {
        const f = takeoverFixture(userData, realUserData)
        const sameUserPolicy = activeRelocatedFolderPolicy()
        configureRelocatedFolderAccess('trusted-only', { homeDirectory: home })
        expect(() => account(userData).capture()).toThrow(/符号链接|目录联接/)
        await expect(f.inbox.images.inspect(7)).resolves.toBe('review')
        await expect(f.inbox.images.flush(7)).resolves.toBe('review')
        await expect(f.video.resumeRequest(1, 7, f.task.requestId)).rejects.toThrow(/待核对/)
        expect(f.fetchImpl).not.toHaveBeenCalled()

        if (process.platform === 'win32') configureRelocatedFolderAccess('same-user', { homeDirectory: home })
        else setRelocatedFolderPolicy(sameUserPolicy)
        const session = account(userData).capture()
        configureRelocatedFolderAccess('trusted-only', { homeDirectory: home })
        expect(() => session.assertCurrent()).toThrow()
        expect(() => session.isClassic()).toThrow()
        await expect(session.locked(async () => 'never')).rejects.toThrow()
      })
    }
  })

  it('rejects any symlink, junction or hardlink inside recovery-inbox', async () => {
    const segments = ['recovery-inbox', 'v1', 'xm-account', 'user-7', 'records', 'shard'] as const
    for (const targetSegment of segments) {
      await withRecoveryHome('appdata', async ({ userData, realUserData }) => {
        const f = takeoverFixture(userData, realUserData)
        const outside = makeTempDir('xm-inbox-link-target-')
        let victim: string
        if (targetSegment === 'recovery-inbox') victim = path.join(realUserData, 'recovery-inbox')
        else if (targetSegment === 'v1') victim = path.join(realUserData, 'recovery-inbox', 'v1')
        else if (targetSegment === 'xm-account') victim = path.join(realUserData, 'recovery-inbox', 'v1', 'xm-account')
        else if (targetSegment === 'user-7') victim = f.realInbox
        else if (targetSegment === 'records') victim = path.join(f.realInbox, 'records')
        else victim = path.dirname(f.recordFile)

        fs.rmSync(victim, { recursive: true, force: true })
        fs.symlinkSync(outside, victim, linkType)

        if (targetSegment === 'records' || targetSegment === 'shard') {
          expect(() => probeRecoveryOwnership(userData, path.join('v1', 'xm-account', 'user-7'))).not.toThrow()
          const session = account(userData).capture()
          await expect(recoverySnapshot(session, async () => { throw new Error('unexpected') })).rejects.toThrow()
        } else {
          expect(() => probeRecoveryOwnership(userData, path.join('v1', 'xm-account', 'user-7'))).toThrow(/符号链接|目录联接/)
          expect(() => account(userData).capture()).toThrow(/符号链接|目录联接/)
        }
        await expect(f.inbox.images.flush(7)).resolves.toBe('review')
        await expect(f.video.resumeRequest(1, 7, f.task.requestId)).rejects.toThrow(/待核对/)
        expect(f.fetchImpl).not.toHaveBeenCalled()
      })
    }

    await withRecoveryHome('appdata', async ({ userData, realUserData }) => {
      const f = takeoverFixture(userData, realUserData)
      const lockFile = path.join(f.realInbox, '.inbox.lock')
      fs.writeFileSync(lockFile, '')
      fs.linkSync(lockFile, path.join(f.realInbox, '.inbox.lock.extra'))
      const session = account(userData).capture()
      await expect(session.locked(async () => 'never')).rejects.toThrow(/单链接/)
    })
  })

  it.runIf(canCreateSymbolicLink)('rejects a symlinked .inbox.lock inside recovery-inbox', async () => {
    await withRecoveryHome('appdata', async ({ userData, realUserData }) => {
      const f = takeoverFixture(userData, realUserData)
      const target = path.join(makeTempDir('xm-lock-target-'), 'real.lock')
      fs.writeFileSync(target, '')
      fs.symlinkSync(target, path.join(f.realInbox, '.inbox.lock'))
      const session = account(userData).capture()
      await expect(session.locked(async () => 'never')).rejects.toThrow(/符号链接|目录联接/)
    })
  })

  it('aborts in pending-verification when directory or link identity changes before or during locked()', async () => {
    // 1. Junction retargeted before locked()
    await withRecoveryHome('appdata', async ({ home, userData, realUserData }) => {
      takeoverFixture(userData, realUserData)
      const otherRelocated = makeTempDir('xm-other-relocated-')
      const otherUserData = path.join(otherRelocated, 'Manager')
      const otherInbox = path.join(otherUserData, 'recovery-inbox', 'v1', 'xm-account', 'user-7')
      fs.mkdirSync(otherInbox, { recursive: true })
      fs.cpSync(path.join(realUserData, 'recovery-inbox'), path.join(otherUserData, 'recovery-inbox'), { recursive: true })
      setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })

      const session = account(userData).capture()
      const appDataLink = path.join(home, 'AppData')
      fs.rmSync(appDataLink, { recursive: true, force: true })
      fs.symlinkSync(otherRelocated, appDataLink, linkType)

      expect(() => session.isClassic()).toThrow()
      await expect(session.locked(async () => 'never')).rejects.toThrow()
    })

    // 2. Physical inbox directory replaced (different inode) before locked()
    await withRecoveryHome('appdata', async ({ userData, realUserData }) => {
      const f = takeoverFixture(userData, realUserData)
      const session = account(userData).capture()
      const backup = f.realInbox + '-old'
      fs.renameSync(f.realInbox, backup)
      fs.cpSync(backup, f.realInbox, { recursive: true })
      await expect(session.locked(async () => 'never')).rejects.toThrow()
    })

    // 3. Relocated junction swapped mid-flight during locked() async operation
    await withRecoveryHome('appdata', async ({ home, userData, realUserData }) => {
      const f = takeoverFixture(userData, realUserData)
      const otherRelocated = makeTempDir('xm-midflight-relocated-')
      fs.mkdirSync(path.join(otherRelocated, 'Manager', 'recovery-inbox', 'v1', 'xm-account', 'user-7'), { recursive: true })
      setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })

      const session = account(userData).capture()
      await expect(session.locked(async () => {
        const appDataLink = path.join(home, 'AppData')
        fs.rmSync(appDataLink, { recursive: true, force: true })
        fs.symlinkSync(otherRelocated, appDataLink, linkType)
        return 'should-abort'
      })).rejects.toThrow()
      expect(fs.existsSync(f.recordFile)).toBe(true)
    })

    // 4. Mid-flight junction swap during async video recovery stops in pending-verification without publishing
    await withRecoveryHome('appdata', async ({ home, userData, realUserData }) => {
      const f = takeoverFixture(userData, realUserData)
      const otherRelocated = makeTempDir('xm-video-swap-')
      fs.mkdirSync(path.join(otherRelocated, 'Manager', 'recovery-inbox', 'v1', 'xm-account', 'user-7'), { recursive: true })
      setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })

      f.fetchImpl.mockImplementationOnce(async () => {
        const appDataLink = path.join(home, 'AppData')
        fs.rmSync(appDataLink, { recursive: true, force: true })
        fs.symlinkSync(otherRelocated, appDataLink, linkType)
        return Response.json({ id: f.task.taskId, status: 'completed' })
      })
      await expect(f.video.resumeRequest(1, 7, f.task.requestId)).rejects.toThrow(/待核对/)
      expect(fs.existsSync(path.join(f.root, 'recovered', 'v1', f.deliveryId, 'asset.mp4'))).toBe(false)
      expect(JSON.parse(fs.readFileSync(f.recordFile, 'utf8')).phase).toBe('pending')
    })
  })

  it('prevents a stale withRecoveryHome finally cleanup from clobbering a subsequent test policy', async () => {
    let releaseStale!: () => void
    const staleGate = new Promise<void>((resolve) => { releaseStale = resolve })
    const staleRun = withRecoveryHome('plain', async () => {
      await staleGate
    })
    await vi.waitFor(() => {
      expect(activeRelocatedFolderPolicy()).not.toBeNull()
    })

    // Simulate Vitest timing out the stale test, running afterEach, and starting the next test.
    invalidateRecoveryHomeScope()
    const nextPolicy = configureRelocatedFolderAccess('same-user', { homeDirectory: os.tmpdir() })
    expect(nextPolicy).not.toBeNull()

    releaseStale()
    await staleRun
    expect(activeRelocatedFolderPolicy()).toBe(nextPolicy)
  })
})
