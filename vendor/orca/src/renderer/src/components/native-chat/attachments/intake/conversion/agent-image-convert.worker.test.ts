// @vitest-environment happy-dom
// XINGMANG-HOOK: Verify M0-01 §4 and 2562-2 HEIC/HEIF conversion, single-pass Display P3 draw, truncation/size checks, no-decoder refusal, and ordinary image pass-through.
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockReads = vi.hoisted(() => ({
  readRuntimeFileBytes: vi.fn()
}))

vi.mock('@/runtime/files/reads/runtime-paged-file-read', () => ({
  readRuntimeFileBytes: mockReads.readRuntimeFileBytes
}))

vi.mock('@/lib/files/drop/browser-attachment-files', () => ({
  readBrowserAttachmentFile: () => undefined
}))

import { i18n } from '@/i18n/i18n'
import enLocale from '@/i18n/locales/en.json'
import zhLocale from '@/i18n/locales/zh.json'
import { isAgentConvertibleImagePath } from '../../../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { heicImageProperties } from '../../../../../../../shared/file-content/agent-image-container-structure'
import { attachConvertingImages } from '../native-chat-image-conversion'
import {
  convertAgentImage,
  decodeAgentImage,
  handleAgentImageConvertMessage,
  type AgentImageConvertResponse
} from './agent-image-convert.worker'

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function u16be(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff]
}

function asciiBytes(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0))
}

function box(type: string, payload: number[]): number[] {
  return [...u32be(8 + payload.length), ...asciiBytes(type), ...payload]
}

function buildHeicBytes(options: {
  brand: 'heic' | 'mif1'
  width: number
  height: number
  displayP3?: boolean
  truncated?: boolean
}): ArrayBuffer {
  const ftyp = box('ftyp', [...asciiBytes(options.brand), ...u32be(0), ...asciiBytes(options.brand)])
  const ispe = box('ispe', [0, 0, 0, 0, ...u32be(options.width), ...u32be(options.height)])
  const props = [...ispe]
  if (options.displayP3) {
    // nclx colour_primaries = 12 (Display P3)
    const colr = box('colr', [...asciiBytes('nclx'), ...u16be(12), ...u16be(13), ...u16be(1), 0])
    props.push(...colr)
  }
  const ipco = box('ipco', props)
  const iprp = box('iprp', ipco)
  // FullBox: 4 version/flag bytes + child boxes
  const meta = box('meta', [0, 0, 0, 0, ...iprp])
  const all = [...ftyp, ...meta]
  if (options.truncated) {
    all.pop()
  }
  return new Uint8Array(all).buffer
}

type CanvasSpyStats = {
  drawImageCalls: number
  getImageDataCalls: number
  putImageDataCalls: number
  convertToBlobCalls: number
}

function stubOffscreenCanvas(jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])): CanvasSpyStats {
  const stats: CanvasSpyStats = {
    drawImageCalls: 0,
    getImageDataCalls: 0,
    putImageDataCalls: 0,
    convertToBlobCalls: 0
  }

  class MockOffscreenCanvas {
    readonly width: number
    readonly height: number
    private readonly ctx = {
      fillStyle: '#000000',
      imageSmoothingQuality: 'low',
      setTransform: () => {},
      fillRect: () => {},
      drawImage: () => {
        stats.drawImageCalls += 1
      },
      getImageData: () => {
        stats.getImageDataCalls += 1
        return { data: new Uint8ClampedArray(this.width * this.height * 4) }
      },
      putImageData: () => {
        stats.putImageDataCalls += 1
      }
    }

    constructor(width: number, height: number) {
      this.width = width
      this.height = height
    }

    getContext(kind: string) {
      return kind === '2d' ? this.ctx : null
    }

    async convertToBlob(): Promise<Blob> {
      stats.convertToBlobCalls += 1
      return new Blob([jpegBytes], { type: 'image/jpeg' })
    }
  }

  vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas)
  return stats
}

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await i18n.changeLanguage('en')
})

