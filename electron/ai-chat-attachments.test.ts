import { describe, expect, it, vi } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS, createChatAttachmentService, prepareChatImage, prepareImageReference, type ChatAttachmentStore, type ChatImageCodec } from './ai-chat-attachments'
import type { AiStoredAsset } from './ai-asset-store'

function png(width: number, height: number, size = 64): Buffer {
  const bytes = Buffer.alloc(Math.max(size, 24))
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function codec(pngSize: number, jpegSizes: Record<number, number> = {}): ChatImageCodec & { decode: ReturnType<typeof vi.fn> } {
  return {
    decode: vi.fn(() => ({
      width: 2048,
      height: 1024,
      png: () => png(2048, 1024, pngSize),
      jpeg: (quality: number) => Buffer.alloc(jpegSizes[quality] ?? CHAT_ATTACHMENT_LIMITS.storedBytes * 2, 1),
    })),
  }
}

function asset(assetId: string): AiStoredAsset {
  return { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: `xingmang-${assetId}.png` }
}

function store(overrides: Partial<ChatAttachmentStore> = {}): ChatAttachmentStore & { stored: Buffer[] } {
  const stored: Buffer[] = []
  return {
    stored,
    readLocalFile: vi.fn(async () => png(800, 600)),
    inspectLocalFile: vi.fn(async () => 'unreadable' as const),
    storeLocalBytes: vi.fn(async (_userId: number, bytes: Buffer) => { stored.push(bytes); return asset(String(stored.length).padStart(43, 'a')) }),
    readOwned: vi.fn(async (_userId: number, assetId: string) => ({ asset: asset(assetId), bytes: png(10, 10) })),
    ...overrides,
  }
}
import type { RefusedFile } from './picked-file'

describe('prepareChatImage', () => {
  it('keeps a small image byte for byte', () => {
    const bytes = png(800, 600)
    const images = codec(10)
    expect(prepareChatImage(bytes, images)).toBe(bytes)
    expect(images.decode).not.toHaveBeenCalled()
  })

  it('shrinks an oversized screenshot and prefers PNG when it fits', () => {
    const result = prepareChatImage(png(5000, 2500), codec(1000))
    expect(result.readUInt32BE(16)).toBe(2048)
  })

  it('falls back to JPEG at falling quality when PNG stays too big', () => {
    const tooBig = CHAT_ATTACHMENT_LIMITS.storedBytes + 1
    const result = prepareChatImage(png(5000, 2500), codec(tooBig, { 85: tooBig, 70: 500 }))
    expect(result.length).toBe(500)
  })

  it('explains when nothing fits, when the file is not an image, and when it is far too big', () => {
    const tooBig = CHAT_ATTACHMENT_LIMITS.storedBytes + 1
    expect(() => prepareChatImage(png(5000, 2500), codec(tooBig))).toThrow('缩小截图范围')
    expect(() => prepareChatImage(Buffer.from('not an image at all, just text'), codec(10))).toThrow('PNG、JPG 和 WebP')
    expect(() => prepareChatImage(Buffer.alloc(CHAT_ATTACHMENT_LIMITS.sourceBytes + 1), codec(10))).toThrow('20 MB')
    expect(() => prepareChatImage(png(5000, 2500), { decode: () => null })).toThrow('无法打开')
  })
})

describe('prepareImageReference', () => {
  // Gemini 带参考图走对话接口：作品库里 4K 的成图比对话附图的 20 MB 原图上限还大，照样收，缩到对话附图那个标准再发。
  it('takes a library picture larger than a chat attachment source and shrinks it like one', () => {
    const images = codec(1000)
    const result = prepareImageReference(png(4096, 4096, CHAT_ATTACHMENT_LIMITS.sourceBytes + 1), images)
    expect(result.readUInt32BE(16)).toBe(2048)
    expect(images.decode).toHaveBeenCalledWith(expect.any(Buffer), CHAT_ATTACHMENT_LIMITS.maxEdge)
  })

  it('keeps a reference that already fits and refuses one past the edit source limit', () => {
    const bytes = png(800, 600)
    expect(prepareImageReference(bytes, codec(10))).toBe(bytes)
    expect(() => prepareImageReference(Buffer.alloc(CHAT_ATTACHMENT_LIMITS.referenceSourceBytes + 1), codec(10))).toThrow('64 MB')
  })
})

describe('chat attachment service', () => {
  it('counts against the limit of the page that asks, and against the chat page when none is given', async () => {
    const pickFiles = vi.fn(async () => ['/a.png'])
    const readClipboardImage = vi.fn(async () => png(10, 10))
    const service = createChatAttachmentService({ store: store(), codec: codec(10), pickFiles, readClipboardImage, readClipboardFiles: async () => [] })
    await expect(service.pick(7, 5)).rejects.toThrow('最多附带 4 张图片')
    await expect(service.paste(7, 5)).rejects.toThrow('最多附带 4 张图片')
    await expect(service.pick(7, 9, pickFiles, 8)).rejects.toThrow('最多附带 8 张图片')
    await expect(service.paste(7, 9, 8)).rejects.toThrow('最多附带 8 张图片')
    expect(pickFiles).not.toHaveBeenCalled()
    expect(readClipboardImage).not.toHaveBeenCalled()
    await expect(service.pick(7, 8, pickFiles, 8)).resolves.toHaveLength(1)
    await expect(service.paste(7, 8, 8)).resolves.toHaveLength(1)
  })

  it('stores every picked image after all of them were checked', async () => {
    const files = store()
    const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => ['/a.png', '/b.png'], readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    const assets = await service.pick(7, 4)
    expect(assets).toHaveLength(2)
    expect(files.storeLocalBytes).toHaveBeenCalledTimes(2)
    expect(files.storeLocalBytes).toHaveBeenCalledWith(7, expect.any(Buffer))
  })

  // R28-6：作品库按内容存，同一张图的两份文件拿回同一个编号；一条消息里不能带两遍。
  it('returns each stored picture once when two picked files hold the same image', async () => {
    const contents: Record<string, Buffer> = { '/a.png': png(800, 600), '/a-copy.png': png(800, 600), '/b.png': png(640, 480) }
    const files = store({
      readLocalFile: vi.fn(async (filePath: string) => contents[filePath]),
      storeLocalBytes: vi.fn(async (_userId: number, bytes: Buffer) => asset(String(bytes.readUInt32BE(16)).padStart(43, 'a'))),
    })
    const picked = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => ['/a.png', '/a-copy.png', '/b.png'], readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    expect((await picked.pick(7, 4)).map((item) => item.assetId)).toEqual(['800'.padStart(43, 'a'), '640'.padStart(43, 'a')])
    const pasted = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => ['/a.png', '/a-copy.png'] })
    expect((await pasted.paste(7, 4)).map((item) => item.assetId)).toEqual(['800'.padStart(43, 'a')])
  })

  it('stores nothing when the picker is canceled, too many are chosen, or one file is bad', async () => {
    const canceled = store()
    await expect(createChatAttachmentService({ store: canceled, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => [] }).pick(7, 4)).resolves.toEqual([])

    const crowded = store()
    await expect(createChatAttachmentService({ store: crowded, codec: codec(10), pickFiles: async () => ['/a', '/b', '/c'], readClipboardImage: async () => null, readClipboardFiles: async () => [] }).pick(7, 2))
      .rejects.toThrow('还可添加 2 张')

    let calls = 0
    const mixed = store({ readLocalFile: vi.fn(async () => (++calls === 2 ? Buffer.from('text file contents here!!') : png(10, 10))) })
    await expect(createChatAttachmentService({ store: mixed, codec: codec(10), pickFiles: async () => ['/a', '/b'], readClipboardImage: async () => null, readClipboardFiles: async () => [] }).pick(7, 4))
      .rejects.toThrow('不是可用的图片')

    for (const files of [canceled, crowded, mixed]) expect(files.storeLocalBytes).not.toHaveBeenCalled()
  })

  it('rejects an out-of-range remaining count before opening the picker', async () => {
    const pickFiles = vi.fn(async () => ['/a'])
    const service = createChatAttachmentService({ store: store(), codec: codec(10), pickFiles, readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    for (const remaining of [0, 5, 1.5, Number.NaN]) await expect(service.pick(7, remaining)).rejects.toThrow('最多附带 4 张')
    expect(pickFiles).not.toHaveBeenCalled()
  })

  it('stores dropped pictures like picked ones and names the ones it cannot use', async () => {
    const files = store()
    const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    const file = (name: string, bytes: Buffer, sizeBytes = bytes.length) => ({ name, sizeBytes, bytes: new Uint8Array(bytes) })
    const refused: RefusedFile[] = []
    const added = await service.drop(7, 8, [
      file('门头.png', png(800, 600)), file('说明.txt', Buffer.from('文字')), file('空.png', Buffer.alloc(0)), file('大.png', png(10, 10).subarray(0, 16), 30 * 1024 * 1024),
      file('占着.png', Buffer.alloc(0), 100),
    ], 8, (item) => refused.push(item))
    expect(added).toHaveLength(1)
    expect(refused.map(({ reason }) => reason)).toEqual([
      '“说明.txt”不是可用的图片，仅支持 PNG、JPG 和 WebP', '“空.png”是空文件，没有内容。', '“大.png”超过 20 MB，请更换较小的图片。',
      '“占着.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。',
    ])
    await expect(service.drop(7, 1, [file('a.png', png(8, 8)), file('b.png', png(8, 8))])).rejects.toThrow('还可添加 1 张图片')
    expect(files.readLocalFile).not.toHaveBeenCalled()
  })

  it('reads a pasted screenshot from the clipboard, or nothing when it holds no image', async () => {
    const files = store()
    const empty = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    await expect(empty.paste(7, 4)).resolves.toEqual([])
    const full = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => png(1280, 720), readClipboardFiles: async () => [] })
    await expect(full.paste(7, 4)).resolves.toEqual([expect.objectContaining({ localUrl: expect.stringMatching(/^xingmang-asset:\/\/image\//) })])
  })

  it('takes image files copied in a file manager through the same checks as the picker', async () => {
    const files = store()
    const readClipboardFiles = vi.fn(async () => ['/shots/a.png', '/shots/b.png'])
    const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => { throw new Error('the picker is not opened on paste') }, readClipboardImage: async () => null, readClipboardFiles })
    await expect(service.paste(7, 4)).resolves.toHaveLength(2)
    expect(files.readLocalFile).toHaveBeenNthCalledWith(1, '/shots/a.png', CHAT_ATTACHMENT_LIMITS.sourceBytes)
    expect(files.readLocalFile).toHaveBeenNthCalledWith(2, '/shots/b.png', CHAT_ATTACHMENT_LIMITS.sourceBytes)
    expect(files.storeLocalBytes).toHaveBeenCalledTimes(2)
  })

  it('prefers the bitmap when the clipboard carries both a picture and files, as pasting always did', async () => {
    const files = store()
    const readClipboardFiles = vi.fn(async () => ['/cache/a.dat'])
    const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => png(640, 480), readClipboardFiles })
    await expect(service.paste(7, 4)).resolves.toHaveLength(1)
    expect(readClipboardFiles).not.toHaveBeenCalled()
    expect(files.readLocalFile).not.toHaveBeenCalled()
  })

  it('stores no copied file when too many are copied, one cannot be read, or one is not a usable image', async () => {
    const crowded = store()
    await expect(createChatAttachmentService({ store: crowded, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => ['/a.png', '/b.png', '/c.png'] }).paste(7, 2))
      .rejects.toThrow('还可添加 2 张')
    expect(crowded.readLocalFile).not.toHaveBeenCalled()

    const unreadable = store({ readLocalFile: vi.fn(async (filePath: string) => { if (filePath === '/b.png') throw new Error('AI 图片资产文件无效或超过安全上限'); return png(10, 10) }) })
    await expect(createChatAttachmentService({ store: unreadable, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => ['/a.png', '/b.png'] }).paste(7, 4))
      .rejects.toThrow('有图片无法读取')

    const notAnImage = store({ readLocalFile: vi.fn(async () => Buffer.from('GIF89a and then some bytes')) })
    await expect(createChatAttachmentService({ store: notAnImage, codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => ['/moving.gif'] }).paste(7, 4))
      .rejects.toThrow('仅支持 PNG、JPG 和 WebP')

    for (const files of [crowded, unreadable, notAnImage]) expect(files.storeLocalBytes).not.toHaveBeenCalled()
  })

  // 三种原因合成一句时，客户选了一张空的图，看到的是“无法读取或超过 20 MB”。
  it('says whether the bad picture is empty, too large or unreadable, and names it for the page only', async () => {
    const said = {
      empty: '是空文件，没有内容。',
      'too-large': '超过 20 MB，请更换较小的图片。',
      unreadable: '无法读取，可能已被移走、正被其他程序使用，或没有权限。',
    } as const
    for (const problem of ['empty', 'too-large', 'unreadable'] as const) {
      const files = store({
        readLocalFile: vi.fn(async (filePath: string) => { if (filePath.endsWith('b.png')) throw new Error('AI 图片资产文件无效或超过安全上限'); return png(10, 10) }),
        inspectLocalFile: vi.fn(async () => problem),
      })
      const paths = ['/private/a.png', '/private/b.png']
      const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => paths, readClipboardImage: async () => null, readClipboardFiles: async () => paths })
      for (const add of [service.pick(7, 4), service.paste(7, 4)]) {
        // message 会进运行日志，里面不带客户的文件名。
        await expect(add).rejects.toMatchObject({ message: `有图片${said[problem]}`, customerMessage: `“b.png”${said[problem]}` })
      }
      expect(files.inspectLocalFile).toHaveBeenCalledWith('/private/b.png', CHAT_ATTACHMENT_LIMITS.sourceBytes)
      expect(files.storeLocalBytes).not.toHaveBeenCalled()
    }
  })

  it('stores the good ones and hands over the bad ones, each by name, to a page that takes them', async () => {
    const contents: Record<string, Buffer> = { '/x/a.png': png(10, 10), '/x/b.png': Buffer.from('text file contents here!!'), '/x/d.png': png(20, 20) }
    const files = store({ readLocalFile: vi.fn(async (filePath: string) => contents[filePath] ?? (() => { throw new Error('gone') })()) })
    const paths = Object.keys(contents).concat('/x/c.png')
    const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => paths, readClipboardImage: async () => null, readClipboardFiles: async () => paths })
    for (const add of [service.pick, (userId: number, remaining: number, _pick: undefined, limit: number | undefined, onRefused: (file: RefusedFile) => void) => service.paste(userId, remaining, limit, onRefused)]) {
      const refused: RefusedFile[] = []
      await expect(add(7, 4, undefined, undefined, (file) => refused.push(file))).resolves.toHaveLength(2)
      expect(refused).toEqual([
        { name: 'b.png', reason: '“b.png”不是可用的图片，仅支持 PNG、JPG 和 WebP' },
        { name: 'c.png', reason: '“c.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。' },
      ])
    }
    // 全都不行还是整个算失败，说第一张。
    paths.splice(0, paths.length, '/x/b.png', '/x/c.png')
    await expect(service.pick(7, 4, undefined, undefined, () => undefined)).rejects.toMatchObject({ message: '该文件不是可用的图片，仅支持 PNG、JPG 和 WebP', customerMessage: expect.stringContaining('“b.png”') })
  })

  it('never looks twice at a picture that could be read', async () => {
    const files = store()
    const service = createChatAttachmentService({ store: files, codec: codec(10), pickFiles: async () => ['/a.png'], readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    await expect(service.pick(7, 4)).resolves.toHaveLength(1)
    expect(files.inspectLocalFile).not.toHaveBeenCalled()
  })

  it('rejects an out-of-range remaining count before reading the clipboard', async () => {
    const readClipboardImage = vi.fn(async () => png(10, 10))
    const readClipboardFiles = vi.fn(async () => ['/a.png'])
    const service = createChatAttachmentService({ store: store(), codec: codec(10), pickFiles: async () => [], readClipboardImage, readClipboardFiles })
    for (const remaining of [0, 5, 1.5, Number.NaN]) await expect(service.paste(7, remaining)).rejects.toThrow('最多附带 4 张')
    expect(readClipboardImage).not.toHaveBeenCalled()
    expect(readClipboardFiles).not.toHaveBeenCalled()
  })

  it('sends only attachment-sized images from the store', async () => {
    const service = createChatAttachmentService({ store: store(), codec: codec(10), pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => [] })
    await expect(service.readDataUri(7, 'a'.repeat(43))).resolves.toMatch(/^data:image\/png;base64,/)
    const large = createChatAttachmentService({
      store: store({ readOwned: vi.fn(async (_userId: number, assetId: string) => ({ asset: asset(assetId), bytes: Buffer.alloc(CHAT_ATTACHMENT_LIMITS.storedBytes + 1) })) }),
      codec: codec(10),
      pickFiles: async () => [],
      readClipboardImage: async () => null,
      readClipboardFiles: async () => [],
    })
    await expect(large.readDataUri(7, 'a'.repeat(43))).rejects.toThrow()
  })
})
