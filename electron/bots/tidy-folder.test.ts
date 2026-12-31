import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DirectoryEntryLimitError } from '../bounded-directory'
import * as directories from '../open-directory'
import * as relocatedFolders from '../relocated-folders'
import { createTidyFolderReadError, describeForbiddenFolder, folderDisplayName, listTidyFiles, normalizeFolderName, resolveTidyFolder, type FolderGuardContext } from './tidy-folder'
import { listSourceFiles } from './source-files'

const windows: FolderGuardContext = { platform: 'win32', home: 'C:\\Users\\li', ownFolders: ['C:\\Users\\li\\AppData\\Roaming\\xingmang'] }
const mac: FolderGuardContext = { platform: 'darwin', home: '/Users/li', ownFolders: ['/Users/li/Library/Application Support/xingmang'] }

describe('describeForbiddenFolder', () => {
  it.each(['C:\\Users\\li\\Downloads', 'C:\\Users\\li\\Desktop', 'C:\\Users\\li\\Documents', 'D:\\店里\\销售表', 'C:\\Users\\li\\Documents\\合同'])('allows %s', (folder) => {
    expect(describeForbiddenFolder(folder, windows)).toBeNull()
  })

  it.each([
    'C:\\', 'D:\\', 'C:\\Users', 'C:\\Users\\li', 'c:\\users\\LI', 'C:\\Windows\\Temp', 'C:\\Program Files\\App', 'C:\\ProgramData\\x',
    'C:\\Users\\li\\AppData\\Local\\Temp', 'C:\\Users\\li\\.codex', 'C:\\Users\\li\\.claude\\projects', 'C:\\Users\\li\\AppData', '\\\\server\\share\\files', 'relative\\folder',
  ])('refuses %s', (folder) => {
    expect(describeForbiddenFolder(folder, windows)).not.toBeNull()
  })

  it.each(['/', '/Users', '/Users/li', '/Users/li/Library/Caches', '/Applications', '/System/Library', '/etc', '/Users/li/.ssh'])('refuses %s on macOS', (folder) => {
    expect(describeForbiddenFolder(folder, mac)).not.toBeNull()
  })

  it('refuses a folder that contains or sits inside our own data', () => {
    const context = { ...windows, ownFolders: ['D:\\apps\\xingmang'] }
    expect(describeForbiddenFolder('D:\\apps', context)).not.toBeNull()
    expect(describeForbiddenFolder('D:\\apps\\xingmang\\companions', context)).not.toBeNull()
    expect(describeForbiddenFolder('D:\\apps2', context)).toBeNull()
  })
})

describe('folderDisplayName', () => {
  it('shows two levels and never the account name', () => {
    expect(folderDisplayName('C:\\Users\\li\\Downloads', windows)).toBe('下载')
    expect(folderDisplayName('/Users/li/Documents/店里', mac)).toBe('文档 > 店里')
    expect(folderDisplayName('D:\\资料\\店里\\销售表', windows)).toBe('店里 > 销售表')
  })
})

describe('normalizeFolderName', () => {
  it('accepts plain names and refuses ones a system cannot use', () => {
    expect(normalizeFolderName(' 合同和报价 ')).toBe('合同和报价')
    for (const name of ['', '..', '.git', 'a/b', 'a\\b', 'CON', 'nul.txt', 'a:b', '尾点.', '长'.repeat(21), 'a\u202eb']) expect(normalizeFolderName(name)).toBeNull()
  })
})