describe('agent-image-convert.worker', () => {
  it('converts valid sRGB HEIC and valid HEIF via single drawImage and closes bitmap', async () => {
    for (const [brand, expectedMime] of [
      ['heic', 'image/heic'],
      ['mif1', 'image/heif']
    ] as const) {
      const stats = stubOffscreenCanvas()
      const close = vi.fn()
      const seenTypes: string[] = []
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async (blob: Blob) => {
          seenTypes.push(blob.type)
          return { width: 80, height: 60, close }
        })
      )

      const bytes = buildHeicBytes({ brand, width: 80, height: 60 })
      const posted: AgentImageConvertResponse[] = []
      await handleAgentImageConvertMessage({
        data: bytes,
        postMessage: (message) => posted.push(message)
      })

      expect(seenTypes).toEqual([expectedMime])
      expect(close).toHaveBeenCalledTimes(1)
      expect(stats.getImageDataCalls).toBe(0)
      expect(stats.putImageDataCalls).toBe(0)
      expect(stats.drawImageCalls).toBe(2) // decode + final JPEG resize/encode
      expect(posted).toHaveLength(1)
      expect(posted[0]?.ok).toBe(true)
      if (posted[0]?.ok) {
        expect(new Uint8Array(posted[0].jpeg)).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))
      }
    }
  })

  it('draws Display P3 HEIC onto the sRGB canvas only once without getImageData/putImageData re-tagging', async () => {
    const bytes = buildHeicBytes({ brand: 'heic', width: 40, height: 30, displayP3: true })
    expect(heicImageProperties(new DataView(bytes))).toEqual({ pixels: 1200, displayP3: true })

    const stats = stubOffscreenCanvas()
    const close = vi.fn()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 40, height: 30, close }))
    )

    const decoded = await decodeAgentImage(bytes)
    expect(decoded.width).toBe(40)
    expect(decoded.height).toBe(30)
    expect(stats.drawImageCalls).toBe(1)
    expect(stats.getImageDataCalls).toBe(0)
    expect(stats.putImageDataCalls).toBe(0)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('rejects truncated or oversized (>64MP) HEIC before calling createImageBitmap', async () => {
    stubOffscreenCanvas()
    const createBitmapSpy = vi.fn()
    vi.stubGlobal('createImageBitmap', createBitmapSpy)

    const truncated = buildHeicBytes({ brand: 'heic', width: 100, height: 100, truncated: true })
    const oversized = buildHeicBytes({ brand: 'heic', width: 9000, height: 9000 })

    for (const badBytes of [truncated, oversized]) {
      const posted: AgentImageConvertResponse[] = []
      await handleAgentImageConvertMessage({
        data: badBytes,
        postMessage: (message) => posted.push(message)
      })
      expect(posted).toEqual([
        { ok: false, reason: 'failed', error: 'HEIC file is truncated or too large' }
      ])
    }
    expect(createBitmapSpy).not.toHaveBeenCalled()
  })

  it('reports heic-unsupported when native createImageBitmap cannot decode HEIC/HEIF', async () => {
    stubOffscreenCanvas()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new DOMException('Unsupported image format', 'EncodingError')
      })
    )

    const bytes = buildHeicBytes({ brand: 'heic', width: 120, height: 80 })
    const posted: AgentImageConvertResponse[] = []
    await handleAgentImageConvertMessage({
      data: bytes,
      postMessage: (message) => posted.push(message)
    })

    expect(posted).toEqual([
      { ok: false, reason: 'heic-unsupported', error: 'heic-unsupported' }
    ])
  })

  it('rejects ordinary PNG/JPEG bytes in worker and keeps ordinary images untouched in intake', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
      .buffer
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
      .buffer

    await expect(convertAgentImage(pngBytes)).rejects.toThrow('Not a HEIC, HEIF or TIFF image')
    await expect(convertAgentImage(jpegBytes)).rejects.toThrow('Not a HEIC, HEIF or TIFF image')

    expect(isAgentConvertibleImagePath('/tmp/a.png')).toBe(false)
    expect(isAgentConvertibleImagePath('/tmp/b.jpg')).toBe(false)
    expect(isAgentConvertibleImagePath('/tmp/c.heic')).toBe(true)
    expect(isAgentConvertibleImagePath('/tmp/d.heif')).toBe(true)

    let workerSpawnCount = 0
    class MockWorker {
      onmessage: ((event: MessageEvent<AgentImageConvertResponse>) => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        workerSpawnCount += 1
      }
      postMessage(): void {
        queueMicrotask(() => {
          this.onmessage?.({
            data: { ok: false, reason: 'heic-unsupported', error: 'heic-unsupported' }
          } as MessageEvent<AgentImageConvertResponse>)
        })
      }
      terminate(): void {}
    }
    vi.stubGlobal('Worker', MockWorker)

    const heicBytes = new Uint8Array(buildHeicBytes({ brand: 'heic', width: 100, height: 100 }))
    mockReads.readRuntimeFileBytes.mockResolvedValue({ kind: 'ok', bytes: heicBytes })

    const attached: string[][] = []
    const notices: (string | null)[] = []

    // Ordinary image passes through directly without spawning conversion worker.
    await attachConvertingImages([{ path: '/tmp/ordinary.png', chipId: 'chip-1' }], {
      destination: 'temp',
      isAbandoned: () => false,
      attach: async (reserved) => {
        attached.push(reserved.map((item) => item.path))
      },
      setNotice: (next) => notices.push(next)
    })
    expect(workerSpawnCount).toBe(0)
    expect(attached.at(-1)).toEqual(['/tmp/ordinary.png'])

    // Unconvertible HEIC is skipped (never uploaded/attached) with localized PNG/JPEG instructions.
    i18n.addResourceBundle('en', 'translation', enLocale, true, true)
    i18n.addResourceBundle('zh', 'translation', zhLocale, true, true)
    for (const [locale, expectedSnippet] of [
      ['en', 'Convert photo.heic to PNG or JPEG locally before attaching'],
      ['zh', '请先在本地将 photo.heic 转换为 PNG 或 JPEG 后再附加']
    ] as const) {
      await i18n.changeLanguage(locale)
      notices.length = 0
      await attachConvertingImages([{ path: '/tmp/photo.heic', chipId: 'chip-2' }], {
        destination: 'temp',
        isAbandoned: () => false,
        attach: async (reserved) => {
          attached.push(reserved.map((item) => item.path))
        },
        setNotice: (next) => notices.push(next)
      })
      expect(attached.at(-1)).toEqual([])
      expect(notices.at(-1)).toContain(expectedSnippet)
    }
  })
})
