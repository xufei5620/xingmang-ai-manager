import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatAttachments } from '../native-chat/service-attachments'
import { createChatScope } from '../native-chat/service-scope'
import { buildAttachmentFilters, createChatFileHost } from './chat-files'

const openPath = vi.hoisted(() => vi.fn(async (_: string) => undefined))
const showItemInFolder = vi.hoisted(() => vi.fn())
const showOpenDialog = vi.hoisted(() => vi.fn())
const createDomainExternalShell = vi.hoisted(() => vi.fn((_: unknown) => ({ openPath })))
vi.mock('electron', () => ({ app: {}, clipboard: {}, dialog: { showOpenDialog }, nativeImage: {}, shell: { showItemInFolder } }))
vi.mock('./ai-services', () => ({ nativeChatImageCodec: {} }))
vi.mock('./ui-domains/external-shell', () => ({ createDomainExternalShell }))

describe('opening the chosen folder', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('preselects the existing workspace only for confirmation and never creates a folder there', async () => {
    const { chooseFolder } = createChatFileHost(() => null)
    const original = path.resolve('workspace')
    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [original] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [original] })
    expect(await chooseFolder(original)).toBeNull()
    expect(showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining('确认'), buttonLabel: '确认工作目录', defaultPath: original, properties: ['openDirectory'],
    }))
    expect(await chooseFolder()).toBe(original)
    expect(showOpenDialog).toHaveBeenLastCalledWith({ title: '选择工作文件夹', properties: ['openDirectory', 'createDirectory'] })
  })

  it('uses measured integrity even when the CLI mode is same-user', async () => {
    for (const highIntegrity of [true, undefined, false]) {
      const parts = { platform: 'win32' as const, windowsExecution: { mode: 'same-user' as const, highIntegrity } }
      const { openFile, openFolder } = createChatFileHost(() => null, parts)
      await openFile('C:\\work\\note.txt', 'same-user')
      await openFolder('C:\\work', 'same-user')
      expect(createDomainExternalShell).toHaveBeenLastCalledWith(parts)
    }
  })

  it.each(['/work/项目.v2', '/work/shop.1.2.3', '/work/example.dev'])('opens the ordinary Mac folder %s directly', async directory => {
    const { openFolder } = createChatFileHost(() => null, { platform: 'darwin', windowsExecution: { mode: 'same-user' } })
    await openFolder(directory)
    expect(openPath).toHaveBeenCalledWith(directory)
    expect(showItemInFolder).not.toHaveBeenCalled()
  })

  it.each([
    '/work/demo.app', '/work/Demo.APP', '/work/job.workflow', '/work/tool.bundle',
    '/work/installer.pkg', '/work/setup.command', '/work/link.webloc',
  ])('selects the Mac package or runnable name %s in Finder without launching it', async directory => {
    const { openFolder } = createChatFileHost(() => null, { platform: 'darwin', windowsExecution: { mode: 'same-user' } })
    await openFolder(directory)
    expect(showItemInFolder).toHaveBeenCalledWith(directory)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('opens it directly only when this is known to run as an ordinary user', async () => {
    for (const mode of ['same-user', 'trusted-only', undefined] as const) {
      const { openFolder } = createChatFileHost(() => null, mode && {
        platform: 'win32', windowsExecution: { mode, highIntegrity: mode === 'trusted-only' },
      })
      await openFolder('/work/shop', mode)
    }
    expect(createDomainExternalShell.mock.calls.map(([parts]) => (parts as { windowsExecution: { highIntegrity: boolean } }).windowsExecution.highIntegrity)).toEqual([false, true, true])
    expect(openPath.mock.calls).toEqual([['/work/shop'], ['/work/shop'], ['/work/shop']])
  })

  it('uses the same launcher for allowed files, and only selects a file when asked to reveal it', async () => {
    const { openFile, revealFile } = createChatFileHost(() => null)
    const file = '/work/shop/note.txt'
    await openFile(file, 'trusted-only')
    expect(createDomainExternalShell).toHaveBeenLastCalledWith(expect.objectContaining({ windowsExecution: { highIntegrity: true, mode: 'trusted-only' } }))
    expect(openPath).toHaveBeenLastCalledWith(file)
    await revealFile('/work/shop/app.cmd')
    expect(showItemInFolder).toHaveBeenCalledWith('/work/shop/app.cmd')
    expect(openPath).not.toHaveBeenCalledWith('/work/shop/app.cmd')
  })
})

