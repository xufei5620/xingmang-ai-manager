import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { AiAssetStore } from './ai-asset-store'
import { AiUnsavedImageStash } from './ai-unsaved-image-stash'
import { AiVideoAssetStore } from './ai-video-asset-store'
import { createAiVideoService } from './ai-video-service'
import { AiVideoTaskStore } from './ai-video-task-store'
import { resolveRealmDataRoots } from './realm-data-roots'
import { recoveryHomeCases, withRecoveryHome } from './recovery-home.test-support'
import { createRecoveryInbox } from './recovery-inbox'
import * as recoveryLocks from './recovery-lock'
import { recoveryRecordPath } from './recovery-record-index'
import { recoveryVideoId } from './recovery-video-id'

const now = '2026-12-21T00:00:00.000Z'
const task = { version: 2, userId: 7, taskId: 'paid-1', group: '视频', model: 'model', requestId: 'request-1', createdAt: now }
const retry = { ...task, expectedUserId: 7, prompt: '原作品', seconds: '5', recoveryRetry: true }
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true })
})

function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

function read(file: string) { return JSON.parse(fs.readFileSync(file, 'utf8')) }

function fixture(siteId: 'solov' | 'solov-api' = 'solov', shared?: string, managerDataDirectory?: string) {
  const base = shared ?? fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-inbox-'))
  if (!shared) folders.push(base)
  const userData = managerDataDirectory ?? path.join(base, 'app')
  const realmId = siteId === 'solov' ? 'xm-account' : 'api-account'
  const old = resolveRealmDataRoots(userData, realmId).rootDirectory
  const scope = path.join(realmId, 'user-7')
  const inbox = path.join(userData, 'recovery-inbox', 'v1', scope)
  const stateFile = path.join(inbox, 'state.json')
  const owner = { siteId, userId: '7' }
  const mount = path.parse(base).root
  const custom = path.join(base, '素材')
  const root = path.join(custom, scope)
  const rootId = '433c991a-ffba-410c-87d1-96f9d586a356'
  const deliveryId = randomUUID()
  // Seed the simulated 1.0 file at the real location. The app still receives the original userData.
  const recordFile = recoveryRecordPath(managerDataDirectory
    ? path.join(fs.realpathSync.native(managerDataDirectory), 'recovery-inbox', 'v1', scope)
    : inbox, deliveryId)
  const objectFile = path.join(root, 'objects', 'v1', deliveryId.slice(0, 2), deliveryId + '.json')
  const asset = {
    origin: 'media', rootId, relativePath: 'recovered/v1/' + deliveryId + '/asset.mp4',
    bytes: mp4.length, sha256: hash(mp4),
  }
  const final = path.join(root, asset.relativePath)
  const attempt = { attemptId: randomUUID(), rootId, generation: 1 }
  const part = path.join(path.dirname(final), attempt.attemptId + '.part')
  const record = {
    ...owner, version: 1, revision: 1, updatedAt: now, deliveryId, source: 'chat-video',
    taskId: task.taskId, requestId: task.requestId, projectId: null, imageSha256: null,
    phase: 'pending', reason: null, attempt: null, asset: null,
  }
  const chatFile = path.join(old, 'chat-video-tasks', 'user-7', 'video-tasks.json')
  const canvasFile = path.join(old, 'canvas-video-tasks', 'user-7', 'video-tasks.json')
  const image = path.join(old, 'ai-unsaved-images', 'user-7', hash(png) + '.png')
  const state = { ...owner, version: 1, phase: 'active', revision: 1, updatedAt: now }
  const oldQueue = { version: 2, userId: 7, tasks: [task] }
  function takeover(phase = 'active') {
    save(stateFile, { ...state, phase })
    fs.mkdirSync(path.join(inbox, 'records'), { recursive: true })
    save(path.join(custom, '.xingmang-media-root.json'), { version: 1, rootId })
    save(path.join(root, 'manifest.json'), { version: 1, ...owner, rootId, generation: 1, predecessorRootIds: [] })
    fs.mkdirSync(path.join(root, 'objects', 'v1'), { recursive: true })
    save(path.join(userData, 'media-roots', 'v1', scope, 'roots.json'), {
      version: 1, ...owner, generation: 1, activeRootId: rootId, fallbackRootIds: [],
      locations: [{ rootId, volumeId: String(fs.statSync(custom, { bigint: true }).dev),
        pathHint: path.relative(mount, custom).split(path.sep).join('/') }],
    })
  }
  function prepared(step: 'part' | 'file' | 'manifest') {
    save(recordFile, { ...record, phase: 'prepared', attempt, asset })
    save(step === 'part' ? part : final, mp4)
    if (step === 'manifest') save(objectFile, {
      version: 1, ...owner, rootId, generation: 1, objectId: deliveryId, revision: 1, relativePath: asset.relativePath,
      bytes: asset.bytes, sha256: asset.sha256, deleted: false, source: null,
    })
  }
  let revision = 1
  const relogin = () => { revision += 2 }
  const identities = createActiveIdentityReader({ siteId, realmId, accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => revision,
    getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
  })
  const available = vi.fn(async () => [mount])
  const legacy = vi.fn(async () => path.join(base, 'legacy.mp4'))
  const manager = createRecoveryInbox({
    userData, identities, assertReady() {}, media: { localVolumes: available }, resolveLegacyVideo: legacy,
  })
  const forbidden = vi.fn(async (): Promise<never> => { throw new Error('unexpected classic operation') })
  const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/content')
    ? new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
    : Response.json({ id: task.taskId, status: 'completed' }))
  const readRecoveryKey = vi.fn(async () => 'cached')
  function service(source: 'chat-video' | 'canvas-video' = 'chat-video') {
    const directory = path.join(old, source + '-tasks')
    return createAiVideoService({
      baseUrl: 'https://relay.example.test', credentials: { resolveCredential: forbidden }, fetchImpl, readRecoveryKey,
      tasks: new AiVideoTaskStore({ rootDirectory: directory }),
      assets: { storeMp4: forbidden, readImageDataUri: forbidden, prepareProject: forbidden },
      recovery: {
        inbox: manager, source, afterTakeoverDirectory: directory + '-after-takeover', generationEnabled: siteId === 'solov',
      },
    })
  }
  const video = service()
  onTestFinished(() => {
    expect(forbidden).not.toHaveBeenCalled()
    for (const [, init] of fetchImpl.mock.calls) expect(init?.method).toBe('GET')
  })
  return {
    base, root, stateFile, inbox, deliveryId, recordFile, objectFile, asset, final, attempt, part,
    record, chatFile, canvasFile, image, oldQueue, takeover, prepared, relogin, available, legacy, manager, fetchImpl,
    readRecoveryKey, service, video,
  }
}

