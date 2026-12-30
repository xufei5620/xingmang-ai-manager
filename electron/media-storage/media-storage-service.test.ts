import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStorageMock } from '../../xingmang/core/mocks/storage-mock'
import { createActiveIdentityReader } from '../active-identity'
import * as bounded from '../bounded-file'
import { tree, works } from '../media-root-move.test-support'
import { resolveRealmDataRoots } from '../realm-data-roots'
import { RecoveryBusy } from '../recovery-account'
import * as recoveryFiles from '../recovery-files'
import { createRecoveryInbox } from '../recovery-inbox'
import { createMediaStorageService, describeStorageLocation, storageCustomerMessage } from './media-storage-service'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { StorageDomainEvent } from '../ui-bridge/core/storage-contract'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Windows scans every new file, so one second is not enough there. */
function eventually(check: () => Promise<unknown>) {
  return vi.waitFor(check, { timeout: 15_000, interval: 25 })
}

function fixture(options: { defaultFolder?: boolean; base?: string } = {}) {
  const base = options.base ?? fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-storage-'))
  if (!options.base) cleanups.push(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const userData = path.join(base, 'app')
  const old = resolveRealmDataRoots(userData, 'xm-account').rootDirectory
  const image = path.join(old, 'ai-unsaved-images', 'user-7', createHash('sha256').update(png).digest('hex') + '.png')
  fs.mkdirSync(path.dirname(image), { recursive: true })
  fs.writeFileSync(image, png)
  if (!options.defaultFolder) {
    // Someone else's folder has the name already, so the choice is the customer's.
    fs.mkdirSync(path.join(base, '星芒AI素材'))
    fs.writeFileSync(path.join(base, '星芒AI素材', '别的.txt'), 'theirs')
  }
  let revision = 1
  let userId: number | null = 7
  let busy = false
  let switching = false
  const identities = createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => revision,
    getSessionState: () => userId === null ? { authenticated: false, account: null } : { authenticated: true, account: { userId } },
  })
  const media = { localVolumes: async () => [path.parse(base).root] }
  const recovery = createRecoveryInbox({
    userData, identities, assertReady() {}, resolveLegacyVideo: async (): Promise<string> => { throw new Error('none') }, media,
    takeover: { hasClassicWork: () => busy, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false },
  })
  // The folder can only be removed once nothing is being fetched into it any more.
  const fetching = new Set<Promise<unknown>>()
  cleanups.push(() => Promise.allSettled(fetching))
  const onFolderReady = vi.fn((id: number) => { fetching.add(recovery.images.flush(id)) })
  const openDirectory = vi.fn(async (_directory: string) => {})
  let picked: string | null = null
  const events: StorageDomainEvent[] = []
  const host = createMediaStorageService({
    recovery, onFolderReady, openDirectory, retryDelayMs: 5,
    getLease: (): UiAccountLease | null => userId === null || switching ? null : { siteId: 'xm', userId, sessionRevision: revision },
    choice: {
      platform: process.platform, home: base, userData, // Windows then suggests the home folder, never a real folder on the test machine's disks.
      env: { ...process.env, SystemDrive: path.parse(base).root.slice(0, 2) }, media,
      readSpace: async () => ({ availableBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }) as never,
    },
    pickFolder: async () => picked,
  })
  cleanups.push(async () => {
    await host.quiesce()
    host.dispose()
  })
  host.service.subscribe((event) => events.push(event))
  const { service } = host
  async function state() {
    const result = await service.getState()
    if (!result.ok) throw new Error(result.error.code)
    return result.data
  }
  async function pick(name: string) {
    picked = path.join(base, name)
    const result = await service.browseForPlace()
    if (!result.ok || !result.data) throw new Error('nothing picked')
    return result.data
  }
  return {
    base, image, host, service, recovery, events, onFolderReady, openDirectory, state, pick,
    setBusy: (value: boolean) => { busy = value },
    setSwitching: (value: boolean) => { switching = value },
    pickNothing: () => { picked = null },
    switchTo: (next: number | null) => { userId = next; revision++ },
  }
}

