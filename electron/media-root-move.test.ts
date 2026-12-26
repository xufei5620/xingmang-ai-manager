import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { createAiVideoService } from './ai-video-service'
import { AiVideoTaskStore } from './ai-video-task-store'
import * as bounded from './bounded-file'
import { createGenerationDesk } from './generation-desk'
import { createRecoveryInbox } from './recovery-inbox'
import { tryRecoveryLock } from './recovery-lock'
import * as recoveryFiles from './recovery-files'
import * as knownWorks from './media-root-known-works'
import type { MediaRootMoveOptions } from './media-root-move'
import { resolveRealmDataRoots } from './realm-data-roots'
import { accountRealms } from './realm-account'
import type { VaultContext } from './vault-context'
import { pinVaultCopy } from './vault-copy'
import { openVaultCopyTarget } from './vault-copy-target'

const now = '2026-12-21T00:00:00.000Z'
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const folders: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
})

function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

function read(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function tree(directory: string): Record<string, string> {
  if (!fs.existsSync(directory)) return {}
  return Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.lock'))
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name)
      return [path.relative(directory, file).split(path.sep).join('/'), hash(fs.readFileSync(file))]
    }))
}

function fixture(base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-move-')), userId = 7) {
  if (!folders.includes(base)) folders.push(base)
  const userData = path.join(base, 'app')
  fs.mkdirSync(userData, { recursive: true })
  const scope = path.join('xm-account', 'user-' + userId)
  const old = resolveRealmDataRoots(userData, 'xm-account').rootDirectory
  const tasks = path.join(old, 'chat-video-tasks', 'user-' + userId, 'video-tasks.json')
  const image = path.join(old, 'ai-unsaved-images', 'user-' + userId, hash(png) + '.png')
  const inbox = path.join(userData, 'recovery-inbox', 'v1', scope)
  const registry = path.join(userData, 'media-roots', 'v1', scope)
  const [a, b, c] = ['甲', '乙', '丙'].map((name) => path.join(base, name, '星芒AI素材'))
  let revision = 1
  const identities = createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => revision,
    getSessionState: () => ({ authenticated: true, account: { userId } }),
  })
  const shared = {
    userData, identities, assertReady() {}, resolveLegacyVideo: async (): Promise<string> => { throw new Error('none') },
    media: { localVolumes: async () => [path.parse(base).root] },
  }
  const busy = vi.fn(() => false)
  const manager = createRecoveryInbox({
    ...shared, takeover: { hasClassicWork: busy, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false },
  })
  const classic = () => createRecoveryInbox(shared)
  const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/content')
    ? new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
    : Response.json({ id: String(input).split('/').at(-1), status: 'completed' }))
  function service(inboxFor = manager) {
    const forbidden = async (): Promise<never> => { throw new Error('unexpected classic operation') }
    const directory = path.join(old, 'chat-video-tasks')
    return createAiVideoService({
      baseUrl: 'https://relay.example.test', credentials: { resolveCredential: forbidden }, fetchImpl,
      readRecoveryKey: async () => 'cached', tasks: new AiVideoTaskStore({ rootDirectory: directory }),
      assets: { storeMp4: forbidden, readImageDataUri: forbidden, prepareProject: forbidden },
      recovery: { inbox: inboxFor, source: 'chat-video', afterTakeoverDirectory: directory + '-after-takeover', generationEnabled: true },
    })
  }
  const table = () => read(path.join(registry, 'roots.json'))
  const transaction = path.join(registry, 'transaction.json')
  const account = (root: string) => path.join(root, scope)
  const markerOf = (root: string) => read(path.join(root, '.xingmang-media-root.json')).rootId as string
  const move = (root: string, options?: MediaRootMoveOptions) => manager.mediaRoots.move(userId, root, options)
  const login = () => { revision += 2; return manager.takeOver(userId) }
  /** New works, saved the way the app saves them. */
  async function make(count: number) {
    const desk = createGenerationDesk({ capture: manager.capture, limiter: { acquire: async () => undefined } })
    const projectId = randomUUID()
    for (let made = 0; made < count; made++) {
      await desk.generate(userId, { projectId, operationId: randomUUID(), requestId: randomUUID(), trigger: 'manual', unitCount: 1 },
        async () => ({ kind: 'content', files: [png] }))
    }
  }
  const records = async () => [...(await manager.snapshot(manager.capture(userId)))!.index.byId.values()]
  async function deliver() {
    const waiting = (id: string) => ({ version: 2, userId, taskId: id, group: '视频', model: 'm', requestId: 'request-' + id, createdAt: now, prompt: '海' })
    save(tasks, { version: 2, userId, tasks: [waiting('one'), waiting('two')] })
    save(image, png)
    await manager.takeOver(userId)
    await manager.chooseFirstRoot(userId, a)
    await service().resumeVideoTask(1, userId, 'one')
    expect(await manager.images.flush(userId)).toBe('complete')
    save(path.join(account(a), 'projects', 'p1', 'project.json'), { name: '海浪' })
    save(path.join(account(a), 'requests', 'v1', 'p1', 'record.json'), { version: 1 })
    save(path.join(account(a), 'drafts', '.draft.json.' + randomUUID() + '.tmp'), 'half')
    save(path.join(account(a), '客户放的.txt'), Buffer.from('mine'))
  }
  return {
    base, userData, inbox, registry, a, b, c, manager, classic, service, fetchImpl, table, transaction, account, markerOf,
    make, move, login, records, deliver, busy, expire: () => { revision += 2 },
  }
}

function rows(account: string) {
  const index = path.join(account, 'objects', 'v1')
  return fs.readdirSync(index, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^[a-f0-9-]{36}\.json$/.test(entry.name))
    .map((entry) => read(path.join(entry.parentPath, entry.name)))
}