describe('0.2.28 main process recovery', () => {
  it.each(['file', 'manifest'] as const)('preserves both names when interrupted delivery %s content does not match', async step => {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    f.prepared(step)
    const target = step === 'file' ? f.final : f.objectFile
    const temp = step === 'file' ? f.part : path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomUUID() + '.tmp')
    fs.linkSync(target, temp)
    const altered = fs.readFileSync(target)
    altered[0] ^= 0x51
    fs.writeFileSync(target, altered)
    await expect(f.video.resumeUser(7)).resolves.toEqual([])
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(fs.lstatSync(target).nlink).toBe(2)
    expect(fs.readFileSync(temp)).toEqual(altered)
  })

  it.each(['prepared', 'pending'])('delivers the good clip when a %s clip fails in the same batch', async (phase) => {
    const f = fixture()
    f.takeover()
    f.prepared('file')
    const bad = { taskId: 'paid-2', requestId: 'request-2' }
    const deliveryId = randomUUID()
    const receipt = recoveryRecordPath(f.inbox, deliveryId)
    const record = { ...f.record, ...bad, deliveryId }
    save(f.chatFile, { ...f.oldQueue, tasks: [{ ...task, ...bad }, task] })
    if (phase === 'prepared') {
      const asset = { ...f.asset, relativePath: 'recovered/v1/' + deliveryId + '/asset.mp4' }
      save(receipt, { ...record, phase, attempt: { ...f.attempt, attemptId: randomUUID() }, asset })
      save(path.join(f.root, asset.relativePath), Buffer.alloc(mp4.length))
    } else {
      save(receipt, record)
      f.fetchImpl.mockResolvedValueOnce(Response.json({ id: bad.taskId, status: 'failed' }))
    }

    const locate = vi.spyOn(f.manager, 'video')
    onTestFinished(() => locate.mockRestore())
    await expect(f.video.resumeUser(7)).resolves.toMatchObject([{ taskId: task.taskId, assetId: recoveryVideoId(f.deliveryId) }])
    expect(locate.mock.calls.map(([, , item]) => item.taskId).sort()).toEqual([task.taskId, bad.taskId])
    expect(read(f.recordFile)).toMatchObject({ phase: 'delivered', asset: f.asset })
    expect(read(receipt)).toMatchObject({ ...bad, phase })
    expect(f.fetchImpl.mock.calls.map(([url]) => String(url))).toEqual(
      phase === 'pending' ? ['https://relay.example.test/v1/videos/paid-2'] : [],
    )
  })

  it.each(['part', 'file', 'manifest'] as const)('completes a prepared %s once and opens the original receipt', async (step) => {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    f.prepared(step)
    const before = fs.readFileSync(f.chatFile)
    const expected = recoveryVideoId(f.deliveryId)
    const [login, poll, manual, secondWindow] = await Promise.all([
      f.video.resumeUser(7), f.video.resumeVideoTask(1, 7, task.taskId),
      f.video.resumeRequest(2, 7, task.requestId), f.video.generate(3, retry),
    ])
    expect([login[0], poll, manual, secondWindow].map((a) => a?.assetId)).toEqual(Array(4).fill(expected))
    expect(read(f.recordFile)).toMatchObject({ phase: 'delivered', attempt: null, asset: f.asset, revision: 2 })
    expect(read(f.objectFile)).toMatchObject({ objectId: f.deliveryId, revision: 1, deleted: false })
    expect(fs.readdirSync(path.dirname(f.final))).toEqual(['asset.mp4'])
    f.relogin()
    expect(await f.service().resumeRequest(8, 7, task.requestId)).toMatchObject({ assetId: expected })
    expect(read(f.recordFile).revision).toBe(2)
    expect(fs.readdirSync(path.dirname(f.chatFile))).toEqual(['video-tasks.json'])
    expect(fs.readFileSync(f.chatFile)).toEqual(before)
    const assets = new AiVideoAssetStore({
      outputRoot: path.join(f.base, 'legacy'), resolveRecoveryVideo: f.manager.resolveVideo,
      captureRecoveryAuthorization: f.manager.captureAuthorization,
    })
    expect((await assets.readOwned(7, expected)).bytes).toEqual(mp4)
    await expect(assets.removeOwned(7, expected)).rejects.toThrow()
    await expect(assets.readOwned(8, expected)).rejects.toThrow()
    expect(fs.readFileSync(f.final)).toEqual(mp4)
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(f.readRecoveryKey).not.toHaveBeenCalled()
  })

  it('finds a delivered item beyond 101 subsequent receipts even without a classic finished entry', async () => {
    const f = fixture()
    f.takeover()
    f.prepared('manifest')
    save(f.recordFile, { ...f.record, phase: 'delivered', asset: f.asset })
    for (let i = 0; i < 101; i++) {
      const id = randomUUID()
      save(recoveryRecordPath(f.inbox, id), {
        ...f.record, deliveryId: id, taskId: 'next-' + i, requestId: 'request-next-' + i,
        phase: 'delivered', asset: { ...f.asset, relativePath: 'recovered/v1/' + id + '/asset.mp4' },
      })
    }
    const results = await Promise.all([
      f.video.resumeUser(7), f.video.resumeRequest(2, 7, task.requestId),
      f.video.generate(3, retry), f.video.resumeVideoTask(4, 7, task.taskId),
    ])
    expect(results[0]).toEqual([])
    for (const clip of results.slice(1)) expect(clip).toMatchObject({ assetId: recoveryVideoId(f.deliveryId) })
    expect(fs.existsSync(f.chatFile)).toBe(false)
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('GETs a paid task only once without recreating a missing canvas project', async () => {
    const f = fixture()
    const projectId = randomUUID()
    f.takeover()
    save(f.canvasFile, { ...f.oldQueue, tasks: [{ ...task, projectId }] })
    save(f.recordFile, { ...f.record, source: 'canvas-video', projectId, attempt: f.attempt })
    save(f.part, Buffer.from('partial'))
    const canvas = f.service('canvas-video')
    const [login, poll, retryResult] = await Promise.all([
      canvas.resumeUser(7), canvas.resumeVideoTask(1, 7, task.taskId, projectId), canvas.generate(2, { ...retry, projectId }),
    ])
    expect(login[0]).toEqual(poll)
    expect(retryResult).toEqual(poll)
    expect(f.fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://relay.example.test/v1/videos/paid-1', 'https://relay.example.test/v1/videos/paid-1/content',
    ])
    expect(fs.readdirSync(path.dirname(f.final))).toEqual(['asset.mp4'])
    expect(read(f.recordFile)).toMatchObject({ deliveryId: f.deliveryId, phase: 'delivered', revision: 4 })
    await expect(canvas.resumeVideoTask(2, 7, task.taskId, randomUUID())).rejects.toThrow(/待核对/)
    await expect(f.video.resumeVideoTask(3, 7, task.taskId)).rejects.toThrow(/待核对/)
    expect(fs.existsSync(f.chatFile)).toBe(false)
  })

  it.each(['.canvas.lock', '.inbox.lock'])('keeps the completed download while a peer briefly holds %s', async (busy) => {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    save(f.recordFile, f.record)
    const lock = recoveryLocks.tryRecoveryLock
    const held: boolean[] = []
    const spy = vi.spyOn(recoveryLocks, 'tryRecoveryLock').mockImplementation(file => {
      if (f.fetchImpl.mock.calls.length === 2 && path.basename(file) === busy && held.length < 2) {
        const { attempt } = read(f.recordFile)
        const release = lock(path.join(f.inbox, 'attempts', attempt.attemptId + '.lock'))
        held.push(!release)
        release?.()
        return null
      }
      return lock(file)
    })
    try {
      await expect(f.video.resumeRequest(2, 7, task.requestId)).resolves.toMatchObject({
        assetId: recoveryVideoId(f.deliveryId),
      })
    } finally { spy.mockRestore() }
    expect(held).toEqual([true, true])
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    expect(read(f.recordFile)).toMatchObject({ phase: 'delivered', revision: 4 })
    expect(fs.readdirSync(path.dirname(f.final))).toEqual(['asset.mp4'])
  })

  it.each(['busy', 'relogin', 'cancel'] as const)('releases an unpublished attempt after %s while acquiring publish locks', async event => {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    save(f.recordFile, f.record)
    const lock = recoveryLocks.tryRecoveryLock
    let conflicts = 0
    const spy = vi.spyOn(recoveryLocks, 'tryRecoveryLock').mockImplementation(file => {
      if (f.fetchImpl.mock.calls.length === 2 && path.basename(file) === '.inbox.lock') {
        conflicts++
        if (event === 'relogin') f.relogin()
        if (event === 'cancel') f.video.cancel(2, task.requestId, 7)
        return null
      }
      return lock(file)
    })
    try {
      const pending = f.video.resumeRequest(2, 7, task.requestId)
      if (event === 'busy') await expect(pending).rejects.toThrow(/正在找回/)
      else await expect(pending).rejects.toThrow()
    } finally { spy.mockRestore() }
    if (event === 'busy') expect(conflicts).toBeGreaterThan(1)
    else expect(conflicts).toBe(1)
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    const record = read(f.recordFile)
    expect(record).toMatchObject({ phase: 'pending', revision: 2 })
    expect(fs.existsSync(f.final)).toBe(false)
    expect(fs.existsSync(f.objectFile)).toBe(false)
    for (const file of [
      path.join(f.inbox, 'attempts', record.attempt.attemptId + '.lock'),
      path.join(f.root, '.canvas.lock'), path.join(f.inbox, '.inbox.lock'),
    ]) {
      const release = lock(file)
      expect(release).not.toBeNull()
      release?.()
    }
  })

  it('resumes interrupted inventory and returns a proven classic clip without editing either old source', async () => {
    const f = fixture()
    f.takeover('scanning')
    const assetId = 'a'.repeat(43)
    const finished = { assetId, taskId: task.taskId, requestId: task.requestId, finishedAt: now }
    const queue = { version: 2, userId: 7, tasks: [], finished: [finished], unconfirmed: [{ requestId: 'unknown', submittedAt: now }] }
    save(f.chatFile, queue)
    save(path.join(f.base, 'legacy.mp4'), mp4)
    const located = await f.video.resumeRequest(1, 7, task.requestId)
    expect(located?.assetId).toBe(assetId)
    expect(f.legacy).toHaveBeenCalledWith(7, 'chat-video', null, assetId)
    expect(read(f.stateFile)).toMatchObject({ phase: 'active', revision: 2 })
    const scan = await f.manager.snapshot(f.manager.capture(7))
    expect(scan?.index.byTask.get(task.taskId)).toMatchObject({
      phase: 'delivered', asset: { origin: 'legacy', assetId, sha256: hash(mp4) },
    })
    expect(scan?.index.byRequest.get('unknown')?.[0]).toMatchObject({ taskId: null, reason: 'unconfirmed' })
    await expect(f.video.generate(2, { ...retry, requestId: 'unknown' })).rejects.toThrow(/待核对/)
    save(path.join(f.base, 'legacy.mp4'), Buffer.alloc(mp4.length))
    await expect(f.video.resumeRequest(3, 7, task.requestId)).rejects.toThrow(/待核对/)
    expect(fs.readFileSync(f.chatFile, 'utf8')).toBe(JSON.stringify(queue))
    expect(fs.existsSync(f.canvasFile)).toBe(false)
    expect(fs.existsSync(path.join(f.root, 'recovered'))).toBe(false)
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('recovers a stashed image only for the active site, keeping the same numbered user on the other site isolated', async () => {
    const f = fixture()
    const other = fixture('solov-api', f.base)
    for (const owner of [f, other]) {
      owner.takeover('scanning')
      save(owner.image, png)
    }
    const [first, timer] = await Promise.all([f.manager.images.flush(7), f.manager.images.flush(7)])
    expect([first, timer]).toEqual(['complete', 'complete'])
    expect(await f.manager.images.flush(7)).toBe('complete')
    const scan = await f.manager.snapshot(f.manager.capture(7))
    const image = scan?.index.byImage.get(hash(png))
    expect(image).toMatchObject({ phase: 'delivered', source: 'stashed-image', siteId: 'solov' })
    const published = path.join(f.root, 'recovered', 'v1', image!.deliveryId, 'asset.png')
    expect(fs.readFileSync(published)).toEqual(png)
    expect(fs.readdirSync(path.dirname(f.image))).toEqual([path.basename(f.image)])
    expect(fs.readFileSync(f.image)).toEqual(png)
    expect(read(other.stateFile).phase).toBe('scanning')
    expect(fs.existsSync(path.join(other.root, 'recovered'))).toBe(false)
    expect(await other.manager.images.flush(7)).toBe('complete')
    const otherScan = await other.manager.snapshot(other.manager.capture(7))
    expect(otherScan?.index.byImage.get(hash(png))?.deliveryId).not.toBe(image!.deliveryId)
    expect(fs.readFileSync(other.image)).toEqual(png)
  })

  it('can locate a receipt for the history site without enabling new generation', async () => {
    const f = fixture('solov-api')
    f.takeover()
    f.prepared('file')
    const clip = await f.video.resumeVideoTask(1, 7, task.taskId)
    expect(clip.assetId).toBe(recoveryVideoId(f.deliveryId))
    await expect(f.video.generate(2, retry)).rejects.toThrow(/暂不支持/)
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['logout', 'cancel', 'forbidden'] as const)('keeps the original receipt after %s and resumes on next login', async (event) => {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    save(f.recordFile, f.record)
    f.fetchImpl.mockImplementationOnce(async () => {
      expect(f.video.hasActiveRequests()).toBe(true)
      if (event === 'logout') f.relogin()
      if (event === 'cancel') f.video.cancel(2, task.requestId, 7)
      return event === 'forbidden'
        ? Response.json({}, { status: 403 })
        : Response.json({ id: task.taskId, status: 'completed' })
    })
    await expect(f.video.resumeRequest(2, 7, task.requestId)).rejects.toThrow()
    await f.video.whenIdle()
    expect(f.video.hasActiveRequests()).toBe(false)
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
    const pending = read(f.recordFile)
    expect(pending).toMatchObject({ phase: 'pending', deliveryId: f.deliveryId, revision: 2 })
    expect(fs.existsSync(f.final)).toBe(false)
    f.relogin()
    expect(await f.video.resumeUser(7)).toMatchObject([{ assetId: recoveryVideoId(f.deliveryId) }])
    expect(read(f.recordFile)).toMatchObject({ phase: 'delivered', deliveryId: f.deliveryId })
    expect(fs.readFileSync(f.chatFile, 'utf8')).toBe(JSON.stringify(f.oldQueue))
  })

  it.each(['missing', 'corrupt', 'half-written', 'no-state', 'no-inbox', 'unavailable', 'two-sources',
    'changed', 'deleted', 'missing-file', 'different-file', 'pending-with-index', 'no-media'] as const)(
    'never submits again on %s evidence', async (problem) => {
      const f = fixture()
      f.takeover()
      save(f.chatFile, f.oldQueue)
      if (problem !== 'missing') save(f.recordFile, f.record)
      if (problem === 'corrupt') save(f.recordFile, Buffer.from('{"version":1'))
      if (problem === 'half-written') {
        const orphan = path.join(path.dirname(f.recordFile), '.' + path.basename(f.recordFile) + '.' + randomUUID() + '.tmp')
        fs.renameSync(f.recordFile, orphan)
        await expect(f.video.generate(8, { ...retry, requestId: 'fresh', recoveryRetry: false })).rejects.toThrow(/待核对/)
      }
      if (problem === 'no-state') fs.unlinkSync(f.stateFile)
      if (problem === 'no-inbox') fs.renameSync(f.inbox, f.inbox + '-away')
      if (problem === 'unavailable') f.available.mockResolvedValue([])
      if (problem === 'two-sources') save(f.canvasFile, f.oldQueue)
      if (problem === 'changed') {
        f.prepared('file')
        save(f.final, Buffer.alloc(mp4.length))
      }
      if (problem === 'deleted' || problem === 'missing-file' || problem === 'pending-with-index') {
        f.prepared('manifest')
        save(f.recordFile, problem === 'pending-with-index' ? f.record : { ...f.record, phase: 'delivered', asset: f.asset })
        if (problem === 'deleted') save(f.objectFile, { ...read(f.objectFile), deleted: true })
        else fs.unlinkSync(f.final)
      }
      if (problem === 'different-file') {
        f.prepared('part')
        save(path.join(path.dirname(f.part), 'asset.jpg'), png)
      }
      if (problem === 'no-media') fs.renameSync(f.root, f.root + '-not-attached')
      await expect(f.video.resumeVideoTask(1, 7, task.taskId)).rejects.toThrow(/待核对/)
      await expect(f.video.resumeRequest(2, 7, task.requestId)).rejects.toThrow(/待核对/)
      await expect(f.video.generate(3, retry)).rejects.toThrow(/待核对/)
      expect(f.fetchImpl).not.toHaveBeenCalled()
      expect(fs.readFileSync(f.chatFile, 'utf8')).toBe(JSON.stringify(f.oldQueue))
      if (problem === 'different-file') expect(fs.existsSync(f.final)).toBe(false)
    })

  it('preserves classic never-submitted semantics only before takeover', async () => {
    const f = fixture()
    expect(await f.manager.images.flush(7)).toBe('classic')
    expect(await f.video.resumeRequest(1, 7, 'missing')).toBeNull()
    expect(fs.existsSync(f.inbox)).toBe(false)
    f.takeover()
    await expect(f.video.resumeRequest(1, 7, 'missing')).rejects.toThrow(/待核对/)
    await expect(f.video.generate(1, { ...retry, requestId: 'missing' })).rejects.toThrow(/待核对/)
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  function newOrders(f: ReturnType<typeof fixture>) {
    const assetId = 'a'.repeat(43)
    const input = { requestId: 'new-order', group: 'video', model: 'grok-imagine-video', prompt: '海浪', seconds: '5' }
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'new-task', status: 'queued' })
      if (String(url).endsWith('/content')) return new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
      return Response.json({ id: 'new-task', status: 'completed' })
    })
    const service = createAiVideoService({
      baseUrl: 'https://relay.example.test', fetchImpl, pollIntervalMs: 1,
      credentials: { resolveCredential: async (group) => ({
        userId: 7, group, models: [input.model], keyCreated: false, apiKey: 'test', keyId: 1, keyName: 'video',
      }) },
      assets: {
        storeMp4: async () => ({ assetId, localUrl: 'xingmang-asset://video/' + assetId, mimeType: 'video/mp4', fileName: 'file.mp4' }),
        readImageDataUri: async () => { throw new Error('unexpected image read') },
        assertWritable: async () => {},
      },
      tasks: new AiVideoTaskStore({ rootDirectory: path.dirname(path.dirname(f.chatFile)) }),
      recovery: {
        inbox: f.manager, source: 'chat-video', generationEnabled: true, afterTakeoverDirectory: path.join(f.base, 'new-queue'),
      },
    })
    return { service, input, fetchImpl, assetId }
  }

  for (const kind of recoveryHomeCases) {
    it(`submits once and resumes the classic task through ${kind}`, async ({ skip }) => {
      if (await withRecoveryHome(kind, async ({ userData, realUserData }) => {
        const f = fixture('solov', undefined, userData)
        const { service, input, fetchImpl, assetId } = newOrders(f)
        const queue = path.join(realUserData, 'chat-video-tasks', 'user-7', 'video-tasks.json')
        // Stop after the receipt was persisted. The next launch must find the paid task on disk.
        await expect(service.generate(1, input, {
          onStage(stage) { if (stage === 'processing') service.cancel(1, input.requestId, 7) },
        })).rejects.toThrow(/已停止等待/)
        await service.whenIdle()
        expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST'])
        const receipt = { requestId: input.requestId, taskId: 'new-task' }
        expect(read(queue).tasks).toMatchObject([receipt])
        const reopened = newOrders(fixture('solov', f.base, userData))
        await expect(reopened.service.resumeUser(7)).resolves.toMatchObject([{ assetId }])
        await expect(reopened.service.resumeRequest(2, 7, input.requestId)).resolves.toMatchObject({ assetId })
        expect(reopened.fetchImpl.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
          ['GET', '/v1/videos/new-task'], ['GET', '/v1/videos/new-task/content'],
        ])
        expect(read(queue)).toMatchObject({ tasks: [], finished: [{ ...receipt, assetId }] })
        expect(fs.existsSync(f.inbox)).toBe(false)
        expect(fs.existsSync(path.join(f.base, 'new-queue'))).toBe(false)
      }) === 'unsupported') skip()
    })

    it(`restores a classic stashed image through ${kind}`, async ({ skip }) => {
      if (await withRecoveryHome(kind, async ({ userData, realUserData }) => {
        const f = fixture('solov', undefined, userData)
        const library = new AiAssetStore({ outputRoot: path.join(f.base, 'output') })
        const stash = new AiUnsavedImageStash({
          root: path.join(userData, 'ai-unsaved-images'), target: library, recovery: f.manager.images,
          scheduleRetry: () => undefined,
        })
        save(path.join(realUserData, 'ai-unsaved-images', 'user-7', hash(png) + '.png'), png)
        await expect(stash.flush(7)).resolves.toBe(1)
        await expect(stash.flush(7)).resolves.toBe(0)
        const restored = await library.listOwned(7)
        expect(restored).toHaveLength(1)
        expect((await library.readOwned(7, restored[0].assetId)).bytes).toEqual(png)
        expect(fs.existsSync(f.image)).toBe(false)
        expect(fs.existsSync(f.inbox)).toBe(false)
      }) === 'unsupported') skip()
    })

    it(`never resubmits a taken-over request through ${kind} when its record is missing`, async ({ skip }) => {
      if (await withRecoveryHome(kind, async ({ userData }) => {
        const f = fixture('solov', undefined, userData)
        f.takeover()
        save(f.chatFile, f.oldQueue)
        const { service, input, fetchImpl } = newOrders(f)
        await expect(service.generate(1, { ...input, requestId: task.requestId })).rejects.toThrow(/待核对/)
        await expect(service.resumeRequest(2, 7, task.requestId)).rejects.toThrow(/待核对/)
        expect(fetchImpl).not.toHaveBeenCalled()
        expect(fs.readFileSync(f.chatFile, 'utf8')).toBe(JSON.stringify(f.oldQueue))
        expect(fs.existsSync(path.join(f.base, 'new-queue'))).toBe(false)
      }) === 'unsupported') skip()
    })
  }

  it('allows one explicitly new purchase from two windows and keeps it separate from the old table', async () => {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    const { service, input, fetchImpl, assetId } = newOrders(f)
    const results = await Promise.all([service.generate(1, input), service.generate(2, input)])
    expect(results.map((clip) => clip.assetId)).toEqual([assetId, assetId])
    expect((await service.generate(3, input)).assetId).toBe(assetId)
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(fs.readFileSync(f.chatFile, 'utf8')).toBe(JSON.stringify(f.oldQueue))
  })

  it.each([402, 429, 'ECONNREFUSED', 'validation'] as const)(
    'allows a new order after a proven post-takeover refusal (%s), including after restart', async (failure) => {
      const f = fixture()
      f.takeover()
      save(f.chatFile, f.oldQueue)
      save(f.recordFile, f.record)
      const { service, input, fetchImpl } = newOrders(f)
      if (typeof failure === 'number') fetchImpl.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status: failure }))
      if (failure === 'ECONNREFUSED') fetchImpl.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: failure }))
      await expect(service.generate(1, failure === 'validation' ? { ...input, model: 'invalid' } : input)).rejects.toThrow()
      expect(fetchImpl).toHaveBeenCalledTimes(failure === 'validation' ? 0 : 1)
      await expect(service.resumeRequest(1, 7, input.requestId)).resolves.toBeNull()
      const reopened = newOrders(fixture('solov', f.base))
      await expect(reopened.service.resumeRequest(2, 7, input.requestId)).resolves.toBeNull()
      await expect(reopened.service.resumeRequest(2, 7, 'unknown')).rejects.toThrow(/待核对/)
      expect(reopened.fetchImpl).not.toHaveBeenCalled()
      await expect(reopened.service.generate(2, { ...input, requestId: 'next-order' })).resolves.toMatchObject({ assetId: reopened.assetId })
      expect(reopened.fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
      expect(read(f.chatFile)).toEqual(f.oldQueue)
      expect(read(f.recordFile)).toEqual(f.record)
    })

  it.each([
    408, 503, 'timeout', 'conflicting-response', 'queued', 'completed', 'nested-receipt',
    'truncated', 'incomplete-body', 'read-failed',
  ] as const)(
    'does not reuse an earlier refusal after an ambiguous post-takeover attempt (%s)', async (failure) => {
      const f = fixture()
      f.takeover()
      const { service, input, fetchImpl } = newOrders(f)
      fetchImpl.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status: 402 }))
      await expect(service.generate(1, input)).rejects.toThrow()
      if (typeof failure === 'number') fetchImpl.mockResolvedValueOnce(new Response(null, { status: failure }))
      if (failure === 'timeout') fetchImpl.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
      if (failure === 'conflicting-response') fetchImpl.mockResolvedValueOnce(Response.json({ id: 'paid' }, { status: 429 }))
      if (failure === 'queued' || failure === 'completed') {
        fetchImpl.mockResolvedValueOnce(Response.json({ status: failure }, { status: 429 }))
      }
      if (failure === 'nested-receipt') {
        fetchImpl.mockResolvedValueOnce(Response.json({ data: { task_id: 'paid' } }, { status: 402 }))
      }
      if (failure === 'incomplete-body') {
        fetchImpl.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status: 429, headers: { 'Content-Length': '1024' } }))
      }
      if (failure === 'truncated') fetchImpl.mockResolvedValueOnce(new Response('{"id":', { status: 402 }))
      if (failure === 'read-failed') fetchImpl.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.error(Object.assign(new Error('response interrupted'), { code: 'ECONNREFUSED' })) },
      }), { status: 429 }))
      await expect(service.generate(1, input)).rejects.toThrow(/提交结果不明确/)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      const reopened = newOrders(fixture('solov', f.base))
      await expect(reopened.service.resumeRequest(2, 7, input.requestId)).rejects.toThrow(/提交结果不明确|待核对/)
      await expect(reopened.service.generate(2, input)).rejects.toThrow(/待核对/)
      expect(reopened.fetchImpl).not.toHaveBeenCalled()
    })

  it('requires the current hold just before dispatch even if the queue changed during validation', async () => {
    const f = fixture()
    f.takeover()
    const { service, input, fetchImpl } = newOrders(f)
    const file = path.join(f.base, 'new-queue', 'user-7', 'video-tasks.json')
    fetchImpl.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status: 402 }))
    await expect(service.generate(1, input)).rejects.toThrow()
    const refusal = fs.readFileSync(file)
    const reserve = AiVideoTaskStore.prototype.reserve
    const spy = vi.spyOn(AiVideoTaskStore.prototype, 'reserve').mockImplementationOnce(async function (this: AiVideoTaskStore, userId) {
      save(file, refusal)
      return reserve.call(this, userId)
    })
    try {
      await expect(service.generate(1, input)).rejects.toThrow(/核对/)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally { spy.mockRestore() }
  })

  it('blocks a fresh purchase when an old request has the same id in another video source', async () => {
    const f = fixture()
    f.takeover()
    const { service, input, fetchImpl } = newOrders(f)
    save(f.canvasFile, { ...f.oldQueue, tasks: [{ ...task, requestId: input.requestId, projectId: randomUUID() }] })
    await expect(service.generate(1, input)).rejects.toThrow(/待核对/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('never uses a refusal to bypass old evidence or an interrupted inbox write', async () => {
    const f = fixture()
    f.takeover()
    const { service, input, fetchImpl } = newOrders(f)
    fetchImpl.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status: 429 }))
    await expect(service.generate(1, input)).rejects.toThrow()
    save(f.canvasFile, { ...f.oldQueue, tasks: [{ ...task, requestId: input.requestId, projectId: randomUUID() }] })
    await expect(service.resumeRequest(2, 7, input.requestId)).rejects.toThrow(/待核对/)
    save(f.canvasFile, { ...f.oldQueue, tasks: [] })
    save(path.join(path.dirname(f.recordFile), '.' + path.basename(f.recordFile) + '.' + randomUUID() + '.tmp'), f.record)
    await expect(service.resumeRequest(2, 7, input.requestId)).rejects.toThrow(/待核对/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('checks the next paid job while the first one waits, and reuses the same GET loop on manual retry', async () => {
    const f = fixture()
    f.takeover()
    const nextId = randomUUID()
    const next = { ...task, requestId: 'next-order', taskId: 'next-task' }
    save(f.chatFile, { ...f.oldQueue, tasks: [task, next] })
    save(f.recordFile, f.record)
    save(recoveryRecordPath(f.inbox, nextId), {
      ...f.record, deliveryId: nextId, requestId: next.requestId, taskId: next.taskId,
    })
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    let firstPolls = 0
    f.fetchImpl.mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/content')) return new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
      if (url.endsWith('/' + task.taskId)) {
        firstPolls++
        await waiting
        return Response.json({ id: task.taskId, status: 'completed' })
      }
      return Response.json({ id: next.taskId, status: 'completed' })
    })
    const login = f.video.resumeUser(7)
    const retrying = f.video.resumeRequest(2, 7, task.requestId)
    try {
      const nextFile = recoveryRecordPath(f.inbox, nextId)
      await vi.waitFor(() => expect(read(nextFile).phase).toBe('delivered'), { timeout: 10_000 })
      expect(read(f.recordFile).phase).toBe('pending')
    } finally { release() }
    const [clips, original] = await Promise.all([login, retrying])
    expect(clips.map((clip) => clip.taskId).sort()).toEqual([next.taskId, task.taskId])
    expect(original?.assetId).toBe(recoveryVideoId(f.deliveryId))
    expect(firstPolls).toBe(1)
  })

  function pausedRecovery() {
    const f = fixture()
    f.takeover()
    save(f.chatFile, f.oldQueue)
    save(f.recordFile, f.record)
    const locate = vi.spyOn(f.manager, 'video')
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    f.fetchImpl.mockImplementationOnce(async () => {
      await waiting
      return Response.json({ id: task.taskId, status: 'completed' })
    })
    return { ...f, locate, release }
  }

  it.each(['cancel', 'cancelSender'] as const)('detaches a foreground waiter on %s without interrupting the shared recovery poll', async (event) => {
    const f = pausedRecovery()
    const { locate, release } = f
    // A separate router lets us check that the foreground work alone is idle.
    const foreground = event === 'cancel' ? f.video : f.service()
    const login = f.video.resumeUser(7).catch((error: unknown) => error)
    try {
      await vi.waitFor(() => expect(f.fetchImpl).toHaveBeenCalledTimes(1), { timeout: 10_000 })
      const stopped = foreground.resumeRequest(2, 7, task.requestId).catch((error: unknown) => error)
      await vi.waitFor(() => expect(locate).toHaveBeenCalledTimes(2), { timeout: 10_000 })
      if (event === 'cancel') expect(f.video.cancel(2, task.requestId, 7).canceled).toBe(true)
      else expect(foreground.cancelSender(2)).toBe(1)
      const nextTurn = new Promise<void>((resolve) => setImmediate(resolve))
      expect(await Promise.race([stopped, nextTurn])).toMatchObject({ message: expect.stringContaining('已停止等待') })
      if (event === 'cancelSender') {
        expect(foreground.hasActiveRequests()).toBe(false)
        expect(await Promise.race([foreground.whenIdle().then(() => true), new Promise<void>((resolve) => setImmediate(resolve))])).toBe(true)
      }
      expect(f.video.hasActiveRequests()).toBe(true)
      expect(read(f.recordFile).phase).toBe('pending')
      const retrying = f.video.resumeRequest(3, 7, task.requestId).catch((error: unknown) => error)
      await vi.waitFor(() => expect(locate).toHaveBeenCalledTimes(3), { timeout: 10_000 })
      release()
      const expected = { assetId: recoveryVideoId(f.deliveryId) }
      expect(await login).toMatchObject([expected])
      expect(await retrying).toMatchObject(expected)
      expect(read(f.recordFile).phase).toBe('delivered')
      expect(f.fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
        'https://relay.example.test/v1/videos/paid-1', 'https://relay.example.test/v1/videos/paid-1/content',
      ])
    } finally {
      release()
      await Promise.all([f.video.whenIdle(), foreground.whenIdle()])
    }
    expect(f.video.hasActiveRequests()).toBe(false)
  })

  it.each(['background', 'other window'] as const)('keeps a later %s recovery running when the first window stops', async (peer) => {
    const f = pausedRecovery()
    const first = f.video.resumeRequest(2, 7, task.requestId).catch((error: unknown) => error)
    const other = peer === 'background' ? f.video : f.service()
    try {
      await vi.waitFor(() => expect(f.fetchImpl).toHaveBeenCalledTimes(1), { timeout: 10_000 })
      const remaining = (peer === 'background' ? other.resumeUser(7) : other.generate(3, retry).then((clip) => [clip]))
        .catch((error: unknown) => error)
      await vi.waitFor(() => expect(f.locate).toHaveBeenCalledTimes(2), { timeout: 10_000 })
      if (peer === 'background') expect(f.video.cancel(2, task.requestId, 7).canceled).toBe(true)
      else expect(f.video.cancelSender(2)).toBe(1)
      const nextTurn = new Promise<void>((resolve) => setImmediate(resolve))
      expect(await Promise.race([first, nextTurn])).toMatchObject({ message: expect.stringContaining('已停止等待') })
      expect(f.fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(false)
      expect(other.hasActiveRequests()).toBe(true)
      if (other !== f.video) expect(f.video.hasActiveRequests()).toBe(false)
      f.release()
      expect(await remaining).toMatchObject([{ assetId: recoveryVideoId(f.deliveryId) }])
      expect(read(f.recordFile)).toMatchObject({ phase: 'delivered', revision: 4, attempt: null })
      expect(fs.readdirSync(path.dirname(f.final))).toEqual(['asset.mp4'])
      expect(f.fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
        'https://relay.example.test/v1/videos/paid-1', 'https://relay.example.test/v1/videos/paid-1/content',
      ])
    } finally {
      f.release()
      await Promise.all([f.video.whenIdle(), other.whenIdle()])
    }
  })

  it('aborts the poll only after the last window stops and releases the attempt before going idle', async () => {
    const f = pausedRecovery()
    const first = f.video.resumeRequest(2, 7, task.requestId).catch((error: unknown) => error)
    try {
      await vi.waitFor(() => expect(f.fetchImpl).toHaveBeenCalledTimes(1), { timeout: 10_000 })
      const last = f.video.resumeRequest(3, 7, task.requestId).catch((error: unknown) => error)
      await vi.waitFor(() => expect(f.locate).toHaveBeenCalledTimes(2), { timeout: 10_000 })
      const signal = f.fetchImpl.mock.calls[0][1]?.signal
      expect(f.video.cancelSender(2)).toBe(1)
      expect(await first).toMatchObject({ message: expect.stringContaining('已停止等待') })
      expect(signal?.aborted).toBe(false)
      expect(f.video.cancelSender(3)).toBe(1)
      await f.video.whenIdle()
      expect(await last).toMatchObject({ message: expect.stringContaining('已停止等待') })
      expect(signal?.aborted).toBe(true)
      expect(f.video.hasActiveRequests()).toBe(false)
      expect(f.fetchImpl).toHaveBeenCalledTimes(1)
      const record = read(f.recordFile)
      expect(record).toMatchObject({ phase: 'pending', revision: 2 })
      expect(fs.existsSync(f.final)).toBe(false)
      const unlock = recoveryLocks.tryRecoveryLock(path.join(f.inbox, 'attempts', record.attempt.attemptId + '.lock'))
      expect(unlock).not.toBeNull()
      unlock?.()
      await expect(f.video.resumeUser(7)).resolves.toMatchObject([{ assetId: recoveryVideoId(f.deliveryId) }])
      expect(f.available).toHaveBeenCalledTimes(1)
      expect(f.fetchImpl).toHaveBeenCalledTimes(3)
      expect(fs.readdirSync(path.dirname(f.final))).toEqual(['asset.mp4'])
    } finally {
      f.release()
      await f.video.whenIdle()
    }
  })

  it('recovers an interrupted local commit even after the original tasks file disappeared', async () => {
    const f = fixture()
    f.takeover()
    f.prepared('file')
    const clips = await f.video.resumeUser(7)
    expect(clips.map((clip) => clip.assetId)).toEqual([recoveryVideoId(f.deliveryId)])
    expect(read(f.recordFile).phase).toBe('delivered')
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(fs.existsSync(f.chatFile)).toBe(false)
  })
})
