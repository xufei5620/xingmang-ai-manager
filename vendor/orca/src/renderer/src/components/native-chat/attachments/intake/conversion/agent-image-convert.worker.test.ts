// @vitest-environment happy-dom
// XINGMANG-HOOK: Verify M0-01 §4 and 2562-2..5 HEIC/HEIF conversion, abandoned-draft abort/cleanup, dual failure notices, and ordinary image pass-through.
import UTIF from 'utif2'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockReads = vi.hoisted(() => ({
  readRuntimeFileBytes: vi.fn()
}))

const mockSaveConvertedImage = vi.hoisted(() => vi.fn())
const mockDiscardConvertedImages = vi.hoisted(() => vi.fn())
const mockStat = vi.hoisted(() => vi.fn())
const mockRemoteUpload = vi.hoisted(() => ({
  prepare: vi.fn(),
  upload: vi.fn()
}))

vi.mock('@/runtime/files/reads/runtime-paged-file-read', () => ({
  readRuntimeFileBytes: mockReads.readRuntimeFileBytes
}))

vi.mock('@/lib/files/drop/browser-attachment-files', () => ({
  readBrowserAttachmentFile: () => undefined,
  releaseBrowserAttachmentFiles: () => {}
}))

vi.mock('../../uploads/native-chat-session-attachment-upload', () => ({
  prepareNativeChatSessionAttachmentUpload: mockRemoteUpload.prepare,
  uploadNativeChatSessionAttachmentPaths: mockRemoteUpload.upload,
  abortNativeChatSessionAttachmentUpload: vi.fn()
}))

import { i18n } from '@/i18n/i18n'
import enLocale from '@/i18n/locales/en.json'
import zhLocale from '@/i18n/locales/zh.json'
import { isAgentConvertibleImagePath } from '../../../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { heicImageProperties } from '../../../../../../../shared/file-content/agent-image-container-structure'
import { attachConvertingImages } from '../native-chat-image-conversion'
import { attachNativeChatLocalAttachmentPaths } from '../native-chat-local-attachment-drop'
import {
  attachNativeChatSessionAttachmentPaths,
  type NativeChatPendingAttachmentChips
} from '../native-chat-session-attachment-drop'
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

function stubWindowFs(): void {
  const prevApi: unknown = Reflect.get(window, 'api')
  Reflect.set(window, 'api', {
    fs: {
      stat: mockStat,
      saveConvertedImage: mockSaveConvertedImage,
      discardConvertedImages: mockDiscardConvertedImages
    }
  })
  afterEachRestores.push(() => Reflect.set(window, 'api', prevApi))
}

const afterEachRestores: (() => void)[] = []

function buildSinglePageTiffBytes(width = 4, height = 4): ArrayBuffer {
  const rgba = new Uint8Array(width * height * 4)
  rgba.fill(200)
  return UTIF.encodeImage(rgba, width, height)
}

function buildMultiPageTiffBytes(): ArrayBuffer {
  // IFD0 at offset 8: 2 tags (Width=4, Height=4), nextIFD=42 (non-zero -> pages > 1).
  const buf = new ArrayBuffer(64)
  const view = new DataView(buf)
  view.setUint16(0, 0x4949, true) // II little-endian
  view.setUint16(2, 42, true)
  view.setUint32(4, 8, true)
  view.setUint16(8, 2, true) // entry count
  view.setUint16(10, 256, true) // ImageWidth
  view.setUint16(12, 4, true)
  view.setUint32(14, 1, true)
  view.setUint32(18, 4, true)
  view.setUint16(22, 257, true) // ImageLength
  view.setUint16(24, 4, true)
  view.setUint32(26, 1, true)
  view.setUint32(30, 4, true)
  view.setUint32(34, 42, true) // next IFD offset != 0
  return buf
}