describe('adding real files to a message', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9', 'hex')
  const webp = Buffer.concat([Buffer.from('RIFF\x16\0\0\0WEBPVP8X\x0a\0\0\0', 'latin1'), Buffer.alloc(10)])
  let folder: string

  beforeEach(async () => { folder = await fs.promises.mkdtemp(path.join(fs.realpathSync.native(os.tmpdir()), 'xingmang-attach-')) })
  afterEach(async () => { await fs.promises.rm(folder, { recursive: true, force: true }) })

  /** The same files once from the dialog and once copied in a file manager. */
  async function add(...names: string[]) {
    const files = names.map((name) => path.join(folder, name))
    const { attachments } = createChatFileHost(() => null)
    const readLocalFile = vi.fn(attachments.readLocalFile)
    const { methods } = createNativeChatAttachments(createChatScope(() => ({ siteId: 'xm', userId: 7, sessionRevision: 1 })), {
      ...attachments, readLocalFile, pickFiles: async () => files, readClipboardImage: async () => null, readClipboardFiles: async () => files,
    })
    const [picked, pasted] = [await methods.selectAttachments({ source: 'dialog' }), await methods.selectAttachments({ source: 'paste' })]
    const say = (result: typeof picked) => result.ok ? result.data.added.map(({ name, kind, mimeType }) => [name, kind, mimeType]) : result.error.customerMessage
    expect(say(pasted)).toEqual(say(picked))
    expect(JSON.stringify([picked, pasted])).not.toContain(path.basename(folder))
    return { said: say(picked), readLocalFile }
  }

  function write(name: string, content: Buffer | string): string {
    fs.writeFileSync(path.join(folder, name), content)
    return name
  }

  function writeOfSize(name: string, bytes: number): string {
    write(name, '')
    fs.truncateSync(path.join(folder, name), bytes)
    return name
  }

  it('says empty, too large and unreadable apart, the same from the dialog and from the clipboard', async () => {
    const tooLarge = 20 * 1024 * 1024 + 1
    expect((await add(write('空.txt', ''))).said).toBe('“空.txt”是空文件，没有内容。')
    expect((await add(write('空.png', ''))).said).toBe('“空.png”是空文件，没有内容。')
    expect((await add(writeOfSize('大.log', tooLarge))).said).toBe('“大.log”超过 20 MB。请将文件放入项目文件夹，再让 AI 读取。')
    writeOfSize('大.png', tooLarge)
    const picture = fs.openSync(path.join(folder, '大.png'), 'r+')
    fs.writeSync(picture, png)
    fs.closeSync(picture)
    expect((await add('大.png')).said).toBe('“大.png”超过 20 MB，请更换较小的图片。')
    expect((await add('不在了.txt')).said).toBe('“不在了.txt”无法读取，可能已被移走、正被其他程序使用，或没有权限。')
  })

  it('refuses a file that only calls itself a picture, after a look at its beginning', async () => {
    for (const [name, content] of [
      ['笔记.jpg', '其实是文字'], ['笔记.PNG', 'BM 开头的文字'], ['压缩包.jpeg', Buffer.from('504b030414000000', 'hex')], ['开头是图.webp', 'RIFF1234 不是图片'],
    ] as const) {
      const { said, readLocalFile } = await add(write(name, content))
      expect(said).toBe(`“${name}”不是可用的图片，请更换文件。`)
      expect(readLocalFile).not.toHaveBeenCalled()
    }
  })

  it('says that a picture is damaged when it begins like one and does not go on like one', async () => {
    const withoutEnd = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.alloc(64, 0x20)])
    for (const [name, content] of [['坏了.png', png.subarray(0, 12)], ['传了一半.jpg', withoutEnd]] as const) {
      expect((await add(write(name, content))).said).toBe(`“${name}”不完整或已损坏，请重新保存或更换图片。`)
    }
  })

  it('takes every real picture for what it is, whatever its name says', async () => {
    write('a.png', png)
    write('b.jpg', jpeg)
    write('c.webp', webp)
    expect((await add('a.png', 'b.jpg', 'c.webp')).said).toEqual([['a.png', 'image', 'image/png'], ['b.jpg', 'image', 'image/jpeg'], ['c.webp', 'image', 'image/webp']])
    write('png.jpg', png)
    write('jpg.png', jpeg)
    write('webp.jpeg', webp)
    write('png.txt', png)
    expect((await add('png.jpg', 'jpg.png', 'webp.jpeg', 'png.txt')).said).toEqual([
      ['png.jpg', 'image', 'image/png'], ['jpg.png', 'image', 'image/jpeg'], ['webp.jpeg', 'image', 'image/webp'], ['png.txt', 'image', 'image/png'],
    ])
    // Some phones put more data after the picture.
    expect((await add(write('手机照片.jpg', Buffer.concat([jpeg, Buffer.from('trailer')])))).said).toEqual([['手机照片.jpg', 'image', 'image/jpeg']])
  })

  it('does not call a picture of another kind a false one', async () => {
    for (const [name, head] of [
      ['动图.gif', 'GIF89a'], ['动图.jpg', 'GIF87a'], ['照片.heic', '\0\0\0\x18ftypheic'], ['照片.jpg', '\0\0\0\x18ftypmif1'], ['照片.heif', '\0\0\0\x18ftypmiaf'], ['连拍.HEIC', '\0\0\0\x18ftypheix'], ['少见.avif', '\0\0\0\x18ftyp1pic'], ['图.bmp', 'BM\x36\0\0\0\0\0\0\0'], ['扫描.tif', 'II*\0'],
    ] as const) {
      expect((await add(write(name, Buffer.concat([Buffer.from(head, 'latin1'), Buffer.alloc(32, 1)])))).said).toBe(`暂不支持“${name}”这种图片，请转换为 PNG 或 JPG 后添加。`)
    }
  })

  it('still takes text, also when its name is unusual', async () => {
    write('说明.txt', '第一行')
    write('GIF89a', 'BM GIF 都只是文字')
    expect((await add('说明.txt', 'GIF89a')).said).toEqual([['说明.txt', 'text', 'text/plain'], ['GIF89a', 'text', 'text/plain']])
  })
})

describe('chat file dialogs', () => {
  it('offers pictures and text together, with every file as a second choice', () => {
    const [first, second] = buildAttachmentFilters(['image', 'text'])
    expect(first.extensions).toEqual(expect.arrayContaining(['png', 'webp', 'txt', 'md']))
    expect(second).toEqual({ name: '所有文件', extensions: ['*'] })
  })

  it('keeps to one kind when only that kind is allowed', () => {
    expect(buildAttachmentFilters(['image'])).toEqual([{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }])
    expect(buildAttachmentFilters(['text'])[0].extensions).not.toContain('png')
  })
})
