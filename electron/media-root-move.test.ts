import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as bounded from './bounded-file'
import { tryRecoveryLock } from './recovery-lock'
import * as recoveryFiles from './recovery-files'
import { now, mp4, png, hash, folders, removeMediaFolders, save, read, tree, fixture, rows, works, stillUsesTheOldFolder, cutPower } from './media-root-move.test-support'

afterEach(removeMediaFolders)

describe('changing the media folder', () => {
  it('gets the size from the same file snapshot in each of the three source listings', async () => {
    const f = fixture()
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.a)
    const file = path.join(f.account(f.a), 'projects', 'p1', 'project.json')
    save(file, { name: '海浪' })
    const bytes = fs.statSync(file).size
    const lookups = vi.spyOn(fs, 'lstatSync')
    const listings: boolean[][] = []
    function recordListing() {
      listings.push(lookups.mock.calls.filter(([name]) => name === file).map(([, options]) => options?.bigint === true))
      lookups.mockClear()
    }
    const moved = await f.move(f.b, {
      readSpace: async () => { recordListing(); return null },
      onProgress: ({ files }) => {
        if (files === 0) recordListing()
        else lookups.mockClear() // Copying has its own independent identity checks.
      },
    })
    recordListing()
    expect(moved).toMatchObject({ files: 1, bytes })
    expect(listings).toEqual([[true], [true], [true]])
  })

  it('moves everything twice, keeps both old folders whole, and stays readable by 0.2.28', async () => {
    const f = fixture()
    await f.deliver()
    const before = tree(f.a)
    const saved = works(f.account(f.a))
    const progress = vi.fn()
    const result = await f.move(f.b, { onProgress: progress })
    expect(result).toEqual({ files: 4, bytes: expect.any(Number), missing: 0, differing: 0, changed: 0, leftBehind: 1 })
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
  it('refuses a same-size replacement with the original timestamp between the copy and the switch', async () => {
    const f = fixture()
    await f.manager.takeOver(7)
    await f.manager.chooseFirstRoot(7, f.a)
    const file = path.join(f.account(f.a), 'projects', 'p1', 'project.json')
    const time = new Date('2026-01-01T00:00:00Z')
    save(file, { name: '海浪' })
    fs.utimesSync(file, time, time)
    const before = fs.statSync(file, { bigint: true })
    await expect(f.move(f.b, {
      onProgress: ({ files }) => {
        if (files !== 1) return
        fs.renameSync(file, path.join(f.base, 'original.json'))
        save(file, { name: '沙滩' })
        fs.utimesSync(file, time, time)
      },
    })).rejects.toThrow(/有文件变了/)
    expect(fs.statSync(file, { bigint: true })).toMatchObject({ size: before.size, mtimeNs: before.mtimeNs })
    expect(read(file)).toEqual({ name: '沙滩' })
    expect(f.table()).toMatchObject({ generation: 1, activeRootId: f.markerOf(f.a) })
    expect(fs.existsSync(f.transaction)).toBe(false)
  })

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
    expect(await f.move(f.a, { acceptChanged: true })).toMatchObject({ changed: 1, differing: 0 })
    expect(fs.readFileSync(file(f.a))).toEqual(edited)
  })

  it('says how many works were edited, before and after the customer agrees', async () => {
    const f = fixture()
    await f.deliver()
    const edited = rows(f.account(f.a)).map((row) => path.join(f.account(f.a), row.relativePath))
    for (const file of edited) fs.appendFileSync(file, 'edited')
    await expect(f.move(f.b)).rejects.toThrow('」等 ' + edited.length + ' 件跟当初保存的不一样')
    expect(await f.move(f.b, { acceptChanged: true })).toMatchObject({ changed: edited.length })
  })

  it('tells a file of another size apart from one that is gone', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const [one, two] = rows(f.account(f.b)).map((row) => row.relativePath as string)
    for (const relative of [one, two]) fs.unlinkSync(path.join(f.account(f.b), relative))
    fs.appendFileSync(path.join(f.account(f.a), one), 'edited')
    fs.unlinkSync(path.join(f.account(f.a), two))
    expect(await f.move(f.a)).toMatchObject({ missing: 2, differing: 1, changed: 0 })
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
})