afterEach(async () => {
  while (afterEachRestores.length > 0) {
    afterEachRestores.pop()?.()
  }
  vi.useRealTimers()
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
        { ok: false, reason: 'heic-failed', error: 'HEIC file is truncated or too large' }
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
      expect(attached).toHaveLength(1)
      expect(notices.at(-1)).toContain(expectedSnippet)
    }
  })

  it.each(['en', 'zh'] as const)(
    'skips all 6 local HEIC/HEIF conversion failure modes in %s while passing converted HEIC, ordinary files and TIFF',
    async (locale) => {
      stubWindowFs()
      i18n.addResourceBundle('en', 'translation', enLocale, true, true)
      i18n.addResourceBundle('zh', 'translation', zhLocale, true, true)
      await i18n.changeLanguage(locale)

      const validHeic = buildHeicBytes({ brand: 'heic', width: 64, height: 64 })
      const unsupportedHeif = buildHeicBytes({ brand: 'mif1', width: 64, height: 64 })
      const truncatedHeic = buildHeicBytes({ brand: 'heic', width: 64, height: 64, truncated: true })
      const oversizedPixelsHeic = buildHeicBytes({ brand: 'heic', width: 9000, height: 9000 })
      const validTiff = buildSinglePageTiffBytes(4, 4)
      const multiPageTiff = buildMultiPageTiffBytes()
      const brokenTiff = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0xff, 0xff, 0xff, 0xff]).buffer

      stubOffscreenCanvas()
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async (blob: Blob) => {
          if (blob.type === 'image/heif') {
            throw new DOMException('Unsupported HEIF decoder', 'EncodingError')
          }
          return { width: 64, height: 64, close: vi.fn() }
        })
      )

      let plannedWorkerModes: ('normal' | 'timeout' | 'crash')[] = [
        'normal',
        'normal',
        'normal',
        'normal',
        'timeout',
        'crash',
        'normal',
        'normal',
        'normal'
      ]
      class ScriptedWorker {
        onmessage: ((event: MessageEvent<AgentImageConvertResponse>) => void) | null = null
        onerror: (() => void) | null = null
        onmessageerror: (() => void) | null = null
        private readonly mode = plannedWorkerModes.shift() ?? 'normal'

        postMessage(bytes: ArrayBuffer): void {
          if (this.mode === 'crash') {
            // Crash case (worker-crash.heic)
            queueMicrotask(() => {
              this.onerror?.()
            })
            return
          }
          if (this.mode === 'timeout') {
            // Timeout case (timeout.heif): intentionally never replies until timer fires.
            return
          }
          void handleAgentImageConvertMessage({
            data: bytes,
            postMessage: (message) => {
              queueMicrotask(() => {
                this.onmessage?.({ data: message } as MessageEvent<AgentImageConvertResponse>)
              })
            }
          })
        }

        terminate(): void {}
      }
      vi.stubGlobal('Worker', ScriptedWorker)

      const fileBytesByPath: Record<string, ArrayBuffer> = {
        '/tmp/valid.heic': validHeic, // index 0: valid HEIC -> succeeds
        '/tmp/unsupported.heif': unsupportedHeif, // index 1: createImageBitmap rejects -> heic-unsupported
        '/tmp/truncated.heic': truncatedHeic, // index 2: truncated -> heic-failed
        '/tmp/oversized-pixels.heif': oversizedPixelsHeic, // index 3: >64MP -> heic-failed
        '/tmp/timeout.heif': validHeic, // index 4: worker stalls -> 60s timeout
        '/tmp/worker-crash.heic': validHeic, // index 5: worker.onerror
        '/tmp/scan.tiff': validTiff, // index 6: valid TIFF -> succeeds
        '/tmp/multipage.tiff': multiPageTiff, // index 7: multi-page TIFF -> attached as file
        '/tmp/broken.tiff': brokenTiff // index 8: bad TIFF -> attached as file
      }
      mockReads.readRuntimeFileBytes.mockImplementation(async ({ filePath }: { filePath: string }) => {
        if (filePath === '/tmp/oversized-bytes.heic') {
          return { kind: 'unsupported' }
        }
        if (filePath === '/tmp/read-error.heic') {
          throw new Error('EACCES: read failed')
        }
        const raw = fileBytesByPath[filePath]
        return { kind: 'ok', bytes: new Uint8Array(raw.slice(0)) }
      })
      mockSaveConvertedImage.mockImplementation(
        async ({ name }: { name: string }) => `/tmp/converted/${name}.jpg`
      )
      mockDiscardConvertedImages.mockResolvedValue(undefined)

      const picked = [
        { path: '/tmp/ordinary.png', chipId: 'c-png' },
        { path: '/tmp/notes.txt', chipId: 'c-txt' },
        { path: '/tmp/valid.heic', chipId: 'c-valid-heic' }, // worker 0
        { path: '/tmp/unsupported.heif', chipId: 'c-unsupported' }, // worker 1
        { path: '/tmp/truncated.heic', chipId: 'c-truncated' }, // worker 2
        { path: '/tmp/oversized-pixels.heif', chipId: 'c-oversized-px' }, // worker 3
        { path: '/tmp/oversized-bytes.heic', chipId: 'c-oversized-bytes' }, // read non-ok
        { path: '/tmp/read-error.heic', chipId: 'c-read-err' }, // read throws
        { path: '/tmp/timeout.heif', chipId: 'c-timeout' }, // worker 4 (timeout)
        { path: '/tmp/worker-crash.heic', chipId: 'c-crash' }, // worker 5 (onerror)
        { path: '/tmp/scan.tiff', chipId: 'c-valid-tiff' }, // worker 6
        { path: '/tmp/multipage.tiff', chipId: 'c-multi-tiff' }, // worker 7
        { path: '/tmp/broken.tiff', chipId: 'c-broken-tiff' } // worker 8
      ]

      const attachedBatches: string[][] = []
      const skippedChipIds: string[] = []
      const notices: (string | null)[] = []

      vi.useFakeTimers()
      const promise = attachConvertingImages(picked, {
        destination: 'temp',
        isAbandoned: () => false,
        attach: async (reserved) => {
          attachedBatches.push(reserved.map((item) => item.path))
        },
        onSkipped: (entry) => {
          skippedChipIds.push(entry.chipId)
        },
        setNotice: (next) => notices.push(next)
      })
      await vi.advanceTimersByTimeAsync(60_005)
      await promise
      vi.useRealTimers()
      expect(plannedWorkerModes).toHaveLength(0)

      expect(attachedBatches).toHaveLength(1)
      const downstream = attachedBatches[0]
      expect(downstream).toEqual([
        '/tmp/ordinary.png',
        '/tmp/notes.txt',
        '/tmp/converted/valid.heic.jpg',
        '/tmp/converted/scan.tiff.jpg',
        '/tmp/multipage.tiff',
        '/tmp/broken.tiff'
      ])
      const failedHeicNames = [
        'unsupported.heif',
        'truncated.heic',
        'oversized-pixels.heif',
        'oversized-bytes.heic',
        'read-error.heic',
        'timeout.heif',
        'worker-crash.heic'
      ]
      for (const failedName of failedHeicNames) {
        expect(downstream.filter((item) => item.includes(failedName))).toHaveLength(0)
      }
      expect(skippedChipIds).toEqual([
        'c-unsupported',
        'c-truncated',
        'c-oversized-px',
        'c-oversized-bytes',
        'c-read-err',
        'c-timeout',
        'c-crash'
      ])
      const lastNotice = notices.at(-1) ?? ''
      expect(lastNotice).toContain(locale === 'zh' ? 'PNG 或 JPEG' : 'PNG or JPEG')
      expect(lastNotice).toContain(
        locale === 'zh'
          ? '未能完成 HEIC/HEIF 转换或不支持该格式解码'
          : 'local HEIC/HEIF conversion failed or is unavailable'
      )
      for (const failedName of failedHeicNames) {
        expect(lastNotice).toContain(failedName)
      }

      // Also verify an all-failing HEIC batch invokes downstream attach 0 times.
      plannedWorkerModes = ['normal', 'normal', 'timeout', 'crash']
      const onlyFailedCalls: string[][] = []
      const onlyFailedSkipped: string[] = []
      vi.useFakeTimers()
      const failedOnlyPromise = attachConvertingImages(
        [
          { path: '/tmp/unsupported.heif', chipId: 'f-1' },
          { path: '/tmp/truncated.heic', chipId: 'f-2' },
          { path: '/tmp/oversized-bytes.heic', chipId: 'f-3' },
          { path: '/tmp/read-error.heic', chipId: 'f-4' },
          { path: '/tmp/timeout.heif', chipId: 'f-5' },
          { path: '/tmp/worker-crash.heic', chipId: 'f-6' }
        ],
        {
          destination: 'chat-store',
          isAbandoned: () => false,
          attach: async (reserved) => {
            onlyFailedCalls.push(reserved.map((item) => item.path))
          },
          onSkipped: (entry) => {
            onlyFailedSkipped.push(entry.chipId)
          },
          setNotice: (next) => notices.push(next)
        }
      )
      await vi.advanceTimersByTimeAsync(60_005)
      await failedOnlyPromise
      vi.useRealTimers()
      expect(plannedWorkerModes).toHaveLength(0)
      expect(onlyFailedCalls).toHaveLength(0)
      expect(onlyFailedSkipped).toEqual(['f-1', 'f-2', 'f-3', 'f-4', 'f-5', 'f-6'])

      // Verify pre-abandoned draft invokes attach 0 times and drops every chip.
      const abandonedAttached: string[][] = []
      const abandonedSkipped: string[] = []
      await attachConvertingImages(
        [
          { path: '/tmp/ordinary.png', chipId: 'a-png' },
          { path: '/tmp/abandoned.heic', chipId: 'a-heic' }
        ],
        {
          destination: 'temp',
          isAbandoned: () => true,
          attach: async (reserved) => {
            abandonedAttached.push(reserved.map((item) => item.path))
          },
          onSkipped: (entry) => {
            abandonedSkipped.push(entry.chipId)
          },
          setNotice: (next) => notices.push(next)
        }
      )
      expect(abandonedAttached).toHaveLength(0)
      expect(abandonedSkipped).toEqual(['a-png', 'a-heic'])
    }
  )

  it('2562-5 aborts pending upload, clears chips, and discards temp copies when abandoned mid-conversion or prepare', async () => {
    stubWindowFs()
    stubOffscreenCanvas()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 32, height: 32, close: vi.fn() }))
    )
    class InlineWorker {
      onmessage: ((event: MessageEvent<AgentImageConvertResponse>) => void) | null = null
      postMessage(bytes: ArrayBuffer): void {
        void handleAgentImageConvertMessage({
          data: bytes,
          postMessage: (data) => queueMicrotask(() => this.onmessage?.({ data } as MessageEvent<AgentImageConvertResponse>))
        })
      }
      terminate(): void {}
    }
    vi.stubGlobal('Worker', InlineWorker)

    const validHeic = buildHeicBytes({ brand: 'heic', width: 32, height: 32 })
    mockReads.readRuntimeFileBytes.mockImplementation(async () => ({ kind: 'ok', bytes: new Uint8Array(validHeic.slice(0)) }))
    mockDiscardConvertedImages.mockResolvedValue(undefined)

    const runScenario = async (abandonAt: 'save' | 'prepare' | 'never') => {
      mockSaveConvertedImage.mockReset()
      mockRemoteUpload.prepare.mockReset()
      mockRemoteUpload.upload.mockReset()
      mockDiscardConvertedImages.mockClear().mockResolvedValue(undefined)
      let abandoned = false
      const dropped: string[] = []
      const resolved: string[][] = []
      const seenNotices: (string | null)[] = []
      const pendingChips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(),
        resolve: vi.fn((id, path) => {
          resolved.push([id, path])
          return true
        }),
        drop: vi.fn((id) => {
          dropped.push(id)
          return true
        }),
        attachReferences: vi.fn(() => true)
      }
      let releaseSave: ((p: string) => void) | undefined
      let releasePrepare: ((v: { ok: true; target: Record<string, unknown> }) => void) | undefined
      mockSaveConvertedImage.mockImplementationOnce(
        () => new Promise<string>((r) => {
          if (abandonAt === 'save') {
            releaseSave = r
          } else {
            r('/tmp/converted/photo.jpg')
          }
        })
      )
      mockRemoteUpload.prepare.mockImplementationOnce(
        () => new Promise((r) => {
          const ok = { ok: true as const, target: { environmentId: 'env-1', sessionId: 's-1', expectedEnvironmentPairingRevision: 1, expectedEnvironmentRuntimeId: 'rt-1' } }
          if (abandonAt === 'prepare') {
            releasePrepare = r
          } else {
            r(ok)
          }
        })
      )
      mockRemoteUpload.upload.mockImplementationOnce(async (paths: string[]) => ({
        uploaded: paths.map((p) => ({ sourcePath: p, path: p.replace('/tmp/', '/remote/') })),
        skipped: [],
        failed: []
      }))

      const task = attachConvertingImages(
        [
          { path: '/tmp/ordinary.png', chipId: 'c-png' },
          { path: '/tmp/photo.heic', chipId: 'c-heic' }
        ],
        {
          destination: 'temp',
          isAbandoned: () => abandoned,
          onSkipped: (entry) => pendingChips.drop(entry.chipId),
          setNotice: (next) => seenNotices.push(next),
          attach: (reserved, setNotice) =>
            attachNativeChatSessionAttachmentPaths({
              pending: reserved,
              owner: { kind: 'runtime-session', sessionId: 's-1', environmentId: 'env-1', pairingRevision: 1 },
              chips: pendingChips,
              isAbandoned: () => abandoned,
              ownerStillCurrent: () => true,
              setNotice
            })
        }
      )
      if (abandonAt === 'save') {
        await vi.waitFor(() => expect(releaseSave).toBeTypeOf('function'))
        abandoned = true
        releaseSave!('/tmp/converted/photo.jpg')
      } else if (abandonAt === 'prepare') {
        await vi.waitFor(() => expect(releasePrepare).toBeTypeOf('function'))
        abandoned = true
        releasePrepare!({ ok: true, target: { environmentId: 'env-1', sessionId: 's-1', expectedEnvironmentPairingRevision: 1, expectedEnvironmentRuntimeId: 'rt-1' } })
      }
      await task
      return { dropped, resolved, seenNotices }
    }

    const saveAbort = await runScenario('save')
    expect(mockRemoteUpload.prepare).toHaveBeenCalledTimes(0)
    expect(mockRemoteUpload.upload).toHaveBeenCalledTimes(0)
    expect(mockDiscardConvertedImages).toHaveBeenCalledTimes(1)
    expect(mockDiscardConvertedImages).toHaveBeenCalledWith(['/tmp/converted/photo.jpg'])
    expect(saveAbort.dropped).toEqual(['c-png', 'c-heic'])
    expect(saveAbort.seenNotices).toHaveLength(0)

    const prepareAbort = await runScenario('prepare')
    expect(mockRemoteUpload.prepare).toHaveBeenCalledTimes(1)
    expect(mockRemoteUpload.upload).toHaveBeenCalledTimes(0)
    expect(mockDiscardConvertedImages).toHaveBeenCalledTimes(1)
    expect(mockDiscardConvertedImages).toHaveBeenCalledWith(['/tmp/converted/photo.jpg'])
    expect(prepareAbort.dropped).toEqual(['c-png', 'c-heic'])
    expect(prepareAbort.seenNotices).toHaveLength(0)

    const control = await runScenario('never')
    expect(mockRemoteUpload.prepare).toHaveBeenCalledTimes(1)
    expect(mockRemoteUpload.upload).toHaveBeenCalledTimes(1)
    expect(mockRemoteUpload.upload).toHaveBeenCalledWith(
      ['/tmp/ordinary.png', '/tmp/converted/photo.jpg'],
      expect.any(Object)
    )
    expect(mockDiscardConvertedImages).toHaveBeenCalledTimes(1)
    expect(control.dropped).toHaveLength(0)
    expect(control.resolved).toEqual([
      ['c-png', '/remote/ordinary.png'],
      ['c-heic', '/remote/converted/photo.jpg']
    ])
  })

  it.each(['en', 'zh'] as const)(
    '2562-4 keeps HEIC conversion and PNG attachment failure notices visible together in %s',
    async (locale) => {
      stubWindowFs()
      stubOffscreenCanvas()
      i18n.addResourceBundle('en', 'translation', enLocale, true, true)
      i18n.addResourceBundle('zh', 'translation', zhLocale, true, true)
      await i18n.changeLanguage(locale)

      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => {
          throw new DOMException('Unsupported HEIF decoder', 'EncodingError')
        })
      )
      class RejectHeifWorker {
        onmessage: ((event: MessageEvent<AgentImageConvertResponse>) => void) | null = null
        postMessage(bytes: ArrayBuffer): void {
          void handleAgentImageConvertMessage({
            data: bytes,
            postMessage: (data) => queueMicrotask(() => this.onmessage?.({ data } as MessageEvent<AgentImageConvertResponse>))
          })
        }
        terminate(): void {}
      }
      vi.stubGlobal('Worker', RejectHeifWorker)

      const heifBytes = buildHeicBytes({ brand: 'mif1', width: 32, height: 32 })
      mockReads.readRuntimeFileBytes.mockResolvedValue({ kind: 'ok', bytes: new Uint8Array(heifBytes) })
      mockRemoteUpload.prepare.mockResolvedValue({
        ok: true,
        target: { environmentId: 'env-1', sessionId: 's-1', expectedEnvironmentPairingRevision: 1, expectedEnvironmentRuntimeId: 'rt-1' }
      })
      mockRemoteUpload.upload.mockResolvedValue({
        uploaded: [],
        skipped: [],
        failed: [{ sourcePath: '/tmp/bad.png', reason: 'Upload rejected' }]
      })

      const dropped: string[] = []
      const notices: (string | null)[] = []
      const chips: NativeChatPendingAttachmentChips = {
        begin: vi.fn(),
        resolve: vi.fn(() => true),
        drop: vi.fn((id) => {
          dropped.push(id)
          return true
        }),
        attachReferences: vi.fn(() => true)
      }
      await attachConvertingImages(
        [
          { path: '/tmp/bad.png', chipId: 'c-bad' },
          { path: '/tmp/unsupported.heif', chipId: 'c-heif' }
        ],
        {
          destination: 'temp',
          isAbandoned: () => false,
          onSkipped: (entry) => chips.drop(entry.chipId),
          setNotice: (next) => notices.push(next),
          attach: (reserved, setNotice) =>
            attachNativeChatSessionAttachmentPaths({
              pending: reserved,
              owner: { kind: 'runtime-session', sessionId: 's-1', environmentId: 'env-1', pairingRevision: 1 },
              chips,
              isAbandoned: () => false,
              ownerStillCurrent: () => true,
              setNotice
            })
        }
      )

      expect(mockRemoteUpload.upload).toHaveBeenCalledTimes(1)
      expect(mockRemoteUpload.upload).toHaveBeenCalledWith(['/tmp/bad.png'], expect.any(Object))
      expect(dropped).toEqual(['c-heif', 'c-bad'])
      const last = notices.at(-1) ?? ''
      expect(last).toContain('bad.png')
      expect(last).toContain('Upload rejected')
      expect(last).toContain(locale === 'zh' ? '无法附加' : "Couldn't attach")
      expect(last).toContain('unsupported.heif')
      expect(last).toContain(locale === 'zh' ? 'PNG 或 JPEG' : 'PNG or JPEG')

      // Local drop async microtask failure notice must also preserve conversion notice without overwriting it.
      mockStat.mockImplementation(async ({ filePath }: { filePath: string }) => {
        if (filePath === '/tmp/bad-local.png') {
          throw new Error('EACCES')
        }
        return { size: 128, isDirectory: false, mode: 0o644 }
      })
      const localNotices: (string | null)[] = []
      const claimedPaths = new Set<string>()
      await attachConvertingImages(
        [
          { path: '/tmp/bad-local.png', chipId: 'l-bad' },
          { path: '/tmp/good-local.png', chipId: 'l-good' },
          { path: '/tmp/unsupported.heif', chipId: 'l-heif' }
        ],
        {
          destination: 'paste-folder',
          isAbandoned: () => false,
          onSkipped: (entry) => chips.drop(entry.chipId),
          setNotice: (next) => localNotices.push(next),
          attach: (reserved, setNotice) =>
            attachNativeChatLocalAttachmentPaths({
              reserved,
              owner: { kind: 'local' },
              chips,
              claimedPaths,
              isAbandoned: () => false,
              ownerStillCurrent: () => true,
              attachResolvedPaths: (_paths, _conn, opts) => opts?.operation?.apply?.(vi.fn()),
              setNotice
            })
        }
      )
      await Promise.resolve()
      const localLast = localNotices.at(-1) ?? ''
      expect(localLast).toContain('bad-local.png')
      expect(localLast).toContain('unsupported.heif')
      expect(localLast).toContain(locale === 'zh' ? 'PNG 或 JPEG' : 'PNG or JPEG')
    }
  )
})
