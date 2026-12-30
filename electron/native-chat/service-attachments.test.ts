import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachmentName } from '../picked-file'
import { decodeAttachmentText, type NativeChatAttachmentHost } from './service-attachments'
import { take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'

afterEach(cleanUpServices)

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const folder = path.resolve('/private-folder')

function host(files: Record<string, Buffer | string>, more: Partial<NativeChatAttachmentHost> = {}) {
  const read = async (filePath: string) => Buffer.from(files[path.basename(filePath)] ?? (() => { throw new Error(filePath) })())
  return {
    codec: { decode: () => null },
    inspectFile: vi.fn(async (filePath: string, headBytes: number) => ({ size: (await read(filePath)).length, head: (await read(filePath)).subarray(0, headBytes) })),
    readLocalFile: vi.fn(read),
    pickFiles: vi.fn(async () => Object.keys(files).map(name => path.join(folder, name))),
    readClipboardImage: vi.fn(async () => null), readClipboardFiles: vi.fn(async () => []), ...more,
  } satisfies NativeChatAttachmentHost
}

const answer = { defaultScript: { deltas: ['好的'], completionText: '好的' } }

describe('files that go with a message', () => {
  it('sends what the customer picked, never what the renderer claims about it, and only once', async () => {
    const f = fixture(answer, { attachments: host({ 'a.png': png, '说明.txt': '第一行' }) })
    const id = await f.create()
    const { added, limits } = take(await f.chat.selectAttachments({ conversationId: id }))
    expect(added).toMatchObject([
      { name: 'a.png', kind: 'image', mimeType: 'image/png', sizeBytes: png.length }, { name: '说明.txt', kind: 'text', sizeBytes: 9 },
    ])
    expect(JSON.stringify(added)).not.toContain('private-folder')
    expect(take(await f.chat.getProviderOptions({ providerId: 'codex' })).attachmentLimits).toEqual(limits)
    const input = { ...f.input(id), attachments: added.map(item => ({ ...item, name: '../假名字', sizeBytes: 1 })) }
    const sent = await f.chat.sendMessage(input)
    expect(sent).toMatchObject({ ok: true })
    await f.idle()
    expect(f.operations.at(-1)!.getCalls().sendMessage[0].attachments).toEqual(added)
    expect((await f.read(id)).messages[0].attachments).toEqual(added)
    // Asking again gives the same answer although the files are gone; other files make it another message.
    expect(await f.chat.sendMessage(input)).toEqual(sent)
    expect(await f.chat.sendMessage({ ...input, attachments: [added[0]] })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await f.chat.sendMessage({ ...input, clientRequestId: 'second' })).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_NOT_FOUND' } })
    expect(f.operations.flatMap(operation => operation.getCalls().sendMessage)).toHaveLength(1)
  })

  it('keeps files for another try if the message certainly was not sent', async () => {
    const f = fixture(answer, { attachments: host({ 'a.txt': '内容' }) })
    const id = await f.create()
    const { added } = take(await f.chat.selectAttachments())
    f.beginTurn.mockRejectedValueOnce(new Error('offline'))
    const input = { ...f.input(id), attachments: added }
    expect(await f.chat.sendMessage(input)).toMatchObject({ ok: false })
    expect(await f.chat.sendMessage({ ...input, clientRequestId: 'again' })).toMatchObject({ ok: true })
  })

  it('takes a screenshot or copied files from the clipboard, and nothing the renderer names', async () => {
    const readClipboardImage = vi.fn<() => Promise<Buffer | null>>(async () => png)
    const f = fixture(answer, { attachments: host({ 'a.txt': '一' }, { readClipboardImage, readClipboardFiles: async () => [path.join(folder, 'a.txt')] }) })
    expect(take(await f.chat.selectAttachments({ source: 'paste' })).added).toMatchObject([{ name: '截图', kind: 'image' }])
    readClipboardImage.mockResolvedValue(null)
    expect(take(await f.chat.selectAttachments({ source: 'paste' })).added).toMatchObject([{ name: 'a.txt', kind: 'text' }])
    for (const input of [{ source: 'drop' as const }, { files: [{ name: 'a.txt', sizeBytes: 3, bytes: Buffer.from('一') }] }, { items: [{ name: 'a.txt', kind: 'text' as const, sizeBytes: 1 }] }]) {
      expect(await f.chat.selectAttachments(input)).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    }
  })

  it('refuses a pasted screenshot for a text-only model before adding it to the draft', async () => {
    const files = host({}, { readClipboardImage: async () => png })
    const f = fixture(answer, { attachments: files })
    expect(await f.chat.selectAttachments({ source: 'paste', allowedKinds: ['text'] })).toMatchObject({
      ok: false, error: { code: 'ATTACHMENT_IMAGES_UNSUPPORTED', customerMessage: expect.stringContaining('图片') },
    })
    expect(f.chat.hasPendingAttachments()).toBe(false)
    expect(files.readClipboardFiles).not.toHaveBeenCalled()
    expect(take(await f.chat.selectAttachments({ source: 'paste' })).added).toMatchObject([{ name: '截图', kind: 'image' }])
  })

  it('keeps text files when a text-only model refuses a picked, copied or dropped picture', async () => {
    const files = { '图.png': png, '说明.txt': '已有文字' }
    const f = fixture(answer, { attachments: host(files, { readClipboardFiles: async () => Object.keys(files).map(name => path.join(folder, name)) }) })
    const dropped = Object.entries(files).map(([name, content]) => {
      const bytes = Buffer.from(content)
      return { name, bytes, sizeBytes: bytes.length }
    })
    for (const source of ['dialog', 'paste', 'drop'] as const) {
      const result = take(await f.chat.selectAttachments({ source, allowedKinds: ['text'], ...(source === 'drop' && { files: dropped }) }))
      expect(result.added).toMatchObject([{ name: '说明.txt', kind: 'text' }])
      expect(result.skippedReason).toContain('图.png')
    }
  })

  it('checks what is dropped on the page like any other file, and says what could not be added', async () => {
    const f = fixture(answer, { attachments: host({}) })
    const file = (name: string, content: Buffer | string, sizeBytes?: number) => {
      const bytes = new Uint8Array(Buffer.from(content))
      return { name, sizeBytes: sizeBytes ?? bytes.byteLength, bytes }
    }
    const drop = (...files: ReturnType<typeof file>[]) => f.chat.selectAttachments({ source: 'drop', files })
    const mixed = take(await drop(file('图.png', png), file('说明.txt', '第一行'), file('程序.exe', Buffer.from([0x4d, 0x5a, 0, 0]))))
    expect(mixed.added).toMatchObject([{ name: '图.png', kind: 'image', sizeBytes: png.length }, { name: '说明.txt', kind: 'text' }])
    expect(mixed.skippedReason).toContain('程序.exe')
    for (const [files, reason] of [
      [[file('大图.png', png.subarray(0, 16), 30 * 1024 * 1024)], '“大图.png”超过 20 MB，请更换较小的图片。'],
      [[file('空.txt', '')], '“空.txt”是空文件，没有内容。'],
      [[file('占着.png', png.subarray(0, 16), png.length)], '“占着.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。'],
      [[file('假图.png', '不是图片')], '“假图.png”不是可用的图片，请更换文件。'],
      [Array.from({ length: 6 }, (_, index) => file(`${index}.txt`, '字')), '每条消息最多添加 5 个附件。'],
    ] as const) {
      expect(await drop(...files)).toMatchObject({ ok: false, error: { customerMessage: reason } })
    }
  })

  it('reports a pasted screenshot only until it is removed, sent or its owner switches accounts', async () => {
    const f = fixture(answer, { attachments: host({}, { readClipboardImage: async () => png }) })
    const id = await f.create()
    const paste = async () => take(await f.chat.selectAttachments({ source: 'paste' })).added
    expect(f.chat.hasPendingAttachments()).toBe(false)
    const [removed] = await paste()
    expect(f.chat.hasPendingAttachments()).toBe(true)
    take(await f.chat.removeAttachment({ attachmentId: removed.attachmentId }))
    expect(f.chat.hasPendingAttachments()).toBe(false)
    const attachments = await paste()
    const input = { ...f.input(id), attachments }
    f.beginTurn.mockRejectedValueOnce(new Error('offline'))
    expect(await f.chat.sendMessage(input)).toMatchObject({ ok: false })
    expect(f.chat.hasPendingAttachments()).toBe(true)
    take(await f.chat.sendMessage({ ...input, clientRequestId: 'again' }))
    await f.idle()
    expect(f.chat.hasPendingAttachments()).toBe(false)
    await paste()
    await f.switchTo({ ...account, userId: 315 })
    expect(f.chat.hasPendingAttachments()).toBe(false)
  })

  it('says which file does not fit when nothing is left to add', async () => {
    const cases: [Record<string, Buffer | string>, string][] = [
      [{ 'b.zip': Buffer.from([80, 75, 3, 4, 0, 0, 0]) }, '暂不支持添加“b.zip”'],
      [{ 'a.txt': 'a'.repeat(256 * 1024 + 1) }, '“a.txt”超过 256 KB'],
      [{ 'a.txt': ' \n' }, '“a.txt”没有内容'],
      [Object.fromEntries([1, 2, 3, 4, 5, 6].map(number => [number + '.txt', 'a'])), '最多添加 5 个'],
    ]
    for (const [files, message] of cases) {
      const f = fixture(answer, { attachments: host(files) })
      const result = await f.chat.selectAttachments()
      expect(result).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining(message) } })
      expect(JSON.stringify(result)).not.toContain('private-folder')
    }
    for (const broken of ['inspectFile', 'readLocalFile'] as const) {
      const f = fixture(answer, { attachments: host({ 'a.txt': '一' }, { [broken]: async (filePath: string) => { throw new Error(filePath) } }) })
      const failed = await f.chat.selectAttachments()
      expect(failed).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: expect.stringContaining('“a.txt”无法读取') } })
      expect(JSON.stringify(failed)).not.toContain('private-folder')
    }
  })

  it('adds the good files and says which ones it left out', async () => {
    const cut = png.subarray(0, 12)
    const cases: [Record<string, Buffer | string>, string[], string | undefined][] = [
      [{ 'a.png': png, 'b.png': 'not a picture' }, ['a.png'], '“b.png”不是可用的图片，请更换文件。'],
      [{ 'b.png': '', 'c.png': cut, 'a.png': png }, ['a.png'], '“b.png”等 2 张打不开。'],
      [{ 'b.zip': Buffer.from([80, 75, 3, 4, 0, 0, 0]), 'c.png': '', 'a.txt': '一' }, ['a.txt'], '“b.zip”等 2 个文件打不开。'],
      [{ 'a.png': png }, ['a.png'], undefined],
    ]
    for (const [files, names, skippedReason] of cases) {
      const paths = Object.keys(files).map(name => path.join(folder, name))
      const f = fixture(answer, { attachments: host(files, { readClipboardFiles: async () => paths }) })
      for (const source of ['dialog', 'paste'] as const) {
        const result = take(await f.chat.selectAttachments({ source }))
        expect(result.added.map(({ name }) => name)).toEqual(names)
        expect(result.skippedReason).toBe(skippedReason)
        expect(JSON.stringify(result)).not.toContain('private-folder')
      }
    }
  })

  it('names a picture that is too large to shrink', async () => {
    const wide = Buffer.from(png)
    wide.writeUInt32BE(5000, 16)
    const f = fixture(answer, { attachments: host({ 'a.png': wide }) })
    expect(await f.chat.selectAttachments()).toMatchObject({ ok: false, error: { customerMessage: '“a.png”无法打开，请更换图片后重试' } })
  })

  it('counts what is already in the draft, and forgets what was removed or belongs to somebody else', async () => {
    const f = fixture(answer, { attachments: host({ 'a.txt': '一', 'b.txt': '二', 'c.txt': '三' }) })
    const { added } = take(await f.chat.selectAttachments())
    const existingAttachmentIds = added.map(item => item.attachmentId)
    expect(await f.chat.selectAttachments({ existingAttachmentIds })).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_LIMIT_EXCEEDED' } })
    take(await f.chat.removeAttachment({ attachmentId: existingAttachmentIds[0] }))
    expect(await f.chat.removeAttachment({ attachmentId: existingAttachmentIds[0] })).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_NOT_FOUND' } })
    await f.switchTo({ ...account, userId: 315 })
    expect(await f.chat.removeAttachment({ attachmentId: existingAttachmentIds[1] })).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_NOT_FOUND' } })
  })

  it('warns when the chosen model cannot see pictures, and says which ones it can', async () => {
    const f = fixture(answer, { attachments: host({ 'a.png': png, 'a.txt': '一' }) })
    const { added } = take(await f.chat.selectAttachments())
    const pendingAttachmentIds = added.map(item => item.attachmentId)
    const query = { providerId: 'codex', pendingAttachmentIds }
    expect(take(await f.chat.getProviderOptions(query))).toMatchObject({ models: [{ supportsImages: true }], attachmentWarnings: [] })
    f.listAccountModels.mockResolvedValue(['fake-model-unreadable'])
    await f.chat.toolsChanged()
    expect(take(await f.chat.getProviderOptions(query))).toMatchObject({
      models: [{ supportsImages: false }], attachmentWarnings: [{ incompatibleAttachmentIds: [pendingAttachmentIds[0]] }],
    })
  })

  it('offers nothing where no files can be picked', async () => {
    const f = fixture(answer)
    expect(take(await f.chat.getProviderOptions({ providerId: 'codex' })).attachmentLimits).toMatchObject({ maxCount: 0, allowedKinds: [] })
    expect(await f.chat.selectAttachments()).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
  })
})

describe('reading a file', () => {
  it('understands what Windows programs save, and refuses what is not text', () => {
    expect(decodeAttachmentText(Buffer.from('你好'))).toBe('你好')
    expect(decodeAttachmentText(Buffer.from('\ufeff你好'))).toBe('你好')
    expect(decodeAttachmentText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))).toBe('你好')
    expect(decodeAttachmentText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好', 'utf16le')]))).toBe('你好')
    expect(decodeAttachmentText(Buffer.from([1, 2, 3, 0, 0]))).toBeNull()
  })

  it('shows only a short name on one line', () => {
    expect(attachmentName(path.join(folder, 'a\nb\u202e.txt'))).toBe('a b .txt')
    expect(attachmentName(path.join(folder, 'x'.repeat(200) + '.txt'))).toMatch(/^x+…\.txt$/)
    expect(attachmentName(path.join(folder, 'x'.repeat(200) + '.txt'))).toHaveLength(120)
  })
})