describe('media storage service', () => {
  it('passes the unremoved copy count and size through to settings', async () => {
    const f = fixture({ defaultFolder: true })
    await f.host.onAccountChanged()
    await f.recovery.images.flush(7)
    const report = { freedBytes: 120, remaining: { count: 2, bytes: 75 } }
    const remove = vi.spyOn(f.recovery.mediaRoots, 'removeOlderCopies').mockResolvedValue(report)
    await expect(f.service.removeOlderCopies()).resolves.toEqual({ ok: true, data: report })
    expect(remove).toHaveBeenCalledExactlyOnceWith(7)
  })

  it('announces a committed delivery once and does not repeat it on reconnect or a later login', async () => {
    const f = fixture({ defaultFolder: true })
    const write = recoveryFiles.writeRecoveryJson
    let noticesAtCommit: number | undefined
    vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (...args) => {
      await write(...args)
      const [, , value] = args
      if (value && typeof value === 'object' && 'phase' in value && value.phase === 'delivered') {
        noticesAtCommit = f.events.filter((event) => event.type === 'storage-changed' && event.snapshot.recoveredWorks).length
      }
    })
    await f.host.onAccountChanged()
    expect(await f.recovery.images.flush(7)).toBe('complete')
    expect(noticesAtCommit).toBe(0)
    expect(await f.state()).toMatchObject({ recoveredWorks: 1, waitingWorks: 0 })
    f.host.resumeWaiting()
    await f.recovery.images.flush(7)
    expect(f.events.filter((event) => event.type === 'storage-changed' && event.snapshot.recoveredWorks)).toHaveLength(1)
    f.switchTo(7)
    await f.host.onAccountChanged()
    await f.recovery.images.flush(7)
    expect((await f.state()).recoveredWorks ?? 0).toBe(0)
  })

  it('makes the recommended folder by itself, so older works never wait for a choice', async () => {
    const f = fixture({ defaultFolder: true })
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'ready', createdByDefault: true, displayLocation: expect.stringContaining('星芒AI素材') })
    expect(f.onFolderReady).toHaveBeenCalledExactlyOnceWith(7)
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    expect(fs.readFileSync(f.image).equals(png)).toBe(true)
    f.switchTo(7)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'ready', createdByDefault: false, waitingWorks: 0 })
  })

  it('takes over at login, asks for a folder, and brings the waiting works back once it is chosen', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'missing', displayLocation: null, waitingWorks: 1, needsReviewWorks: 0 })
    expect(f.onFolderReady).not.toHaveBeenCalled()
    const place = await f.pick('甲')
    expect(await f.service.chooseFolder({ placeId: place.placeId })).toMatchObject({ ok: true, data: { state: 'ready' } })
    expect(f.onFolderReady).toHaveBeenCalledExactlyOnceWith(7)
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    expect(await f.service.openFolder()).toEqual({ ok: true, data: null })
    expect(f.openDirectory).toHaveBeenCalledWith(path.join(f.base, '甲'))
    expect(fs.readFileSync(f.image).equals(png)).toBe(true)
  })

  it.each([true, false])('marks exactly the folder in use, including a custom folder (default: %s)', async (defaultFolder) => {
    const f = fixture({ defaultFolder })
    const name = defaultFolder ? '星芒AI素材' : '我的项目'
    await f.host.onAccountChanged()
    if (!defaultFolder) await f.service.chooseFolder({ placeId: (await f.pick(name)).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const result = await f.service.listPlaces()
    if (!result.ok) throw new Error(result.error.code)
    const current = result.data.filter((place) => place.current)
    expect(current).toHaveLength(1)
    expect(current[0].displayLocation).toBe((await f.state()).displayLocation)
    expect(result.data).toHaveLength(defaultFolder ? 1 : 2)
    const same = await f.pick(name)
    expect(same.current).toBe(true)
    const other = await f.pick(path.join('另一处', name))
    expect(other.displayLocation).toBe(same.displayLocation)
    expect(other.current).not.toBe(true)
    expect(await f.service.chooseFolder({ placeId: same.placeId })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await f.state()).toMatchObject({ state: 'ready', lastMove: null })
  })

  it('never sends a full path to the interface', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    const place = await f.pick('甲')
    const first = await f.service.chooseFolder({ placeId: place.placeId })
    const everything = JSON.stringify([place, first, await f.service.listPlaces(), f.events, await f.state()])
    expect(everything).not.toContain(path.basename(f.base))
    expect(everything).toContain('甲')
  })

  it('changes the folder in the background and reports the outcome', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const next = await f.pick('乙')
    expect(await f.service.chooseFolder({ placeId: next.placeId })).toMatchObject({ ok: true, data: { state: 'moving' } })
    expect(await f.service.chooseFolder({ placeId: next.placeId })).toMatchObject({ ok: false, error: { code: 'MOVE_IN_PROGRESS' } })
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'finished' } }))
    expect((await f.state()).displayLocation).toContain('乙')
    expect(fs.existsSync(path.join(f.base, '甲', 'xm-account', 'user-7', 'manifest.json'))).toBe(true)
  })

  it('goes back to the old folder when the disk fills up, in words a customer can act on', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, rename /home/me'), { code: 'ENOSPC' })
    })
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'failed' } }))
    const { displayLocation, lastMove } = await f.state()
    expect(displayLocation).toContain('甲')
    expect(lastMove?.customerMessage).not.toMatch(/ENOSPC|home/)
  })

  it('cancels a running move and stays with the old folder', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    expect(await f.service.cancelMove()).toMatchObject({ ok: true })
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'cancelled' } }))
    expect((await f.state()).displayLocation).toContain('甲')
    expect(await f.service.cancelMove()).toMatchObject({ ok: false, error: { code: 'NOTHING_TO_CONTINUE' } })
  })

  it('stops a move before the account changes, and picks up again when the change does not go through', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    expect(f.host.moving()).toBe(true)
    f.setSwitching(true)
    await f.host.quiesce()
    expect(f.host.moving()).toBe(false)
    expect(await f.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    f.setSwitching(false)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'ready', displayLocation: expect.stringContaining('甲'), lastMove: { result: 'cancelled' } })
    f.onFolderReady.mockClear()
    f.host.resumeWaiting()
    expect(f.onFolderReady).toHaveBeenCalledExactlyOnceWith(7)
  })

  it.each(['copy', 'switched'])('keeps a whole active folder when the login expires during a move (%s)', async (step) => {
    const f = fixture()
    await f.host.onAccountChanged()
    expect(await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })).toMatchObject({ ok: true, data: { state: 'ready' } })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const source = path.join(f.base, '甲', 'xm-account', 'user-7')
    const target = path.join(f.base, '乙', 'xm-account', 'user-7')
    fs.mkdirSync(path.join(source, 'projects', 'p1'), { recursive: true })
    fs.writeFileSync(path.join(source, 'projects', 'p1', 'project.json'), '{}')
    const before = tree(source)
    const takeOver = vi.spyOn(f.recovery, 'takeOver')
    let restored: Promise<void> | undefined
    let raced = false
    function expire() {
      f.switchTo(null)
      void f.host.onAccountChanged()
      // The same customer can sign in again before the old job releases the move lock.
      f.switchTo(7)
      restored = f.host.onAccountChanged()
      raced = takeOver.mock.calls.length > 0
    }
    if (step === 'copy') {
      const copy = bounded.copyBoundedFileExclusive
      vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementationOnce(async (...args) => {
        const copied = await copy(...args)
        expire()
        return copied
      })
    } else {
      const write = recoveryFiles.writeRecoveryJson
      vi.spyOn(recoveryFiles, 'writeRecoveryJson').mockImplementation(async (file, ...rest) => {
        if (!restored && path.basename(file) === 'commit.json') expire()
        await write(file, ...rest)
      })
    }
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    await eventually(async () => expect(restored).toBeDefined())
    await restored
    expect(raced).toBe(false)
    expect(takeOver).toHaveBeenCalledExactlyOnceWith(7)
    expect(tree(source)).toEqual(before)
    if (step === 'copy') {
      expect(await f.state()).toMatchObject({ state: 'move-paused' })
      expect(fs.existsSync(target)).toBe(false)
      expect(await f.service.cancelMove()).toMatchObject({ ok: true, data: { state: 'ready', displayLocation: expect.stringContaining('甲') } })
      expect(tree(source)).toEqual(before)
    } else {
      expect(await f.state()).toMatchObject({ state: 'ready', displayLocation: expect.stringContaining('乙') })
      expect(works(target)).toEqual(works(source))
    }
  })

  it('finishes checking when the account change started halfway through and did not go through', async () => {
    const f = fixture({ defaultFolder: true })
    const checking = f.host.onAccountChanged()
    f.setSwitching(true)
    await checking
    f.host.resumeWaiting()
    expect(f.onFolderReady).not.toHaveBeenCalled()
    f.setSwitching(false)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'ready' })
  })

  it('waits for older work to stop and then takes over by itself', async () => {
    const f = fixture()
    f.setBusy(true)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'checking' })
    f.setBusy(false)
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'missing' }))
  })

  it('says that the records cannot be read, and gets on after another look', async () => {
    const f = fixture({ defaultFolder: true })
    vi.spyOn(f.recovery, 'takeOver').mockRejectedValueOnce(new Error('unverifiable'))
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'check-failed' })
    expect(await f.service.recheck()).toMatchObject({ ok: true, data: { state: 'ready' } })
  })

  it('looks again by itself for a folder whose disk was only away for a while', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const folder = path.join(f.base, '甲')
    fs.renameSync(folder, folder + '-unplugged')
    await f.service.recheck()
    expect((await f.state()).state).toBe('unavailable')
    fs.renameSync(folder + '-unplugged', folder)
    await eventually(async () => expect((await f.state()).state).toBe('ready'))
  })

  it('says what did not come along to the new folder', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const account = path.join(f.base, '甲', 'xm-account', 'user-7')
    fs.writeFileSync(path.join(account, '客户放的.txt'), 'mine')
    const work = fs.readdirSync(path.join(account), { recursive: true, encoding: 'utf8' }).find((name) => name.endsWith('.png'))!
    fs.unlinkSync(path.join(account, work))
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    await eventually(async () => expect((await f.state()).lastMove).toMatchObject({ result: 'finished' }))
    const message = (await f.state()).lastMove!.customerMessage
    expect(message).toContain('有 1 件作品')
    expect(message).toContain('另有 1 项')
  })

  it('finds a folder again after the customer moved it by hand', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    fs.renameSync(path.join(f.base, '甲'), path.join(f.base, '搬走了'))
    f.switchTo(7)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'unavailable', displayLocation: '甲' })
    const elsewhere = await f.pick('乙')
    expect(await f.service.chooseFolder({ placeId: elsewhere.placeId })).toMatchObject({ ok: false, error: { code: 'LOST_CONFIRMATION_REQUIRED' } })
    expect(await f.service.browseForExistingFolder()).toMatchObject({ ok: false, error: { code: 'FOLDER_REJECTED' } })
    fs.renameSync(path.join(f.base, '搬走了'), path.join(f.base, '甲'))
    expect(await f.service.recheck()).toMatchObject({ ok: true, data: { state: 'ready' } })
    fs.renameSync(path.join(f.base, '甲'), path.join(f.base, '搬走了'))
    expect(await f.service.recheck()).toMatchObject({ ok: true, data: { state: 'unavailable' } })
    await f.pick('搬走了')
    const found = await f.service.browseForExistingFolder()
    if (!found.ok || !found.data) throw new Error('not found')
    expect(found.data.works).toBe(1)
    expect(await f.service.useExistingFolder({ foundId: found.data.foundId })).toMatchObject({ ok: true, data: { state: 'ready' } })
  })

  it('notices by itself that the folder is gone once it could not be opened', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    fs.renameSync(path.join(f.base, '甲'), path.join(f.base, '搬走了'))
    expect(await f.state()).toMatchObject({ state: 'ready' })
    expect(await f.service.openFolder()).toMatchObject({ ok: false, error: { code: 'FOLDER_REJECTED' } })
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'unavailable', displayLocation: '甲' }))
    expect(f.openDirectory).not.toHaveBeenCalled()
  })

  it('offers the works of an earlier installation instead of making an empty folder', async () => {
    const before = fixture({ defaultFolder: true })
    await before.host.onAccountChanged()
    await eventually(async () => expect(await before.recovery.images.flush(7)).toBe('complete'))
    before.host.dispose()
    await fs.promises.rm(path.join(before.base, 'app'), { recursive: true })
    const f = fixture({ defaultFolder: true, base: before.base })
    fs.unlinkSync(f.image)
    await f.host.onAccountChanged()
    const { state, earlierFolder, createdByDefault } = await f.state()
    expect({ state, createdByDefault, works: earlierFolder?.works }).toEqual({ state: 'missing', createdByDefault: false, works: 1 })
    expect(earlierFolder?.displayLocation).toContain('星芒AI素材')
    expect(await f.service.useExistingFolder({ foundId: earlierFolder!.foundId })).toMatchObject({ ok: true, data: { state: 'ready', earlierFolder: null } })
  })

  it('still lets the customer point at the old folder after an empty one was made', async () => {
    const before = fixture()
    await before.host.onAccountChanged()
    await before.service.chooseFolder({ placeId: (await before.pick('以前的')).placeId })
    await eventually(async () => expect(await before.recovery.images.flush(7)).toBe('complete'))
    before.host.dispose()
    await fs.promises.rm(path.join(before.base, 'app'), { recursive: true })
    await fs.promises.rm(path.join(before.base, '星芒AI素材'), { recursive: true })
    const f = fixture({ defaultFolder: true, base: before.base })
    fs.unlinkSync(f.image)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'ready', createdByDefault: true })
    const place = await f.pick('以前的')
    await f.service.chooseFolder({ placeId: place.placeId })
    await eventually(async () => expect((await f.state()).lastMove?.customerMessage).toMatch(/找回原文件夹/))
    const found = await f.service.browseForExistingFolder()
    if (!found.ok || !found.data) throw new Error('not found')
    expect(found.data.works).toBe(1)
    expect(await f.service.useExistingFolder({ foundId: found.data.foundId })).toMatchObject({ ok: true, data: { state: 'ready' } })
    expect((await f.state()).displayLocation).toContain('以前的')
  })

  it('does not switch away from a folder that already holds something', async () => {
    const before = fixture()
    await before.host.onAccountChanged()
    await before.service.chooseFolder({ placeId: (await before.pick('以前的')).placeId })
    await eventually(async () => expect(await before.recovery.images.flush(7)).toBe('complete'))
    before.host.dispose()
    await fs.promises.rm(path.join(before.base, 'app'), { recursive: true })
    await fs.promises.rm(path.join(before.base, '星芒AI素材'), { recursive: true })
    const f = fixture({ defaultFolder: true, base: before.base })
    await f.host.onAccountChanged()
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    await f.pick('以前的')
    expect(await f.service.browseForExistingFolder()).toMatchObject({ ok: false, error: { customerMessage: expect.stringMatching(/已经有作品/) } })
  })

  it('goes on in a new folder once the customer says the old disk is gone for good', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    fs.renameSync(path.join(f.base, '甲'), path.join(f.base, '拔掉了'))
    expect(await f.service.recheck()).toMatchObject({ ok: true, data: { state: 'unavailable' } })
    const { placeId } = await f.pick('乙')
    expect(await f.service.chooseFolder({ placeId })).toMatchObject({ ok: false, error: { code: 'LOST_CONFIRMATION_REQUIRED' } })
    expect(fs.existsSync(path.join(f.base, '乙'))).toBe(false)
    expect(await f.service.chooseFolder({ placeId, lostConfirmed: true })).toMatchObject({ ok: true, data: { state: 'ready' } })
    expect((await f.state()).displayLocation).toContain('乙')
  })

  it('asks before moving a work that another program changed, and then moves it as it is', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await eventually(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const recovered = path.join('xm-account', 'user-7', 'recovered', 'v1')
    const [id] = fs.readdirSync(path.join(f.base, '甲', recovered))
    fs.writeFileSync(path.join(f.base, '甲', recovered, id, 'asset.png'), 'edited')
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'failed' } }))
    const { lastMove } = await f.state()
    expect(lastMove?.customerMessage).toContain('asset.png')
    expect(lastMove?.customerMessage).not.toContain(f.base)
    await f.service.chooseFolder({ placeId: lastMove!.changedWorkPlaceId!, changedConfirmed: true })
    await eventually(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'finished', changedWorkPlaceId: null } }))
    expect((await f.state()).lastMove?.customerMessage).toContain('有 1 件改过的作品按现在的样子搬了过来')
    expect(fs.readFileSync(path.join(f.base, '乙', recovered, id, 'asset.png'), 'utf8')).toBe('edited')
  })

  it('refuses unknown places, extra fields and an unconfirmed synced folder', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    const place = await f.pick('百度网盘')
    expect(place.syncedBy).toBe('百度网盘')
    expect(await f.service.chooseFolder({ placeId: place.placeId })).toMatchObject({ ok: false, error: { code: 'SYNC_CONFIRMATION_REQUIRED' } })
    expect(fs.existsSync(path.join(f.base, '百度网盘'))).toBe(false)
    const hostile: unknown[] = [null, 'x', { placeId: '../../x' }, { placeId: place.placeId, directory: f.base }, { placeId: place.placeId, syncedConfirmed: 'yes' }]
    for (const input of hostile) {
      expect(await f.service.chooseFolder(input as never)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(await f.service.chooseFolder({ placeId: '00000000-0000-4000-8000-000000000000' })).toMatchObject({ ok: false, error: { code: 'PLACE_NOT_FOUND' } })
    expect(await f.service.useExistingFolder(null as never)).toMatchObject({ ok: false, error: { code: 'PLACE_NOT_FOUND' } })
    f.pickNothing()
    expect(await f.service.browseForPlace()).toEqual({ ok: true, data: null })
  })

  it('drops everything the previous account chose', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    const place = await f.pick('甲')
    f.switchTo(8)
    expect(await f.service.chooseFolder({ placeId: place.placeId })).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await f.host.onAccountChanged()
    expect(f.events).toContainEqual({ type: 'account-scope-reset', sessionRevision: 2, lease: { siteId: 'xm', userId: 8, sessionRevision: 2 } })
    expect(await f.service.chooseFolder({ placeId: place.placeId })).toMatchObject({ ok: false, error: { code: 'PLACE_NOT_FOUND' } })
    expect(await f.state()).toMatchObject({ state: 'missing', waitingWorks: 0 })
    f.switchTo(null)
    await f.host.onAccountChanged()
    expect(await f.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('hides system wording and paths, and names folders recognisably', () => {
    expect(storageCustomerMessage(new Error('EACCES: permission denied'))).toBe('素材文件夹暂时不可用，请稍后重试。')
    expect(storageCustomerMessage(new Error('无法读取 C:\\Users\\me\\x'))).toBe('素材文件夹暂时不可用，请稍后重试。')
    expect(storageCustomerMessage(new Error('新位置的空间不够，请换一个或先清理。'))).toBe('新位置的空间不够，请换一个或先清理。')
    expect(storageCustomerMessage(new RecoveryBusy())).toMatch(/^[\u4e00-\u9fff]/)
    expect(describeStorageLocation('d:\\素材\\星芒AI素材', 'win32', 'C:\\Users\\me')).toBe('D 盘 · 星芒AI素材')
    expect(describeStorageLocation('C:\\Users\\me\\星芒AI素材', 'win32', 'C:\\Users\\me')).toBe('C 盘 · 个人文件夹 · 星芒AI素材')
    expect(describeStorageLocation('/Users/me/星芒AI素材', 'darwin', '/Users/me')).toBe('个人文件夹 · 星芒AI素材')
    expect(describeStorageLocation('/data/x', 'linux', '/home/me')).toBe('x')
  })

  it('gives the interface a mock that follows the same rules', async () => {
    const mock = createStorageMock({ waitingWorks: 2 })
    const seen: string[] = []
    mock.subscribe((event) => { if (event.type === 'storage-changed') seen.push(event.snapshot.state) })
    const places = await mock.listPlaces()
    if (!places.ok) throw new Error('no places')
    await mock.chooseFolder({ placeId: places.data[0].placeId })
    await mock.chooseFolder({ placeId: places.data[1].placeId })
    mock.show({ state: 'move-paused' })
    await mock.continueMove()
    expect(seen).toEqual(['ready', 'moving', 'move-paused', 'ready'])
  })
})