describe('folder access on macOS', () => {
  const denied = {
    name: 'BotStepError', reason: 'folder-unavailable', step: '读取文件夹',
    message: '系统未允许星芒访问这个文件夹。请在“系统设置 → 隐私与安全性 → 文件和文件夹”中允许星芒访问这个文件夹，再试一次。',
  }

  function failed(code: string): Error {
    return Object.assign(new Error(`${code} /Users/li/Downloads/私人文件`), { code })
  }

  beforeEach(() => {
    // Keep the POSIX paths virtual even on a Windows host. ENOENT lets the
    // path guard stop at the first missing component before the mocked open.
    vi.spyOn(relocatedFolders, 'resolveRelocatedPath').mockImplementation((folder) => folder)
    vi.spyOn(fs.realpathSync, 'native').mockImplementation((folder) => String(folder))
    vi.spyOn(fs, 'readdirSync').mockReturnValue([])
    vi.spyOn(fs, 'lstatSync').mockImplementation(() => { throw failed('ENOENT') })
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('keeps a specific missing-folder message unless the Mac denied access', () => {
    const missing = '没有找到“桌面”文件夹'
    expect(createTidyFolderReadError(failed('ENOENT'), mac, missing).message).toBe(missing)
    expect(createTidyFolderReadError(failed('EACCES'), mac, missing)).toMatchObject(denied)
    expect(createTidyFolderReadError(failed('EACCES'), windows, missing).message).toBe(missing)
  })

  it.each(['EPERM', 'EACCES'])('explains %s while checking the path without revealing it', (code) => {
    vi.mocked(fs.lstatSync).mockImplementation(() => { throw failed(code) })
    expect(() => resolveTidyFolder('/Users/li/Desktop', mac)).toThrow(expect.objectContaining(denied))
  })

  it('never opens a rejected path even when the error disappears on the next check', async () => {
    vi.mocked(fs.lstatSync).mockImplementationOnce(() => { throw failed('EIO') })
    const open = vi.spyOn(directories, 'openDirectory').mockRejectedValue(failed('EPERM'))
    await expect(listTidyFiles('/Users/li/Desktop', mac, 0)).rejects.toMatchObject({ reason: 'folder-unavailable', message: '无法读取这个文件夹' })
    expect(open).not.toHaveBeenCalled()
  })

  it.each(['EPERM', 'EACCES'])('explains %s when listing a folder without revealing the path', async (code) => {
    vi.spyOn(directories, 'openDirectory').mockRejectedValue(failed(code))
    await expect(listTidyFiles('/Users/li/Downloads', mac, 0)).rejects.toMatchObject(denied)
  })

  it.each(['ENOENT', 'EIO'])('does not suggest a permission change for %s', async (code) => {
    vi.spyOn(directories, 'openDirectory').mockRejectedValue(failed(code))
    await expect(listTidyFiles('/Users/li/Desktop', mac, 0)).rejects.toMatchObject({ reason: 'folder-unavailable', message: '无法读取这个文件夹' })
  })

  it('keeps the directory limit separate from permission errors', async () => {
    vi.spyOn(directories, 'openDirectory').mockRejectedValue(new DirectoryEntryLimitError('文件夹', 20_000))
    await expect(listTidyFiles('/Users/li/Desktop', mac, 0)).rejects.toMatchObject({ reason: 'folder-not-allowed', message: '文件夹里的文件太多，请先选择小一些的文件夹' })
  })

  it('does not suggest Mac settings on other systems', async () => {
    vi.spyOn(directories, 'openDirectory').mockRejectedValue(failed('EPERM'))
    for (const context of [windows, { ...mac, platform: 'linux' as const }]) {
      const folder = context === windows ? 'C:\\Users\\li\\Desktop' : '/Users/li/Desktop'
      await expect(listTidyFiles(folder, context, 0)).rejects.toMatchObject({ reason: 'folder-unavailable', message: '无法读取这个文件夹' })
    }
  })
})

describe('listTidyFiles', () => {
  let home: string
  let folder: string
  const old = new Date('2026-12-01T00:00:00Z')
  const context = (): FolderGuardContext => ({ platform: process.platform, home, ownFolders: [path.join(home, 'data')] })
  const later = () => Date.now() + 3_600_000

  beforeEach(() => {
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-home-')))
    folder = path.join(home, 'Downloads')
    fs.mkdirSync(folder)
  })
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }) })

  function write(name: string, date = old): void {
    fs.writeFileSync(path.join(folder, name), name)
    fs.utimesSync(path.join(folder, name), date, date)
  }

  // 临时目录在 Linux、Mac 上落在系统目录里，那两个平台用假的平台名绕不过去，改由 Windows 和下面的上下文验。
  function list(now = later()) {
    return listTidyFiles(folder, { ...context(), ...(process.platform === 'win32' ? {} : { platform: 'linux' as const }) }, now)
  }

  it('lists only plain files on this level', async () => {
    for (const name of ['合同.pdf', '.hidden', '~$合同.docx', 'desktop.ini', '微信.lnk', '电影.mp4.crdownload']) write(name)
    fs.mkdirSync(path.join(folder, '子文件夹'))
    fs.writeFileSync(path.join(folder, '子文件夹', '里面.txt'), '')
    fs.linkSync(path.join(folder, '合同.pdf'), path.join(home, 'other-link.pdf'))
    write('报价.xlsx')
    expect((await list()).files.map(({ name }) => name)).toEqual(['报价.xlsx'])
  })

  it('leaves out hidden files for both kinds of bot, and still lists when the system does not answer', async () => {
    for (const name of ['合同.pdf', '隐藏.csv']) write(name)
    const base: FolderGuardContext = { ...context(), platform: process.platform === 'win32' ? 'win32' : 'linux' }
    const names = async (listHiddenFiles: FolderGuardContext['listHiddenFiles']) => {
      const asked: FolderGuardContext = { ...base, listHiddenFiles }
      return [(await listTidyFiles(folder, asked, later())).files, await listSourceFiles(folder, asked)].map((files) => files.map(({ name }) => name).sort())
    }
    expect(await names(async () => new Set(['隐藏.csv']))).toEqual([['合同.pdf'], ['合同.pdf']])
    expect(await names(async () => { throw new Error('blocked') })).toEqual([['合同.pdf', '隐藏.csv'].sort(), ['合同.pdf', '隐藏.csv'].sort()])
  })

  it('skips files touched within ten minutes', async () => {
    write('刚下的.pdf', new Date())
    expect((await list(Date.now())).files).toEqual([])
    expect((await list()).files).toHaveLength(1)
  })

  it('refuses the real place of a home, settings or data folder that was moved to another disk', async () => {
    const disk = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), 'xm-disk-')))
    try {
      for (const name of ['home', 'claude', 'data', 'stuff']) fs.mkdirSync(path.join(disk, name))
      fs.mkdirSync(path.join(disk, 'home', 'Projects'))
      const link = (target: string, place: string) => fs.symlinkSync(path.join(disk, target), place, 'junction')
      link('claude', path.join(disk, 'home', '.claude'))
      link('data', path.join(disk, 'home', 'xm-data'))
      const linkedHome = path.join(home, 'linked-home')
      link('home', linkedHome)
      const moved: FolderGuardContext = { platform: process.platform === 'win32' ? 'win32' : 'linux', home: linkedHome, ownFolders: [path.join(linkedHome, 'xm-data')] }
      for (const name of ['home', 'claude', 'data']) expect(() => resolveTidyFolder(path.join(disk, name), moved), name).toThrow('无法整理')
      // 云端容器用 root 跑，它的主目录 /root 本身就算系统文件夹。
      if (process.getuid?.() !== 0) for (const name of ['stuff', 'home/Projects']) expect(resolveTidyFolder(path.join(disk, name), moved)).toBe(path.join(disk, name))
    } finally {
      await fs.promises.rm(disk, { recursive: true, force: true })
    }
  })

  it('lists at most 500 and counts the rest', async () => {
    for (let index = 0; index < 503; index += 1) write(`${index}.txt`)
    const { files, remaining } = await list()
    expect([files.length, remaining]).toEqual([500, 3])
  })

  it('refuses a code project and a missing folder', async () => {
    write('package.json')
    await expect(list()).rejects.toMatchObject({ reason: 'folder-not-allowed' })
    fs.rmSync(folder, { recursive: true })
    await expect(list()).rejects.toMatchObject({ reason: 'folder-unavailable' })
  })
})
