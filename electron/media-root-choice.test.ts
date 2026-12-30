import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { describeMediaRootFolder, detectSyncedFolder, listDefaultMediaRootFolders, resolveMediaRootFolder, suggestMediaRootFolders } from './media-root-choice'
import * as recoveryFiles from './recovery-files'
import * as relocation from './relocated-folders'

const gb = 1024 ** 3
function space(sizes: Record<string, number>) {
  return async (target: string) => {
    const key = Object.keys(sizes).find((prefix) => target.startsWith(prefix))
    return key ? { availableBytes: sizes[key], totalBytes: 999 * gb, measuredPath: target, deviceId: null } : null
  }
}
const windows = {
  platform: 'win32' as const, home: 'C:\\Users\\me', userData: 'C:\\Users\\me\\data', env: { SystemDrive: 'C:' },
  media: { localVolumes: async () => ['C:\\', 'D:\\', 'E:\\'] },
}

describe('media folder choices', () => {
  it('checks the actual drives after a profile move and searches the home even when its old drive is absent', async () => {
    // Simulate drive letters without touching any real drive root on the test machine.
    const moved = 'D:\\Users\\me'
    const policy = vi.spyOn(relocation, 'activeRelocatedFolderPolicy').mockReturnValue({
      homeDirectories: [windows.home, moved], acceptsTarget: () => true,
    })
    const resolve = vi.spyOn(relocation, 'resolveRelocatedPath').mockReturnValue(moved)
    const userData = vi.spyOn(recoveryFiles, 'ownershipProbeRoot').mockReturnValue(moved + '\\data')
    try {
      const readSpace = vi.fn(space({ 'D:': 8 * gb, 'E:': 20 * gb }))
      const places = await suggestMediaRootFolders({ ...windows, readSpace })
      expect(places.map((place) => place.directory)).toEqual(['E:\\星芒AI素材', moved + '\\星芒AI素材', 'D:\\星芒AI素材'])
      expect(places.every((place) => !place.onSystemDisk)).toBe(true)
      const only = (drive: string) => ({ ...windows, media: { localVolumes: async () => [drive] }, readSpace })
      expect(await listDefaultMediaRootFolders(only('D:\\'))).toContain(moved + '\\星芒AI素材')
      userData.mockReturnValue(windows.userData)
      readSpace.mockClear()
      await expect(suggestMediaRootFolders(only('C:\\'))).rejects.toThrow('没有认出这块硬盘')
      expect(readSpace).not.toHaveBeenCalled()
    } finally {
      policy.mockRestore()
      resolve.mockRestore()
      userData.mockRestore()
    }
  })

  it('prefers the emptiest internal disk that is not the system disk', async () => {
    const places = await suggestMediaRootFolders({ ...windows, readSpace: space({ 'C:': 900 * gb, 'D:': 50 * gb, 'E:': 200 * gb }) })
    expect(places.map((place) => place.directory)).toEqual(['E:\\星芒AI素材', 'D:\\星芒AI素材', 'C:\\Users\\me\\星芒AI素材'])
    expect(places.map((place) => place.onSystemDisk)).toEqual([false, false, true])
  })

  it('offers nothing that is full or cannot be measured', async () => {
    expect(await suggestMediaRootFolders({ ...windows, readSpace: space({ 'C:': gb, 'D:': gb }) })).toEqual([])
  })

  it.each([[[]], [['D:\\', 'E:\\']]])('suggests no disk, and measures none, before the drive with the app data is recognised (%j)', async (mounts: string[]) => {
    const readSpace = vi.fn(space({ 'D:': 900 * gb, 'E:': 900 * gb }))
    const context = { ...windows, media: { localVolumes: async () => mounts }, readSpace }
    await expect(suggestMediaRootFolders(context)).rejects.toThrow('没有认出这块硬盘')
    expect(readSpace).not.toHaveBeenCalled()
  })

  it('suggests a disk that also holds the app data', async () => {
    const context = {
      ...windows, userData: 'D:\\data', media: { localVolumes: async () => ['C:\\', 'D:\\'] }, readSpace: space({ 'C:': 9 * gb, 'D:': 9 * gb }),
    }
    expect((await suggestMediaRootFolders(context))[0].directory).toBe('D:\\星芒AI素材')
  })

  it.runIf(process.platform !== 'win32')('keeps to the home folder elsewhere', async () => {
    const context = {
      platform: 'darwin' as const, home: '/Users/me', userData: '/Users/me/data', env: {}, media: { localVolumes: async () => ['/'] },
      readSpace: space({ '/': 100 * gb }),
    }
    expect(await suggestMediaRootFolders(context)).toEqual([
      { directory: '/Users/me/星芒AI素材', availableBytes: 100 * gb, onSystemDisk: true, syncedBy: null },
    ])
  })

  it('never uses the top level of a disk', () => {
    expect(resolveMediaRootFolder('D:\\', 'win32')).toBe('D:\\星芒AI素材')
    expect(resolveMediaRootFolder('D:\\作品', 'win32')).toBe('D:\\作品')
    expect(resolveMediaRootFolder('/', 'darwin')).toBe('/星芒AI素材')
  })

  it.each([
    ['win32', 'D:\\OneDrive\\作品', 'OneDrive'], ['win32', 'D:\\BaiduNetdiskDownload\\作品', '百度网盘'],
    ['win32', 'C:\\Users\\me\\iCloudDrive\\作品', 'iCloud'], ['win32', 'D:\\作品', null],
    ['darwin', '/Users/me/Library/Mobile Documents/com~apple~CloudDocs/作品', 'iCloud'],
    ['darwin', '/Users/me/Library/CloudStorage/OneDrive-Personal/作品', 'OneDrive'],
    ['darwin', '/Users/me/Library/CloudStorage/Dropbox/作品', '同步盘'],
    ['darwin', '/Users/me/百度网盘/作品', '百度网盘'], ['darwin', '/Users/me/作品', null],
  ] as const)('recognises a synced folder (%s %s)', (platform, directory, expected) => {
    const home = platform === 'win32' ? 'C:\\Users\\me' : '/Users/me'
    expect(detectSyncedFolder(directory, { platform, home, env: {} })).toBe(expected)
  })

  it('describes the folder that would really be used', async () => {
    expect(await describeMediaRootFolder('D:\\', { ...windows, readSpace: space({ 'D:': 5 * gb }) })).toEqual({
      directory: path.win32.join('D:\\', '星芒AI素材'), availableBytes: 5 * gb, onSystemDisk: false, syncedBy: null,
    })
  })
})
