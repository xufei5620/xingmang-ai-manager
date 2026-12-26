import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { describeForbiddenFolder, folderDisplayName, listTidyFiles, normalizeFolderName, type FolderGuardContext } from './tidy-folder'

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

  it('skips files touched within ten minutes', async () => {
    write('刚下的.pdf', new Date())
    expect((await list(Date.now())).files).toEqual([])
    expect((await list()).files).toHaveLength(1)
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
