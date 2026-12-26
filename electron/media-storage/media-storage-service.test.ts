import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStorageMock } from '../../xingmang/core/mocks/storage-mock'
import { createActiveIdentityReader } from '../active-identity'
import { resolveRealmDataRoots } from '../realm-data-roots'
import { RecoveryBusy } from '../recovery-account'
import * as recoveryFiles from '../recovery-files'
import { createRecoveryInbox } from '../recovery-inbox'
import { createMediaStorageService, describeStorageLocation, storageCustomerMessage } from './media-storage-service'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { StorageDomainEvent } from '../ui-bridge/core/storage-contract'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const cleanups: Array<() => void> = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function fixture(options: { defaultFolder?: boolean } = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-storage-'))
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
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
  const onFolderReady = vi.fn((id: number) => { void recovery.images.flush(id) })
  const openDirectory = vi.fn(async (_directory: string) => {})
  let picked: string | null = null
  const events: StorageDomainEvent[] = []
  const host = createMediaStorageService({
    recovery, onFolderReady, openDirectory, retryDelayMs: 5,
    getLease: (): UiAccountLease | null => userId === null || switching ? null : { siteId: 'xm', userId, sessionRevision: revision },
    choice: {
      platform: process.platform, home: base, // Windows then suggests the home folder, never a real folder on the test machine's disks.
      env: { ...process.env, SystemDrive: path.parse(base).root.slice(0, 2) }, media,
      readSpace: async () => ({ availableBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }) as never,
    },
    pickFolder: async () => picked,
  })
  cleanups.push(() => host.dispose())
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
  it('makes the recommended folder by itself, so older works never wait for a choice', async () => {
    const f = fixture({ defaultFolder: true })
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'ready', createdByDefault: true, displayLocation: expect.stringContaining('星芒AI素材') })
    expect(f.onFolderReady).toHaveBeenCalledExactlyOnceWith(7)
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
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
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    expect(await f.service.openFolder()).toEqual({ ok: true, data: null })
    expect(f.openDirectory).toHaveBeenCalledWith(path.join(f.base, '甲'))
    expect(fs.readFileSync(f.image).equals(png)).toBe(true)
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
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    const next = await f.pick('乙')
    expect(await f.service.chooseFolder({ placeId: next.placeId })).toMatchObject({ ok: true, data: { state: 'moving' } })
    expect(await f.service.chooseFolder({ placeId: next.placeId })).toMatchObject({ ok: false, error: { code: 'MOVE_IN_PROGRESS' } })
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'finished' } }))
    expect((await f.state()).displayLocation).toContain('乙')
    expect(fs.existsSync(path.join(f.base, '甲', 'xm-account', 'user-7', 'manifest.json'))).toBe(true)
  })

  it('goes back to the old folder when the disk fills up, in words a customer can act on', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, rename /home/me'), { code: 'ENOSPC' })
    })
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'failed' } }))
    const { displayLocation, lastMove } = await f.state()
    expect(displayLocation).toContain('甲')
    expect(lastMove?.customerMessage).not.toMatch(/ENOSPC|home/)
  })

  it('cancels a running move and stays with the old folder', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    await f.service.chooseFolder({ placeId: (await f.pick('乙')).placeId })
    expect(await f.service.cancelMove()).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ state: 'ready', lastMove: { result: 'cancelled' } }))
    expect((await f.state()).displayLocation).toContain('甲')
    expect(await f.service.cancelMove()).toMatchObject({ ok: false, error: { code: 'NOTHING_TO_CONTINUE' } })
  })

  it('stops a move before the account changes, and picks up again when the change does not go through', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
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
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ state: 'missing' }))
  })

  it('finds a folder again after the customer moved it by hand', async () => {
    const f = fixture()
    await f.host.onAccountChanged()
    await f.service.chooseFolder({ placeId: (await f.pick('甲')).placeId })
    await vi.waitFor(async () => expect(await f.recovery.images.flush(7)).toBe('complete'))
    fs.renameSync(path.join(f.base, '甲'), path.join(f.base, '搬走了'))
    f.switchTo(7)
    await f.host.onAccountChanged()
    expect(await f.state()).toMatchObject({ state: 'unavailable', displayLocation: '甲' })
    const elsewhere = await f.pick('乙')
    expect(await f.service.chooseFolder({ placeId: elsewhere.placeId })).toMatchObject({ ok: false, error: { code: 'FOLDER_REJECTED' } })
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