/** fs.cpSync with a Chinese path crashes Node 22 on Windows. */
function copyTree(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)]
    if (entry.isDirectory()) copyTree(source, target)
    else fs.copyFileSync(source, target)
  }
}

/** Works only: what a customer would miss. */
function works(account: string) {
  return Object.fromEntries(Object.entries(tree(account)).filter(([name]) =>
    /^(?:projects|recovered|requests|copies)\//.test(name)))
}

describe('changing the media folder', () => {
  it('moves everything twice, keeps both old folders whole, and stays readable by 0.2.28', async () => {
    const f = fixture()
    await f.deliver()
    const before = tree(f.a)
    const saved = works(f.account(f.a))
    const progress = vi.fn()
    const result = await f.move(f.b, { onProgress: progress })
    expect(result).toEqual({ files: 4, bytes: expect.any(Number), missing: 0, leftBehind: 1 })
    expect(progress).toHaveBeenLastCalledWith({ files: 4, totalFiles: 4, bytes: result.bytes, totalBytes: result.bytes })
    expect(tree(f.a)).toEqual(before)
    expect(works(f.account(f.b))).toEqual(saved)
    expect(fs.existsSync(f.transaction)).toBe(false)
    const [rootA, rootB] = [f.markerOf(f.a), f.markerOf(f.b)]
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: rootB, fallbackRootIds: [rootA] })

    const second = tree(f.b)
    await f.move(f.c)
    const rootC = f.markerOf(f.c)
    expect(tree(f.b)).toEqual(second)
    expect(tree(f.a)).toEqual(before)
    expect(works(f.account(f.c))).toEqual(saved)
    expect(f.table()).toMatchObject({ generation: 3, activeRootId: rootC, fallbackRootIds: [rootB, rootA] })
    for (const row of rows(f.account(f.c))) {
      expect(row).toMatchObject({ rootId: rootC, generation: 3, source: { rootId: rootA, relativePath: row.relativePath } })
    }

    // Both versions still open the first clip and may fetch the second one.
    const clip = await f.service(f.classic()).resumeVideoTask(1, 7, 'one')
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ assetId: clip.assetId })
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    await f.service(f.classic()).resumeVideoTask(1, 7, 'two')
    expect(rows(f.account(f.c)).filter((row) => row.source === null)).toHaveLength(1)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready', waiting: 0 })
    for (const [, init] of f.fetchImpl.mock.calls) expect(init?.method).toBe('GET')
  })

  it('goes back to the first folder with a null source, and never revives a deleted work', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.c)
    const video = rows(f.account(f.c)).find((row) => row.relativePath.endsWith('.mp4'))
    const file = path.join(f.account(f.c), 'objects', 'v1', video.objectId.slice(0, 2), video.objectId + '.json')
    save(file, { ...video, revision: 2, deleted: true })
    save(path.join(path.dirname(file), '.' + video.objectId + '.json.bak'), video)
    save(path.join(f.account(f.c), 'projects', 'p1', 'project.json'), { name: '改过' })
    const first = tree(f.account(f.a))
    await f.move(f.a)
    expect(f.table()).toMatchObject({
      generation: 4, activeRootId: f.markerOf(f.a), fallbackRootIds: [f.markerOf(f.c), f.markerOf(f.b)],
    })
    expect(read(path.join(f.account(f.a), 'projects', 'p1', 'project.json'))).toEqual({ name: '改过' })
    const now = rows(f.account(f.a))
    expect(now.every((row) => row.source === null && row.generation === 4)).toBe(true)
    expect(now.find((row) => row.objectId === video.objectId)).toMatchObject({ deleted: true, revision: 2 })
    expect(fs.existsSync(path.join(f.account(f.a), 'objects', 'v1', video.objectId.slice(0, 2), '.' + video.objectId + '.json.bak'))).toBe(false)
    await expect(f.service().resumeVideoTask(1, 7, 'one')).rejects.toThrow(/待核对/)
    // The older contents of that folder are set aside whole, not merged or removed.
    const aside = fs.readdirSync(path.dirname(f.account(f.a))).find((name) => name.endsWith('.previous'))!
    expect(tree(path.join(path.dirname(f.account(f.a)), aside))).toEqual(first)
    expect(await f.manager.images.flush(7)).toBe('complete')
  })

  it('leaves another account in the same folders untouched', async () => {
    const f = fixture()
    const other = fixture(f.base, 8)
    await f.deliver()
    await other.deliver()
    const before = tree(other.account(f.a))
    await f.move(f.b)
    expect(tree(other.account(f.a))).toEqual(before)
    expect(fs.existsSync(other.account(f.b))).toBe(false)
    expect(other.table()).toMatchObject({ generation: 1 })
    await other.move(f.b)
    expect(works(other.account(f.b))).toEqual(works(other.account(f.a)))
  })

  it('takes back an unfinished download, and refuses while another window is still downloading', async () => {
    const f = fixture()
    await f.deliver()
    const pending = (await f.records()).find((record) => record.taskId === 'two')!
    const attempt = { attemptId: randomUUID(), rootId: f.markerOf(f.a), generation: 1 }
    save(path.join(f.inbox, 'records', pending.deliveryId.slice(0, 2), pending.deliveryId + '.json'), { ...pending, attempt })
    const part = path.join(f.account(f.a), 'recovered', 'v1', pending.deliveryId, attempt.attemptId + '.part')
    save(part, Buffer.from('half a clip'))
    const lock = path.join(f.inbox, 'attempts', attempt.attemptId + '.lock')
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    const release = tryRecoveryLock(lock)!
    await expect(f.move(f.b)).rejects.toThrow(/正在找回/)
    expect(fs.existsSync(f.transaction)).toBe(false)
    expect(fs.existsSync(part)).toBe(true)
    release()
    await f.move(f.b)
    expect(fs.existsSync(part)).toBe(false)
    expect((await f.records()).find((record) => record.taskId === 'two')).toMatchObject({ phase: 'pending', attempt: null })
    await f.service().resumeVideoTask(1, 7, 'two')
    expect(rows(f.account(f.b))).toHaveLength(3)
  })

  it('finishes a downloaded clip in the old folder first', async () => {
    const f = fixture()
    await f.deliver()
    const pending = (await f.records()).find((record) => record.taskId === 'two')!
    const attempt = { attemptId: randomUUID(), rootId: f.markerOf(f.a), generation: 1 }
    const relativePath = 'recovered/v1/' + pending.deliveryId + '/asset.mp4'
    save(path.join(f.inbox, 'records', pending.deliveryId.slice(0, 2), pending.deliveryId + '.json'), {
      ...pending, phase: 'prepared', attempt,
      asset: { origin: 'media', rootId: attempt.rootId, relativePath, bytes: mp4.length, sha256: hash(mp4) },
    })
    save(path.join(f.account(f.a), path.dirname(relativePath), attempt.attemptId + '.part'), mp4)
    await f.move(f.b)
    expect((await f.records()).find((record) => record.taskId === 'two')).toMatchObject({ phase: 'delivered', attempt: null })
    expect(hash(fs.readFileSync(path.join(f.account(f.b), relativePath)))).toBe(hash(mp4))
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe('when a move cannot finish', () => {
  async function stillUsesTheOldFolder(f: ReturnType<typeof fixture>, before: Record<string, string>) {
    expect(fs.existsSync(f.transaction)).toBe(false)
    expect(f.table()).toMatchObject({ generation: 1, activeRootId: f.markerOf(f.a) })
    expect(tree(f.a)).toEqual(before)
    expect(Object.keys(tree(f.b)).filter((name) => name !== '.xingmang-media-root.json')).toEqual([])
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
  }

  it.each(['full', 'mismatch', 'cancel', 'changed'] as const)('returns to the old folder at once (%s)', async (kind) => {
    const f = fixture()
    await f.deliver()
    const before = tree(f.a)
    const copy = bounded.copyBoundedFileExclusive
    const controller = new AbortController()
    const project = path.join(f.account(f.a), 'projects', 'p1', 'project.json')
    let calls = 0
    vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementation(async (source, target, ...rest) => {
      calls++
      if (kind === 'full' && calls === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      const result = await copy(source, target, ...rest)
      if (kind === 'mismatch' && calls === 2) {
        const bytes = fs.readFileSync(target)
        bytes[0] ^= 1
        fs.writeFileSync(target, bytes)
      }
      if (kind === 'cancel' && calls === 2) controller.abort()
      if (kind === 'changed' && calls === 4) save(project, { name: '搬家时改的' })
      return result
    })
    const text = { full: /空间不够/, mismatch: /核对不一致/, cancel: /已取消/, changed: /有文件变了/ }[kind]
    await expect(f.move(f.b, { signal: controller.signal })).rejects.toThrow(text)
    if (kind === 'changed') before['xm-account/user-7/projects/p1/project.json'] = hash(fs.readFileSync(project))
    await stillUsesTheOldFolder(f, before)
    vi.restoreAllMocks()
    await f.move(f.b)
    expect(works(f.account(f.b))).toEqual(works(f.account(f.a)))
  })

  it('waits for work that is still being generated', async () => {
    const f = fixture()
    await f.deliver()
    f.busy.mockReturnValue(true)
    await expect(f.move(f.b)).rejects.toThrow(/正在生成/)
    f.busy.mockReturnValue(false)
    await f.move(f.b)
  })

  it('refuses before writing the journal when there is not enough room', async () => {
    const f = fixture()
    await f.deliver()
    const readSpace = async () => ({ availableBytes: 1024, totalBytes: 2048, measuredPath: f.b, deviceId: null })
    await expect(f.move(f.b, { readSpace })).rejects.toThrow(/空间不够/)
    expect(fs.existsSync(f.transaction)).toBe(false)
  })

  // Ending the login makes every later check fail, so nothing can be cleaned up,
  // exactly as when the power goes at that point.
  function cutPower(f: ReturnType<typeof fixture>, step: 'copy' | 'verified' | 'aside' | 'placed' | 'switched') {
    const stop = () => { f.expire(); throw new Error('power cut') }
    if (step === 'copy') {
      const copy = bounded.copyBoundedFileExclusive
      let calls = 0
      vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementation(async (source, target, ...rest) => {
        if (++calls < 3) return copy(source, target, ...rest)
        fs.writeFileSync(target, 'half')
        return stop()
      })
      return
    }
    const publish = recoveryFiles.publishRecoveryDirectory
    if (step === 'switched') {
      const write = recoveryFiles.writeRecoveryJson
      vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) =>
        path.basename(file) === 'commit.json' ? stop() : write(file, ...rest))
      return
    }
    vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementation((stage, target, check) => {
      const aside = target.endsWith('.previous')
      if (step === 'verified') return stop()
      publish(stage, target, check)
      if (step === 'aside' ? aside : !aside) stop()
    })
  }

  it('names the old file that cannot be read instead of blaming the new place', async () => {
    const f = fixture()
    await f.deliver()
    const digest = bounded.readBoundedFileDigest
    vi.spyOn(bounded, 'readBoundedFileDigest').mockImplementation(async (file, ...rest) => {
      if (file.startsWith(f.a) && file.endsWith('asset.png')) throw Object.assign(new Error('EIO: ' + file), { code: 'EIO' })
      return digest(file, ...rest)
    })
    await expect(f.move(f.b)).rejects.toThrow(/^文件「asset\.png（在文件夹 [a-f0-9-]{36} 里）」读不出来/)
    vi.restoreAllMocks()
    vi.spyOn(bounded, 'copyBoundedFileExclusive').mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    await expect(f.move(f.b)).rejects.toThrow('新位置写不进去')
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('says which disk went away while copying', async () => {
    const f = fixture()
    await f.deliver()
    vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementationOnce(async () => {
      fs.renameSync(f.a, f.a + '-unplugged')
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    await expect(f.move(f.b)).rejects.toThrow('原来的硬盘断开了')
    fs.renameSync(f.a + '-unplugged', f.a)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('goes on without a disk that is gone, and opens its works again once it is back', async () => {
    const f = fixture()
    await f.deliver()
    await expect(f.manager.mediaRoots.replaceLost(7, f.b)).rejects.toThrow(/还在/)
    expect(fs.existsSync(f.b)).toBe(false)
    const [before, lost] = [tree(f.a), f.markerOf(f.a)]
    fs.renameSync(f.a, f.a + '-unplugged')
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    await f.manager.mediaRoots.replaceLost(7, f.b)
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b), fallbackRootIds: [lost] })
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    // Still to be fetched: goes to the new folder. Already on the lost disk: not there, and never submitted again.
    const submitted = f.fetchImpl.mock.calls.length
    expect(await f.service().resumeVideoTask(1, 7, 'two')).toMatchObject({ taskId: 'two' })
    await expect(f.service().resumeVideoTask(1, 7, 'one')).rejects.toThrow(/待核对/)
    expect(f.fetchImpl.mock.calls.slice(submitted).every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true)
    fs.renameSync(f.a + '-unplugged', f.a)
    await f.login()
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
    expect(await f.service(f.classic()).resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
    expect(tree(f.a)).toEqual(before)
    // A later change of folder and a new installation both keep working from here.
    await f.move(f.c)
    fs.rmSync(f.userData, { recursive: true })
    const again = fixture(f.base)
    await again.login()
    await again.manager.mediaRoots.adopt(7, again.c)
    expect(await again.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it.each(['building', 'verified'] as const)('continues a replacement of a lost disk after a power cut without the old disk (%s)', async (step) => {
    const f = fixture()
    await f.deliver()
    const lost = f.markerOf(f.a)
    fs.renameSync(f.a, f.a + '-unplugged')
    if (step === 'building') {
      const write = recoveryFiles.writeRecoveryJson
      vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
        if (path.basename(file) !== 'manifest.json') return write(file, ...rest)
        f.expire()
        throw new Error('power cut')
      })
    } else cutPower(f, step)
    await expect(f.manager.mediaRoots.replaceLost(7, f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    await f.manager.mediaRoots.continueMove(7)
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b), fallbackRootIds: [lost] })
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(await f.service().resumeVideoTask(1, 7, 'two')).toMatchObject({ taskId: 'two' })
    fs.renameSync(f.a + '-unplugged', f.a)
    await f.login()
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
  })

  it('goes back to the old disk when it returned before the replacement was continued', async () => {
    const f = fixture()
    await f.deliver()
    fs.renameSync(f.a, f.a + '-unplugged')
    cutPower(f, 'verified')
    await expect(f.manager.mediaRoots.replaceLost(7, f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.a + '-unplugged', f.a)
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/还在/)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(f.table()).toMatchObject({ generation: 1, activeRootId: f.markerOf(f.a) })
  })

  it.each([false, true])('brings the old works along when going back to a disk that was given up (by way of a third folder: %s)', async (detour) => {
    const f = fixture()
    await f.deliver()
    // Something without a receipt, as a new picture or a history copy would be.
    const made = randomUUID()
    const relativePath = 'copies/v1/' + made + '.png'
    save(path.join(f.account(f.a), relativePath), png)
    const root = f.markerOf(f.a)
    save(path.join(f.account(f.a), 'objects', 'v1', made.slice(0, 2), made + '.json'), {
      version: 1, siteId: 'solov', userId: '7', rootId: root, generation: 1, objectId: made, revision: 1, relativePath,
      bytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), deleted: false, source: null,
    })
    const before = works(f.account(f.a))
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.replaceLost(7, f.b)
    await f.login()
    await f.service().resumeVideoTask(1, 7, 'two')
    fs.renameSync(f.a + '-unplugged', f.a)
    await f.login()
    // Entered in the catalogue in use as soon as the disk is back.
    expect(rows(f.account(f.b)).find((row) => row.objectId === made)).toMatchObject({ generation: 2, source: { rootId: root, relativePath } })
    if (detour) await f.move(f.c)
    expect(await f.move(f.a)).toMatchObject({ missing: 0 })
    expect(works(f.account(f.a))).toMatchObject(before)
    for (const id of ['one', 'two']) {
      expect(await f.service().resumeVideoTask(1, 7, id)).toMatchObject({ taskId: id })
      expect(await f.service(f.classic()).resumeVideoTask(1, 7, id)).toMatchObject({ taskId: id })
    }
    expect(rows(f.account(f.a)).find((row) => row.objectId === made)).toMatchObject({ generation: detour ? 4 : 3, source: null })
    expect(f.fetchImpl.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true)
  })

  it.each([false, true])('asks before it uses a returning work that was edited meanwhile (after a lost disk: %s)', async (gone) => {
    const f = fixture()
    await f.deliver()
    const { relativePath } = rows(f.account(f.a)).find((row) => row.relativePath.endsWith('.mp4'))
    const file = (root: string) => path.join(f.account(root), relativePath)
    if (gone) {
      fs.renameSync(f.a, f.a + '-unplugged')
      await f.manager.mediaRoots.replaceLost(7, f.b)
      fs.renameSync(f.a + '-unplugged', f.a)
    } else {
      await f.move(f.b)
      fs.unlinkSync(file(f.b))
    }
    const edited = fs.readFileSync(file(f.a))
    edited[edited.length - 1] ^= 1
    fs.writeFileSync(file(f.a), edited)
    await expect(f.move(f.a)).rejects.toThrow(/跟当初保存的不一样/)
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b) })
    await f.move(f.a, { acceptChanged: true })
    expect(fs.readFileSync(file(f.a))).toEqual(edited)
  })

  it('does not bring back on an ordinary return what was removed meanwhile', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    fs.unlinkSync(path.join(f.account(f.b), 'projects', 'p1', 'project.json'))
    await f.move(f.a)
    expect(fs.existsSync(path.join(f.account(f.a), 'projects', 'p1', 'project.json'))).toBe(false)
  })

  it('goes on to the newer folder after an older one was picked first, with what was made since', async () => {
    const previous = fixture()
    await previous.deliver()
    await previous.move(previous.b)
    fs.rmSync(previous.userData, { recursive: true })
    const f = fixture(previous.base)
    await f.login()
    await f.manager.mediaRoots.adopt(7, f.a)
    // Made after the new installation, in the older folder.
    save(path.join(f.account(f.a), 'projects', 'p2', 'project.json'), { name: '新的' })
    expect(await f.manager.mediaRoots.inspect(7, f.b)).toMatchObject({ kind: 'rebuild' })
    await f.manager.mediaRoots.adopt(7, f.b)
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b), fallbackRootIds: [f.markerOf(f.a)] })
    expect(fs.existsSync(path.join(f.account(f.b), 'projects', 'p2', 'project.json'))).toBe(true)
    expect(fs.existsSync(path.join(f.account(f.b), 'projects', 'p1', 'project.json'))).toBe(true)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    // Never the other way round.
    await expect(f.manager.mediaRoots.adopt(7, f.a)).rejects.toThrow(/不是最近使用/)
  })

  it('keeps an unfinished download when the change to a new disk does not go through', async () => {
    const f = fixture()
    await f.deliver()
    const online = f.fetchImpl.getMockImplementation()!
    f.fetchImpl.mockImplementation(async (input, init) => String(input).endsWith('/content') ? new Response('gone', { status: 404 }) : online(input, init))
    await expect(f.service().resumeVideoTask(1, 7, 'two')).rejects.toThrow()
    f.fetchImpl.mockImplementation(online)
    const attempts = async () => (await f.records()).map((record) => record.attempt)
    const before = await attempts()
    fs.renameSync(f.a, f.a + '-unplugged')
    vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementationOnce(() => { throw new Error('stop') })
    await expect(f.manager.mediaRoots.replaceLost(7, f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(await attempts()).toEqual(before)
    fs.renameSync(f.a + '-unplugged', f.a)
    await f.login()
    f.fetchImpl.mockImplementation(online)
    expect(await f.service().resumeVideoTask(1, 7, 'two')).toMatchObject({ taskId: 'two' })
  })

  it('takes back a download that was on its way to the lost disk', async () => {
    const f = fixture()
    await f.deliver()
    const online = f.fetchImpl.getMockImplementation()!
    f.fetchImpl.mockImplementation(async (input, init) => String(input).endsWith('/content') ? new Response('gone', { status: 404 }) : online(input, init))
    await expect(f.service().resumeVideoTask(1, 7, 'two')).rejects.toThrow()
    f.fetchImpl.mockImplementation(online)
    expect((await f.records()).some((record) => record.attempt)).toBe(true)
    await fs.promises.rm(f.a, { recursive: true })
    await f.manager.mediaRoots.replaceLost(7, f.b)
    await f.login()
    expect(await f.service().resumeVideoTask(1, 7, 'two')).toMatchObject({ taskId: 'two' })
  })

  it('does not bring back what was removed between an interruption and its continuation', async () => {
    const f = fixture()
    await f.deliver()
    const project = (root: string) => path.join(f.account(root), 'projects', 'p1', 'project.json')
    cutPower(f, 'verified')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.unlinkSync(project(f.a))
    await f.manager.mediaRoots.continueMove(7)
    expect(fs.existsSync(project(f.b))).toBe(false)
    expect(works(f.account(f.b))).toEqual(works(f.account(f.a)))
  })

  it('does not promise the old folder when the way back failed as well', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'copy')
    await expect(f.move(f.b)).rejects.toThrow('搬家停在一半，还没有退回原来的文件夹。请先选择继续或取消。')
    vi.restoreAllMocks()
    expect((await f.login()).mediaRoot).toBe('moving')
  })

  it.each(['copy', 'verified', 'aside', 'placed'] as const)('waits for the customer after a power cut (%s), then continues or cancels', async (step) => {
    const f = fixture()
    await f.deliver()
    // Going back to a used folder is the harder case: it has old contents.
    await f.move(f.b)
    const [oldA, oldB] = [tree(f.a), tree(f.b)]
    cutPower(f, step)
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b) })
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    // Neither version delivers anything in between.
    await expect(f.service(f.classic()).resumeVideoTask(1, 7, 'two')).rejects.toThrow(/待核对/)
    await expect(f.move(f.c)).rejects.toThrow(/还没有完成/)
    await f.manager.mediaRoots.cancelMove(7)
    expect(tree(f.a)).toEqual(oldA)
    expect(tree(f.b)).toEqual(oldB)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })

    cutPower(f, step)
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    expect(await f.manager.mediaRoots.continueMove(7)).toMatchObject({ files: 4, missing: 0 })
    expect(f.table()).toMatchObject({ generation: 3, activeRootId: f.markerOf(f.a) })
    expect(works(f.account(f.a))).toEqual(works(f.account(f.b)))
    expect(tree(f.b)).toEqual(oldB)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('completes on its own when only the last note was missing, without copying again', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'switched')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(f.table()).toMatchObject({ generation: 2 })
    f.expire()
    await expect(f.manager.mediaRoots.cancelMove(7)).rejects.toThrow(/已经换到新文件夹/)
    const copy = vi.spyOn(bounded, 'copyBoundedFileExclusive')
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(copy).not.toHaveBeenCalled()
    expect(fs.existsSync(f.transaction)).toBe(false)
    await f.service().resumeVideoTask(1, 7, 'two')
  })

  it('returns to the old folder when the new disk is gone at the very last step', async () => {
    const f = fixture()
    await f.deliver()
    const [table, before] = [f.table(), tree(f.a)]
    cutPower(f, 'switched')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.b, f.b + '-unplugged')
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/没有找到/)
    await f.manager.mediaRoots.cancelMove(7)
    expect(f.table()).toEqual(table)
    expect(tree(f.a)).toEqual(before)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    // The next change works as usual, also into the disk that came back.
    fs.renameSync(f.b + '-unplugged', f.b)
    expect(await f.move(f.b)).toMatchObject({ missing: 0 })
    expect(await f.move(f.c)).toMatchObject({ missing: 0 })
    expect(works(f.account(f.c))).toEqual(works(f.account(f.a)))
  })

  it('finishes on its own when the disk of the last step is connected again', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'switched')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.login()
    fs.renameSync(f.b + '-unplugged', f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b) })
  })

  it('lets the customer give up when the new disk is gone, and never pauses the account for good', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'copy')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.login()
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/没有找到/)
    await f.manager.mediaRoots.cancelMove(7)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('stops for good on a journal it cannot read, without touching either folder', async () => {
    const f = fixture()
    await f.deliver()
    const before = tree(f.a)
    save(f.transaction, { version: 1 })
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    await expect(f.manager.mediaRoots.cancelMove(7)).rejects.toThrow(/无法核对/)
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/无法核对/)
    expect(tree(f.a)).toEqual(before)
    expect(fs.existsSync(f.transaction)).toBe(true)
  })

  it('refuses links, nested folders, foreign folders and copies of a used folder', async () => {
    const f = fixture()
    await f.deliver()
    await expect(f.move(f.a)).rejects.toThrow(/现在用的/)
    await expect(f.move(path.join(f.a, 'inside'))).rejects.toThrow(/互相包含/)
    save(path.join(f.b, '照片.jpg'), png)
    await expect(f.move(f.b)).rejects.toThrow(/已有别的文件/)
    copyTree(f.a, f.c)
    await expect(f.move(f.c)).rejects.toThrow(/复制件/)
    const linked = path.join(f.base, 'linked')
    fs.mkdirSync(path.join(f.base, 'outside'))
    fs.symlinkSync(path.join(f.base, 'outside'), linked, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(f.move(linked)).rejects.toThrow()
    expect(fs.readdirSync(path.join(f.base, 'outside'))).toEqual([])
    const target = path.join(f.base, 'new')
    fs.linkSync(path.join(f.account(f.a), 'projects', 'p1', 'project.json'), path.join(f.account(f.a), 'projects', 'p1', 'second.json'))
    await expect(f.move(target)).rejects.toThrow(/链接文件/)
    expect(fs.existsSync(f.transaction)).toBe(false)
  })

  it('does not follow the new folder when it is swapped for a link during the copy', async () => {
    const f = fixture()
    await f.deliver()
    const outside = path.join(f.base, 'outside')
    fs.mkdirSync(outside)
    const copy = bounded.copyBoundedFileExclusive
    let swapped = false
    vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementation(async (...args) => {
      const result = await copy(...args)
      if (!swapped) {
        swapped = true
        fs.renameSync(f.b, f.b + '-away')
        fs.symlinkSync(outside, f.b, process.platform === 'win32' ? 'junction' : 'dir')
      }
      return result
    })
    await expect(f.move(f.b)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
    expect(f.table()).toMatchObject({ generation: 1 })
  })

  const loseCredential = (account: string) => {
    const moves = path.join(account, 'moves', 'v1')
    for (const id of fs.readdirSync(moves)) fs.rmSync(path.join(moves, id, 'commit.json'))
  }

  it('writes the credential of the folder in use again when a power cut took it', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const before = tree(f.account(f.b))
    loseCredential(f.account(f.b))
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.account(f.b))).toEqual(before)
  })

  it('keeps a used folder that lost its credential, however many changes ago and with nothing new in it', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.c)
    await f.move(f.a)
    loseCredential(f.account(f.b))
    const before = tree(f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.b)).toEqual(before)
  })

  it.each(['the last one', 'an earlier one'] as const)('never clears a used folder that lost its credential (%s)', async (which) => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    loseCredential(f.account(f.b))
    await f.make(1)
    save(path.join(f.account(f.b), 'assets', '客户放的.txt'), Buffer.from('mine'))
    await f.move(f.c)
    if (which === 'an earlier one') await f.move(f.a)
    const before = tree(f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.b)).toEqual(before)
  })

  it('keeps works that were made in a folder without credential before its disk was gone', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    loseCredential(f.account(f.b))
    await f.make(2)
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.manager.mediaRoots.replaceLost(7, f.c)
    fs.renameSync(f.b + '-unplugged', f.b)
    const before = tree(f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.b)).toEqual(before)
    expect(rows(f.account(f.c)).length).toBe(rows(f.account(f.b)).length)
  })

  it.each(['copy', 'verified', 'aside', 'placed'] as const)('takes back a cancelled move once its missing target is connected again (%s)', async (step) => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const [oldA, oldB] = [tree(f.a), tree(f.b)]
    cutPower(f, step)
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.cancelMove(7)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    fs.renameSync(f.a + '-unplugged', f.a)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.a)).toEqual(oldA)
    expect(tree(f.b)).toEqual(oldB)
    await f.move(f.a)
    expect(f.table()).toMatchObject({ generation: 3, activeRootId: f.markerOf(f.a) })
  })

  it.each(['copy', 'placed'] as const)('uses a new folder again after its move was cancelled without it (%s)', async (step) => {
    const f = fixture()
    await f.deliver()
    cutPower(f, step)
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.manager.mediaRoots.cancelMove(7)
    fs.renameSync(f.b + '-unplugged', f.b)
    await f.login()
    await f.move(f.b)
    expect(works(f.account(f.b))).toEqual(works(f.account(f.a)))
    expect(fs.readdirSync(path.dirname(f.account(f.b)))).toEqual(['user-7'])
  })

  it('never takes a folder apart that a finished move uses or used', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.a)
    await f.move(f.c)
    const before = [f.a, f.b, f.c].map(tree)
    await f.login()
    expect([f.a, f.b, f.c].map(tree)).toEqual(before)
  })

  it('respects a lock held by another process, and recovers when that process is killed', async () => {
    const f = fixture()
    await f.deliver()
    const lock = path.join(f.account(f.a), '.canvas.lock')
    const child = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync(process.argv[1], { timeout: 0 })
      db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE; PRAGMA user_version=0')
      console.log('held'); setInterval(() => {}, 1000)
    `, lock], { stdio: ['ignore', 'pipe', 'ignore'] })
    try {
      await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', reject) })
      await expect(f.move(f.b)).rejects.toThrow(/正在找回/)
      expect(fs.existsSync(f.transaction)).toBe(false)
    } finally {
      const gone = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGKILL')
      await gone
    }
    await f.move(f.b)
    expect(f.table()).toMatchObject({ generation: 2 })
  })
})

describe('finding the media folder again', () => {
  it('follows the same folder when the system numbers its disks differently', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const table = f.table()
    save(path.join(f.registry, 'roots.json'), {
      ...table, locations: table.locations.map((entry: object) => ({ ...entry, volumeId: '9999999' })),
    })
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(f.table()).toEqual(table)
    save(path.join(f.account(f.b), 'manifest.json'), { ...read(path.join(f.account(f.b), 'manifest.json')), generation: 9 })
    save(path.join(f.registry, 'roots.json'), {
      ...table, locations: table.locations.map((entry: object) => ({ ...entry, volumeId: '9999999' })),
    })
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
  })

  it('neither follows nor accepts a disk that was restored from an old image', async () => {
    const f = fixture()
    await f.deliver()
    copyTree(f.a, f.c)
    await f.service().resumeVideoTask(1, 7, 'two')
    fs.rmSync(f.a, { recursive: true })
    // The image at the recorded place, its disk with another number.
    copyTree(f.c, f.a)
    const table = f.table()
    save(path.join(f.registry, 'roots.json'), {
      ...table, locations: table.locations.map((entry: object) => ({ ...entry, volumeId: '9999999' })),
    })
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    fs.rmSync(f.a, { recursive: true })
    await expect(f.manager.mediaRoots.adopt(7, f.c)).rejects.toThrow(/缺少后来的作品/)
  })

  it('does not take an old copy on its own, says what it lacks, and returns to the newer folder', async () => {
    const f = fixture()
    await f.deliver()
    await f.login()
    copyTree(f.a, f.c)
    const before = rows(f.account(f.a)).length
    await f.make(5)
    fs.mkdirSync(path.dirname(f.b))
    fs.renameSync(f.a, f.b)
    copyTree(f.c, f.a)
    fs.rmSync(f.c, { recursive: true })
    const table = f.table()
    save(path.join(f.registry, 'roots.json'), {
      ...table, locations: table.locations.map((entry: object) => ({ ...entry, volumeId: '9999999' })),
    })
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    expect(await f.manager.mediaRoots.describe(7)).toMatchObject({ directory: null, missingWorks: 5 })
    expect(await f.manager.mediaRoots.inspect(7, f.a)).toEqual({ kind: 'moved', works: before, missing: 5 })
    await expect(f.manager.mediaRoots.adopt(7, f.a)).rejects.toThrow(/缺少后来的作品，一共 5 件/)
    // The customer knows and goes on with it, and finds the newer one afterwards.
    await f.manager.mediaRoots.adopt(7, f.a, 5)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    await f.manager.mediaRoots.adopt(7, f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect((await f.manager.mediaRoots.describe(7)).directory).toBe(f.b)
    expect(rows(f.account(f.b))).toHaveLength(before + 5)
    await expect(f.manager.mediaRoots.adopt(7, f.a, 5)).rejects.toThrow(/复制件/)
  })

  it('does not count a work twice that is saved while the works are being counted', async () => {
    const f = fixture()
    await f.deliver()
    await f.login()
    // With the lock neither side gets to wait for the other, so both waits end on their own.
    const moment = () => new Promise<void>((resolve) => { setTimeout(resolve, 600) })
    const step = () => {
      let done: () => void = () => undefined
      return { reached: new Promise<void>((resolve) => { done = resolve }), done: () => done() }
    }
    const [saved, counted] = [step(), step()]
    const write = recoveryFiles.writeRecoveryJson
    vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (...args) => {
      await write(...args)
      if (!/objects.v1.[a-f0-9]{2}.[a-f0-9-]{36}\.json$/.test(args[0])) return
      saved.done()
      await Promise.race([counted.reached, moment()])
    })
    const record = knownWorks.recordKnownWorks
    let made: Promise<void> | undefined
    vi.spyOn(knownWorks, 'recordKnownWorks').mockImplementationOnce(async (...args) => {
      made = f.make(1)
      await Promise.race([saved.reached, moment()])
      await record(...args)
      counted.done()
    })
    expect(await f.manager.takeOver(7)).toMatchObject({ mediaRoot: 'ready' })
    await made
    vi.restoreAllMocks()
    expect(await f.manager.mediaRoots.inspect(7, f.a)).toMatchObject({ missing: 0 })
  })

  it('knows after a change to a new place that nothing is missing there', async () => {
    const f = fixture()
    await f.deliver()
    await f.make(3)
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.replaceLost(7, f.b)
    await f.login()
    fs.mkdirSync(path.dirname(f.c))
    fs.renameSync(f.b, f.c)
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    expect(await f.manager.mediaRoots.inspect(7, f.c)).toMatchObject({ missing: 0 })
    await f.manager.mediaRoots.adopt(7, f.c)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('finds an earlier folder again when only its own disk got another number', async () => {
    const f = fixture()
    await f.deliver()
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.replaceLost(7, f.b)
    await f.login()
    const table = f.table()
    save(path.join(f.registry, 'roots.json'), {
      ...table, locations: table.locations.map((entry: { rootId: string }) =>
        entry.rootId === table.activeRootId ? entry : { ...entry, volumeId: '9999999' }),
    })
    fs.renameSync(f.a + '-unplugged', f.a)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
    expect(f.table()).toEqual(table)
  })

  it('accepts the active folder at a new path, but neither an older folder nor a copy', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    copyTree(f.b, f.c)
    await expect(f.manager.mediaRoots.adopt(7, f.c)).rejects.toThrow(/复制件/)
    fs.rmSync(f.c, { recursive: true })
    const before = tree(f.b)
    fs.renameSync(f.b, f.c)
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    await expect(f.manager.mediaRoots.adopt(7, f.a)).rejects.toThrow(/不是最近使用/)
    expect(await f.manager.mediaRoots.inspect(7, f.c)).toEqual({ kind: 'moved', works: 2, missing: 0 })
    await f.manager.mediaRoots.adopt(7, f.c)
    expect(tree(f.c)).toEqual(before)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
  })

  it('rebuilds a lost table from the newest folder only', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.service().resumeVideoTask(1, 7, 'two')
    const table = f.table()
    fs.rmSync(f.registry, { recursive: true })
    await expect(f.manager.chooseFirstRoot(7, f.c)).rejects.toThrow(/记录丢失/)
    await expect(f.manager.mediaRoots.adopt(7, f.a)).rejects.toThrow(/缺少后来的作品/)
    expect(await f.manager.mediaRoots.inspect(7, f.b)).toEqual({ kind: 'rebuild', works: 3, missing: 0 })
    expect(fs.existsSync(f.registry)).toBe(false)
    await f.manager.mediaRoots.adopt(7, f.b)
    expect(f.table()).toEqual(table)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('restores every work after a fresh installation, and refuses a folder without its move credential', async () => {
    const previous = fixture()
    await previous.deliver()
    await previous.move(previous.b)
    fs.rmSync(previous.userData, { recursive: true })
    const f = fixture(previous.base)
    expect(await f.login()).toMatchObject({ created: true, mediaRoot: 'missing' })
    await expect(f.manager.chooseFirstRoot(7, f.b)).rejects.toThrow(/找回原文件夹/)
    const moves = path.join(f.account(f.b), 'moves', 'v1')
    const commit = path.join(moves, fs.readdirSync(moves)[0], 'commit.json')
    const raw = fs.readFileSync(commit)
    fs.unlinkSync(commit)
    await expect(f.manager.mediaRoots.adopt(7, f.b)).rejects.toThrow(/不完整/)
    fs.writeFileSync(commit, raw)
    await f.manager.mediaRoots.adopt(7, f.b)
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b), fallbackRootIds: [f.markerOf(f.a)] })
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })
})

describe('saving a history copy into the media folder', () => {
  it('uses the real folder and catalogue, moves with it, and refuses an outdated target', async () => {
    const f = fixture()
    await f.deliver()
    const { origin } = accountRealms['xm-account']
    const context: VaultContext = {
      identity: { siteId: 'solov', realmId: 'xm-account', accountOrigin: origin, userId: '7', sessionRevision: 1 },
      userData: f.userData, legacyOutputRoot: path.join(f.base, 'works'), assertCurrent() {},
    }
    const target = await openVaultCopyTarget(f.manager.capture(7))
    expect(target.customRoot).toBe(f.a)
    const copy = pinVaultCopy(context, target)
    const files = [{ path: 'assets/' + randomUUID() + '.png', bytes: png }]
    const record = await copy.publish({ files, content: JSON.stringify({ copyId: copy.copyId }) })
    expect(rows(f.account(f.a)).find((row) => row.objectId === copy.copyId)).toMatchObject({ relativePath: record.relativePath, source: null })
    await f.move(f.b)
    expect(works(f.account(f.b))[record.relativePath]).toBe(record.sha256)
    expect(() => target.assertActive()).toThrow()
    expect(() => pinVaultCopy(context, target)).toThrow()
  })
})
