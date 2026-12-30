import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as recoveryFiles from './recovery-files'
import * as knownWorks from './media-root-known-works'
import { listDefaultMediaRootFolders, mediaRootFolderName, suggestMediaRootFolders } from './media-root-choice'
import { createMediaStorageService } from './media-storage/media-storage-service'
import { configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import { accountRealms } from './realm-account'
import type { VaultContext } from './vault-context'
import { pinVaultCopy } from './vault-copy'
import { openVaultCopyTarget } from './vault-copy-target'
import { png, removeMediaFolders, save, read, tree, fixture, rows, copyTree, works } from './media-root-move.test-support'

afterEach(removeMediaFolders)

describe.runIf(process.platform === 'win32')('default media folders after a Windows profile move', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  function movedProfile(f: ReturnType<typeof fixture>, ancestor = false) {
    const link = path.join(f.base, 'profile')
    const moved = path.dirname(f.a)
    const home = ancestor ? path.join(link, 'me') : link
    const realHome = ancestor ? path.join(moved, 'me') : moved
    fs.mkdirSync(realHome, { recursive: true })
    fs.symlinkSync(moved, link, 'junction')
    configureRelocatedFolderAccess('same-user', { homeDirectory: home })
    const mount = path.parse(f.base).root
    const choice = {
      platform: 'win32' as const, home, userData: f.userData, env: { SystemDrive: mount.slice(0, 2) },
      media: { localVolumes: async () => [mount] },
      readSpace: async (measuredPath: string) => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 20 * 1024 ** 3, measuredPath, deviceId: null }),
    }
    return { choice, directory: path.join(realHome, mediaRootFolderName) }
  }

  it.each([false, true])('checks and creates the default in the real home (ancestor moved: %s)', async (ancestor) => {
    const f = fixture()
    const { choice, directory } = movedProfile(f, ancestor)
    await f.login()
    const defaults = await listDefaultMediaRootFolders(choice)
    expect(await f.manager.mediaRoots.findEarlier(7, defaults)).toEqual({ present: false, usable: null })
    expect(defaults).toEqual([directory])
    expect(fs.existsSync(directory)).toBe(false)
    const [place] = await suggestMediaRootFolders(choice)
    expect(place.directory).toBe(directory)
    await f.manager.chooseFirstRoot(7, place.directory)
    expect((await f.manager.mediaRoots.describe(7)).directory).toBe(directory)
  })

  it.each(['none', 'original', 'real'])('checks both sync paths without a space reading (OneDrive: %s)', async (syncPath) => {
    const f = fixture()
    const { choice, directory } = movedProfile(f)
    const oneDrive = syncPath === 'original' ? choice.home : syncPath === 'real' ? path.dirname(directory) : undefined
    const synced = oneDrive !== undefined
    const host = createMediaStorageService({
      recovery: f.manager, getLease: () => ({ siteId: 'xm', userId: 7, sessionRevision: 1 }),
      choice: {
        ...choice, readSpace: async () => null,
        env: { ...choice.env, OneDrive: oneDrive },
      },
      pickFolder: async () => null, openDirectory: async () => {}, onFolderReady() {},
    })
    try {
      await host.onAccountChanged()
      expect(await host.service.getState()).toMatchObject({
        ok: true, data: {
          state: synced ? 'missing' : 'ready', createdByDefault: !synced,
          displayLocation: synced ? null : expect.stringContaining('个人文件夹'),
        },
      })
      expect(fs.existsSync(directory)).toBe(!synced)
    } finally {
      host.dispose()
    }
  })

  it('does not mistake a changed junction target for an empty home', async () => {
    const f = fixture()
    const { choice } = movedProfile(f)
    const other = path.join(f.base, 'other')
    fs.mkdirSync(other)
    fs.unlinkSync(choice.home)
    fs.symlinkSync(other, choice.home, 'junction')
    const defaults = await listDefaultMediaRootFolders(choice)
    expect(await f.manager.mediaRoots.findEarlier(7, defaults)).toEqual({ present: true, usable: null })
    expect(fs.readdirSync(other)).toEqual([])
  })

  it('offers real earlier works and keeps an unreadable catalogue blocking automatic creation', async () => {
    const f = fixture()
    await f.deliver()
    const { choice } = movedProfile(f)
    const defaults = await listDefaultMediaRootFolders(choice)
    expect(await f.manager.mediaRoots.findEarlier(7, defaults)).toEqual({
      present: true, usable: { directory: f.a, works: 2, boards: 0 },
    })
    fs.writeFileSync(path.join(f.account(f.a), 'manifest.json'), '{')
    expect(await f.manager.mediaRoots.findEarlier(7, defaults)).toEqual({ present: true, usable: null })
  })

  it('never follows a junction at the media folder itself or a profile junction while elevated', async () => {
    const f = fixture()
    const { choice, directory } = movedProfile(f)
    await f.login()
    const other = path.join(f.base, 'other')
    fs.mkdirSync(other)
    fs.symlinkSync(other, directory, 'junction')
    const scan = async () => f.manager.mediaRoots.findEarlier(7, await listDefaultMediaRootFolders(choice))
    expect(await scan()).toEqual({ present: true, usable: null })
    await expect(f.manager.chooseFirstRoot(7, directory)).rejects.toThrow(/目录联接/)
    expect(fs.readdirSync(other)).toEqual([])
    fs.unlinkSync(directory)
    configureRelocatedFolderAccess('trusted-only', { homeDirectory: choice.home })
    expect(await scan()).toEqual({ present: true, usable: null })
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
    expect(await f.manager.mediaRoots.inspect(7, f.a)).toEqual({ kind: 'moved', works: before, boards: 0, missing: 5 })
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

  it('gets back to the newer folder although the older copy has got more new works since', async () => {
    const f = fixture()
    await f.deliver()
    await f.login()
    copyTree(f.a, f.c)
    const before = rows(f.account(f.a)).length
    await f.make(2)
    fs.mkdirSync(path.dirname(f.b))
    fs.renameSync(f.a, f.b)
    await f.login()
    await f.manager.mediaRoots.adopt(7, f.c, 2)
    await f.login()
    await f.make(3)
    const older = tree(f.c)
    expect(await f.manager.mediaRoots.inspect(7, f.b)).toEqual({ kind: 'moved', works: before + 2, boards: 0, missing: 3 })
    await expect(f.manager.mediaRoots.adopt(7, f.b)).rejects.toThrow(/缺少后来的作品，一共 3 件/)
    await f.manager.mediaRoots.adopt(7, f.b, 3)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect((await f.manager.mediaRoots.describe(7)).directory).toBe(f.b)
    expect(tree(f.c)).toEqual(older)
    // And back again: neither folder ever becomes unreachable.
    expect(await f.manager.mediaRoots.inspect(7, f.c)).toMatchObject({ missing: 2 })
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
    expect(await f.manager.mediaRoots.inspect(7, f.c)).toEqual({ kind: 'moved', works: 2, boards: 0, missing: 0 })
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
    expect(await f.manager.mediaRoots.inspect(7, f.b)).toEqual({ kind: 'rebuild', works: 3, boards: 0, missing: 0 })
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
