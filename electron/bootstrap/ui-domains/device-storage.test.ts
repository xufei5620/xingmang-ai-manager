import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { volumeId } from '../../recovery-media-root'
import { createStorageUsageService } from '../../storage-usage-service'
import { createDeviceDataRuntime } from './device-data'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ shell: {} }))

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-usage-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, contents: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, contents)
}

function registerMedia(data: string, siteId: 'solov' | 'solov-api', folders: string[]) {
  const scope = path.join(siteId === 'solov' ? 'xm-account' : 'api-account', 'user-7')
  const owner = { version: 1, siteId, userId: '7' }
  const locations = folders.map((folder) => {
    const marker = path.join(folder, '.xingmang-media-root.json')
    if (!fs.existsSync(marker)) write(marker, JSON.stringify({ version: 1, rootId: randomUUID() }))
    const rootId: string = JSON.parse(fs.readFileSync(marker, 'utf8')).rootId
    return { rootId, volumeId: volumeId(folder), pathHint: path.relative(path.parse(folder).root, folder).split(path.sep).join('/') }
  })
  const ids = locations.map(({ rootId }) => rootId)
  write(path.join(data, 'media-roots/v1', scope, 'roots.json'), JSON.stringify({
    ...owner, generation: folders.length, activeRootId: ids[0], fallbackRootIds: ids.slice(1), locations,
  }))
  return folders.map((folder, i) => {
    const directory = path.join(folder, scope)
    fs.mkdirSync(path.join(directory, 'objects/v1'), { recursive: true })
    const manifest = JSON.stringify({ ...owner, rootId: ids[i], generation: folders.length - i, predecessorRootIds: ids.slice(i + 1) })
    write(path.join(directory, 'manifest.json'), manifest)
    write(path.join(directory, 'recovered/v1/picture.png'), 'picture')
    return manifest.length + 7
  }).reduce((a, b) => a + b, 0)
}

function fixture(projects: string[] = []) {
  const data = path.join(root, 'data')
  fs.mkdirSync(data, { recursive: true })
  const log = vi.fn()
  const localVolumes = vi.fn(async () => [path.parse(root).root])
  const storageUsage = createStorageUsageService({
    worksDirectory: () => path.join(root, 'classic'),
    canvasProjectAssetDirectories: async () => projects,
    thumbnailDirectories: () => [path.join(data, 'asset-thumbnails')],
    chatHistoryDirectory: path.join(data, 'chat-history'),
    logDirectory: path.join(data, 'logs'),
    backups: {
      list: () => [], rootDirectory: () => path.join(data, 'backups'),
      removeAllButNewest: vi.fn(),
    },
    downloads: {
      measure: async () => 10, installing: () => false,
      clean: async () => ({ removed: 1, freedBytes: 10, failed: 0 }),
    },
    log: { log },
  })
  const environment = {
    userDataDirectory: data,
    currentBusiness: () => ({ recoveryMedia: { localVolumes, excludedRoots: [path.join(root, 'classic')] } }),
    runtimeLog: { log, exception: vi.fn() },
    hostOptions: { storageUsage, accountService: {}, externalShell: {} },
  } as unknown as UiDomainEnvironment
  const { service } = createDeviceDataRuntime(environment)!
  return { data, service, storageUsage, localVolumes, log }
}

describe('storage usage in the 1.0 settings', () => {
  it('counts the local data for both sites and keeps the new folders out of cleanup', async () => {
    const { data, service, storageUsage, localVolumes } = fixture()
    write(path.join(data, 'ui-works/xm-7/work.json'), 'abc')
    write(path.join(data, 'ui-works/api-7/work.json'), '12345')
    const folders = ['native-chat', 'native-chat-hidden', 'group-chats', 'group-chat-folders', 'teamwork', 'task-rollback', 'codexhost']
    for (const folder of folders) write(path.join(data, folder, 'account/record'), 'test')
    write(path.join(data, 'other/private'), 'not included')
    write(path.join(data, 'chat-history/index'), 'old')
    write(path.join(data, 'backups/config'), 'ab')
    write(path.join(data, 'logs/session'), 'c')
    write(path.join(data, 'asset-thumbnails/user-7/v2', 'Z'.repeat(43) + '.png'), 'xy')

    await expect(service.getStorageUsage()).resolves.toEqual({ ok: true, data: { parts: [
      { part: 'works', bytes: 8 }, { part: 'conversations', bytes: 34 }, { part: 'reclaimable', bytes: 12 },
    ] } })
    expect(localVolumes).not.toHaveBeenCalled()
    await expect(storageUsage.inspect('works')).resolves.toEqual({ bytes: 0 })
    await expect(storageUsage.inspect('chat-history')).resolves.toEqual({ bytes: 3 })
    await expect(service.cleanUp()).resolves.toEqual({ ok: true, data: { freedBytes: 12 } })
    await expect(service.getStorageUsage()).resolves.toMatchObject({ data: { parts: [{ bytes: 8 }, { bytes: 34 }, { bytes: 10 }] } })
  })

  it('measures only verified account folders across sites, moves and overlapping project paths', async () => {
    const current = path.join(root, 'current')
    const previous = path.join(root, 'previous')
    const { data, service } = fixture([path.join(previous, 'xm-account/user-7/recovered')])
    const xm = registerMedia(data, 'solov', [current, previous])
    const api = registerMedia(data, 'solov-api', [current])
    write(path.join(current, 'private.txt'), 'unrelated')
    write(path.join(current, 'xm-account/user-8/unregistered'), 'unrelated')
    write(path.join(root, 'classic/old.png'), 'old')
    await expect(service.getStorageUsage()).resolves.toMatchObject({ data: { parts: [
      { part: 'works', bytes: xm + api + 3 }, { bytes: 0 }, { bytes: 10 },
    ] } })
  })

  it.each(['marker mismatch', 'move in progress'])('reports an unknown works size when the media folder is not ready (%s)', async (reason) => {
    const { data, service, log } = fixture()
    const current = path.join(root, 'private-location')
    registerMedia(data, 'solov', [current])
    if (reason === 'marker mismatch') write(path.join(current, '.xingmang-media-root.json'), JSON.stringify({ version: 1, rootId: randomUUID() }))
    else write(path.join(data, 'media-roots/v1/xm-account/user-7/transaction.json'), '{}')
    write(path.join(data, 'group-chats/data'), 'chat')
    await expect(service.getStorageUsage()).resolves.toMatchObject({ data: { parts: [
      { part: 'works', bytes: null }, { bytes: 4 }, { bytes: 10 },
    ] } })
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-location')
  })

  it('does not turn an unreadable conversation directory into an exact total', async () => {
    const { data, service } = fixture()
    write(path.join(data, 'ui-works/api-7/work.json'), 'file')
    write(path.join(data, 'codexhost'), 'not a directory')
    await expect(service.getStorageUsage()).resolves.toMatchObject({ data: { parts: [
      { bytes: 4 }, { part: 'conversations', bytes: null }, { bytes: 10 },
    ] } })
  })
})
