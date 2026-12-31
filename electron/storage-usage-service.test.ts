import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigBackupSummary } from './backups'
import { createStorageUsageService, outermostDirectories, RETAINED_BACKUPS_AFTER_CLEANUP, type StorageUsageServiceDependencies } from './storage-usage-service'

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-storage-service-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeFile(relative: string, size: number): void {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, Buffer.alloc(size))
}

function summary(id: string, provider: ConfigBackupSummary['provider']): ConfigBackupSummary {
  return { id, provider, reason: provider ? 'pre-save' : null, createdAt: null, fileCount: 1, existingFileCount: 1, totalSize: 10, valid: provider !== null, error: null }
}

function fixture(overrides: Partial<StorageUsageServiceDependencies> = {}) {
  const log = vi.fn()
  const backups = {
    list: vi.fn(() => [summary('c1', 'codex'), summary('c2', 'claude'), summary('g1', 'gemini'), summary('bad', null), { ...summary('torn', 'codex'), valid: false }]),
    rootDirectory: () => path.join(root, 'backups'),
    removeAllButNewest: vi.fn(async () => ({ removed: 3, failed: 0, freedBytes: 12_000 })),
  }
  const downloads = {
    measure: vi.fn(async () => 300 * 1024 * 1024),
    clean: vi.fn(async () => ({ removed: 1, freedBytes: 80 * 1024 * 1024, failed: 2 })),
    installing: vi.fn(() => false),
  }
  const dependencies: StorageUsageServiceDependencies = {
    worksDirectory: () => path.join(root, 'XingmangAI'),
    canvasProjectAssetDirectories: async () => [],
    thumbnailDirectories: () => [path.join(root, 'data', 'asset-thumbnails'), path.join(root, 'data', 'realms', 'api-account', 'asset-thumbnails')],
    chatHistoryDirectory: path.join(root, 'data', 'chat-history'),
    logDirectory: path.join(root, 'data', 'logs'),
    backups,
    downloads,
    log: { log },
    ...overrides,
  }
  return { service: createStorageUsageService(dependencies), log, backups, downloads }
}

const assetId = 'Z'.repeat(43)

describe('createStorageUsageService', () => {
  it('measures each row from the folder the main process chose', async () => {
    writeFile('XingmangAI/user-7/2026-11-11/a.mp4', 5000)
    writeFile(`data/asset-thumbnails/user-7/v2/${assetId}.png`, 300)
    writeFile(`data/realms/api-account/asset-thumbnails/user-3/v2/${assetId}.png`, 200)
    writeFile('data/chat-history/index.json', 40)
    writeFile('data/logs/runtime.jsonl', 60)
    writeFile('backups/20261111000000000-x/manifest.json', 70)
    const { service } = fixture()

    await expect(service.inspect('works')).resolves.toEqual({ bytes: 5000 })
    await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 500 })
    await expect(service.inspect('chat-history')).resolves.toEqual({ bytes: 40 })
    await expect(service.inspect('logs')).resolves.toEqual({ bytes: 60 })
    // Only usable backups of tools still offered are counted: not the retired tool's, not the broken ones
    // (a broken one whose manifest still names its tool included).
    await expect(service.inspect('backups')).resolves.toEqual({ bytes: 70, backupCount: 2 })
    await expect(service.inspect('downloads')).resolves.toEqual({ bytes: 300 * 1024 * 1024, installing: false })
  })

  it('says a row could not be worked out, logging the error code but never the path', async () => {
    const failure = Object.assign(new Error(`EACCES: permission denied, scandir '${path.join(root, 'secret-user')}'`), { code: 'EACCES' })
    const { service, log } = fixture({ worksDirectory: () => { throw failure } })
    const downloads = { measure: vi.fn(async () => { throw failure }), clean: vi.fn(), installing: vi.fn(() => true) }
    const withDownloads = fixture({ downloads })

    await expect(service.inspect('works')).resolves.toEqual({ bytes: null })
    expect(log).toHaveBeenCalledWith('warn', 'storage', 'storage.measure.failed', expect.any(String), { part: 'works', code: 'EACCES' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-user')
    // The button still has to know an install is running even when the size is unknown.
    await expect(withDownloads.service.inspect('downloads')).resolves.toEqual({ bytes: null, installing: true })
  })

  it('counts canvas project folders as AI works, each file once, and the same whichever site is current', async () => {
    writeFile('XingmangAI/user-7/2026-11-11/a.png', 1000)
    writeFile('XingmangAI/realms/api-account/user-3/2026-11-11/b.png', 200)
    writeFile('D-drive/my-canvas/assets/user-7/2026-11-18/c.mp4', 4000)
    writeFile('D-drive/my-canvas/assets/realms/api-account/user-3/2026-11-18/d.png', 30)
    // The rest of a project folder is the user's own files: not 星芒's works.
    writeFile('D-drive/my-canvas/holiday.mov', 900_000)
    // A project folder picked inside the works folder is already counted there.
    writeFile('XingmangAI/inside-project/assets/user-7/2026-11-18/e.png', 5)
    const shared = path.join(root, 'XingmangAI')
    const projects = [
      path.join(root, 'D-drive', 'my-canvas', 'assets'),
      // Two accounts (or both sites) bound to the same folder.
      path.join(root, 'D-drive', 'my-canvas', 'assets'),
      path.join(root, 'XingmangAI', 'inside-project', 'assets'),
      // Gone, or on a drive that is not plugged in.
      path.join(root, 'unplugged', 'assets'),
    ]
    const { service } = fixture({ worksDirectory: () => shared, canvasProjectAssetDirectories: async () => projects })

    await expect(service.inspect('works')).resolves.toEqual({ bytes: 1000 + 200 + 4000 + 30 + 5 })
  })

  it('still counts the works folder when canvas project folders cannot be read', async () => {
    writeFile('XingmangAI/user-7/2026-11-11/a.png', 1000)
    writeFile('blocked/assets/user-7/x.png', 50)
    const denied = Object.assign(new Error(`EACCES: permission denied, scandir '${path.join(root, 'secret-user')}'`), { code: 'EACCES' })
    const unreadableList = fixture({ canvasProjectAssetDirectories: async () => { throw denied } })

    await expect(unreadableList.service.inspect('works')).resolves.toEqual({ bytes: 1000 })
    expect(unreadableList.log).toHaveBeenCalledWith('warn', 'storage', 'storage.canvas-projects.unreadable', expect.any(String), { code: 'EACCES' })

    // A folder that cannot be read (here: a path the file system refuses outright) is counted as nothing, not the whole row.
    const blockedFolder = fixture({ canvasProjectAssetDirectories: async () => [path.join(root, 'blocked\0', 'assets'), path.join(root, 'blocked', 'assets')] })
    await expect(blockedFolder.service.inspect('works')).resolves.toEqual({ bytes: 1050 })
    expect(blockedFolder.log).toHaveBeenCalledWith('warn', 'storage', 'storage.measure.partial', expect.any(String), { part: 'works', skipped: 1 })
    expect(JSON.stringify([...unreadableList.log.mock.calls, ...blockedFolder.log.mock.calls])).not.toContain('secret-user')
  })

  it('counts only thumbnails that cleanup can target and leaves all other entries alone', async () => {
    const folder = 'data/asset-thumbnails/user-7/v2'
    const ignored = [
      `${folder}/.${assetId}.png.saving.tmp`, `${folder}/${assetId}.huge.png`, `${folder}/extra/${assetId}.png`,
      `data/asset-thumbnails/${assetId}.jpg`, `data/asset-thumbnails/user-0/v2/${assetId}.png`,
      `data/asset-thumbnails/user-7/latest/${assetId}.jpg`,
    ]
    for (const name of ignored) writeFile(name, 10)
    const { service } = fixture()
    await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 0 })
    writeFile(`${folder}/${assetId}.png`, 512 * 1024)
    writeFile(`data/realms/api-account/asset-thumbnails/user-9/v1/${assetId}.large.jpg`, 1024 ** 2)
    await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 1536 * 1024 })
    await expect(service.clean('thumbnails')).resolves.toEqual({ freedBytes: 1536 * 1024, kept: 0 })
    await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 0 })
    for (const name of ignored) expect(fs.statSync(path.join(root, name)).size).toBe(10)
  })

  it('can retry a locked small thumbnail without counting the unfinished file beside it', async () => {
    const folder = 'data/asset-thumbnails/user-7/v2'
    const kept = `${folder}/${assetId}.png`
    const temporary = `${folder}/.${assetId}.png.saving.tmp`
    writeFile(kept, 512 * 1024)
    writeFile(temporary, 2 * 1024 ** 2)
    writeFile(`${folder}/${assetId}.large.jpg`, 2 * 1024 ** 2)
    const { service } = fixture()
    const remove = fs.promises.rm
    const busy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (file === path.join(root, kept)) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return remove(file, options)
    })
    try {
      await expect(service.clean('thumbnails')).resolves.toEqual({ freedBytes: 2 * 1024 ** 2, kept: 1 })
      await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 512 * 1024 })
    } finally {
      busy.mockRestore()
    }
    await expect(service.clean('thumbnails')).resolves.toEqual({ freedBytes: 512 * 1024, kept: 0 })
    await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 0 })
    expect(fs.statSync(path.join(root, temporary)).size).toBe(2 * 1024 ** 2)
  })

  it('excludes a hard-linked thumbnail without deleting either name', async () => {
    const original = path.join(root, 'photo.png')
    writeFile('photo.png', 32)
    const folder = path.join(root, 'data', 'asset-thumbnails', 'user-7', 'v2')
    fs.mkdirSync(folder, { recursive: true })
    const linked = path.join(folder, `${assetId}.png`)
    fs.linkSync(original, linked)
    const { service } = fixture()
    await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: 0 })
    await expect(service.clean('thumbnails')).resolves.toEqual({ freedBytes: 0, kept: 1 })
    for (const file of [original, linked]) expect(fs.statSync(file).nlink).toBe(2)
  })

  it('reports unknown when a matching thumbnail cannot be measured', async () => {
    const name = `data/asset-thumbnails/user-7/v2/${assetId}.png`
    writeFile(name, 512)
    const { service } = fixture()
    const stat = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file) => {
      if (file === path.join(root, name)) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return fs.lstatSync(file)
    })
    try {
      await expect(service.inspect('thumbnails')).resolves.toEqual({ bytes: null })
    } finally {
      stat.mockRestore()
    }
  })

  it('cleans the thumbnails of both account sites', async () => {
    writeFile(`data/asset-thumbnails/user-7/v2/${assetId}.png`, 300)
    writeFile(`data/realms/api-account/asset-thumbnails/user-3/v2/${assetId}.jpg`, 200)
    writeFile('data/asset-thumbnails/user-7/v2/keep.txt', 1)
    const { service, log } = fixture()

    await expect(service.clean('thumbnails')).resolves.toEqual({ freedBytes: 500, kept: 0 })
    expect(fs.existsSync(path.join(root, 'data', 'asset-thumbnails', 'user-7', 'v2', 'keep.txt'))).toBe(true)
    expect(log).toHaveBeenCalledWith('info', 'storage', 'storage.cleaned', expect.any(String), { target: 'thumbnails', freedBytes: 500, kept: 0 })
  })

  it('keeps the newest ten of the backups the card shows', async () => {
    const { service, backups } = fixture()

    await expect(service.clean('backups')).resolves.toEqual({ freedBytes: 12_000, kept: 0 })

    expect(RETAINED_BACKUPS_AFTER_CLEANUP).toBe(10)
    const [keep, include] = backups.removeAllButNewest.mock.calls[0] as unknown as [number, (backup: ConfigBackupSummary) => boolean]
    expect(keep).toBe(10)
    expect([summary('a', 'codex'), summary('b', 'gemini'), summary('c', null), { ...summary('d', 'codex'), valid: false }].map(include)).toEqual([true, false, false, false])
  })

  it('reports downloads it could not remove and logs only the numbers', async () => {
    const { service, log, downloads } = fixture()

    await expect(service.clean('downloads')).resolves.toEqual({ freedBytes: 80 * 1024 * 1024, kept: 2 })
    expect(downloads.clean).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('warn', 'storage', 'storage.cleaned', expect.any(String), { target: 'downloads', freedBytes: 80 * 1024 * 1024, kept: 2 })
  })
})

describe('outermostDirectories', () => {
  it('drops duplicates and folders inside another one, keeping the original spelling', () => {
    expect(outermostDirectories(['/data/XingmangAI', '/d/canvas/assets', '/data/XingmangAI/p/assets', '/d/canvas/assets/', '/d/canvas-2/assets', '/data/XingmangAI'], 'linux'))
      .toEqual(['/data/XingmangAI', '/d/canvas/assets', '/d/canvas-2/assets'])
    // A folder whose name only starts with another's is not inside it.
    expect(outermostDirectories(['/d/canvas', '/d/canvas b/assets', '/d/canvas..x/assets'], 'linux')).toEqual(['/d/canvas', '/d/canvas b/assets', '/d/canvas..x/assets'])
    expect(outermostDirectories(['/', '/anything'], 'linux')).toEqual(['/'])
    // Case is the same folder on Windows, not on Linux.
    expect(outermostDirectories(['C:\\Users\\me\\Documents\\XingmangAI', 'c:\\users\\ME\\documents\\xingmangai\\proj\\assets', 'D:\\Canvas\\assets', 'd:\\canvas\\ASSETS'], 'win32'))
      .toEqual(['C:\\Users\\me\\Documents\\XingmangAI', 'D:\\Canvas\\assets'])
    expect(outermostDirectories(['/d/Canvas/assets', '/d/canvas/assets'], 'linux')).toEqual(['/d/Canvas/assets', '/d/canvas/assets'])
  })
})
