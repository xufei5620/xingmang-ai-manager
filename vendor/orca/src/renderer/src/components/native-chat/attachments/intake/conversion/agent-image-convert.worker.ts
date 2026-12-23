import UTIF from 'utif2'
import {
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_LONG_EDGE,
  clipboardImageSizeWithinEdge,
  encodeClipboardImageWithinLimit
} from '../../../../../../../shared/clipboard/clipboard-image'
import { detectImageFileExtension } from '../../../../../../../shared/file-content/image-file-signature'
import {
  heicImageProperties,
  isoMediaBoxesComplete,
  tiffFirstPage
} from '../../../../../../../shared/file-content/agent-image-container-structure'

// A 48-megapixel phone photo decodes; past this a full-size canvas would not fit in memory.
const DECODE_MAX_PIXELS = 64_000_000

// What utif2 decodes for scans and exports: none, CCITT, LZW, JPEG, Deflate, PackBits. It writes
// black pixels for anything else rather than failing.
const UTIF_COMPRESSIONS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 32773, 32946])

/** `pages`: a multi-page TIFF; `heic-unsupported`: system lacks native HEIC/HEIF decode. */
// XINGMANG-HOOK: Remove LGPL-3.0 heic-to decoder (M0-01 §4); use native decode or refuse explicitly.
export type AgentImageConvertResponse =
  | { ok: true; jpeg: ArrayBuffer }
  | { ok: false; reason: 'pages' | 'heic-unsupported' | 'heic-failed' | 'failed'; error: string }

class Refused extends Error {
  constructor(
    readonly reason: 'pages' | 'heic-unsupported' | 'heic-failed' | 'failed',
    message?: string
  ) {
    super(message ?? reason)
  }
}

function context(canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('Canvas is unavailable')
  }
  return context
}

function assertPixels(width: number, height: number): void {
  if (!(width > 0 && height > 0) || width * height > DECODE_MAX_PIXELS) {
    throw new Error('Image is empty or too large')
  }
}

// TIFF Orientation (tag 274) values 2-8 as canvas transforms of the stored w x h pixels.
const ORIENTATION_TRANSFORMS: Record<number, (w: number, h: number) => DOMMatrix2DInit> = {
  2: (w) => ({ a: -1, b: 0, c: 0, d: 1, e: w, f: 0 }),
  3: (w, h) => ({ a: -1, b: 0, c: 0, d: -1, e: w, f: h }),
  4: (_w, h) => ({ a: 1, b: 0, c: 0, d: -1, e: 0, f: h }),
  5: () => ({ a: 0, b: 1, c: 1, d: 0, e: 0, f: 0 }),
  6: (_w, h) => ({ a: 0, b: 1, c: -1, d: 0, e: h, f: 0 }),
  7: (w, h) => ({ a: 0, b: -1, c: -1, d: 0, e: h, f: w }),
  8: (w) => ({ a: 0, b: -1, c: 1, d: 0, e: 0, f: w })
}

// HEIC needs none of this: libheif already applies the container's rotation and mirroring.
function upright(stored: OffscreenCanvas, orientation: number): OffscreenCanvas {
  const transform = ORIENTATION_TRANSFORMS[orientation]
  if (!transform) {
    return stored
  }
  const { width, height } = stored
  const swaps = orientation >= 5
  const canvas = new OffscreenCanvas(swaps ? height : width, swaps ? width : height)
  const surface = context(canvas)
  surface.setTransform(transform(width, height))
  surface.drawImage(stored, 0, 0)
  return canvas
}

/** The whole image, in sRGB, on a canvas of its own size. */
export async function decodeAgentImage(bytes: ArrayBuffer): Promise<OffscreenCanvas> {
  const view = new DataView(bytes)
  const kind = detectImageFileExtension(new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength)))
  if (kind === 'heic' || kind === 'heif') {
    const properties = isoMediaBoxesComplete(view) ? heicImageProperties(view) : null
    if (!properties || properties.pixels > DECODE_MAX_PIXELS) {
      throw new Refused('heic-failed', 'HEIC file is truncated or too large')
    }
    // XINGMANG-HOOK: System native decode only (LGPL-3.0 heic-to removed per M0-01 §4); refuse without uploading if unavailable.
    let bitmap: ImageBitmap
    try {
      bitmap = await createImageBitmap(
        new Blob([bytes], { type: kind === 'heif' ? 'image/heif' : 'image/heic' })
      )
    } catch {
      throw new Refused('heic-unsupported')
    }
    try {
      assertPixels(bitmap.width, bitmap.height)
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const surface = context(canvas)
      // Native createImageBitmap + drawImage already decodes Display P3 / ICC profiles once onto the sRGB canvas.
      surface.drawImage(bitmap, 0, 0)
      return canvas
    } catch (error) {
      if (error instanceof Refused) {
        throw error
      }
      throw new Refused('heic-failed', error instanceof Error ? error.message : String(error))
    } finally {
      bitmap.close()
    }
  }
  if (kind === 'tiff') {
    const first = tiffFirstPage(view)
    if (!first || !UTIF_COMPRESSIONS.has(first.compression)) {
      throw new Error('TIFF is damaged or uses a compression this decoder lacks')
    }
    if (first.severalPages) {
      throw new Refused('pages')
    }
    const [page] = UTIF.decode(bytes)
    const width = Number(page?.t256?.[0])
    const height = Number(page?.t257?.[0])
    assertPixels(width, height)
    UTIF.decodeImage(bytes, page)
    const rgba = UTIF.toRGBA8(page)
    if (rgba.length < width * height * 4) {
      throw new Error('TIFF image data is incomplete')
    }
    const canvas = new OffscreenCanvas(width, height)
    context(canvas).putImageData(
      new ImageData(
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: utif2 allocates a plain ArrayBuffer, never a shared one.
        new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, width * height * 4),
        width,
        height
      ),
      0,
      0
    )
    return upright(canvas, Number(page?.t274?.[0]))
  }
  throw new Error('Not a HEIC, HEIF or TIFF image')
}

export async function convertAgentImage(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const image = await decodeAgentImage(bytes)
  assertPixels(image.width, image.height)
  const fitted = clipboardImageSizeWithinEdge(image, AGENT_IMAGE_MAX_LONG_EDGE)
  const jpeg = await encodeClipboardImageWithinLimit(
    fitted,
    (size) => {
      const canvas = new OffscreenCanvas(size.width, size.height)
      const surface = context(canvas)
      // JPEG has no alpha: transparent pixels land on white, not black.
      surface.fillStyle = '#ffffff'
      surface.fillRect(0, 0, size.width, size.height)
      surface.imageSmoothingQuality = 'high'
      surface.drawImage(image, 0, 0, size.width, size.height)
      return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
    },
    (blob) => blob.size,
    AGENT_IMAGE_MAX_BYTES
  )
  return jpeg.arrayBuffer()
}

export function handleAgentImageConvertMessage({
  data,
  postMessage = (message, transfer) =>
    transfer ? self.postMessage(message, { transfer }) : self.postMessage(message)
}: {
  data: ArrayBuffer
  postMessage?: (message: AgentImageConvertResponse, transfer?: Transferable[]) => void
}): Promise<void> {
  return convertAgentImage(data).then(
    (jpeg) => postMessage({ ok: true, jpeg } satisfies AgentImageConvertResponse, [jpeg]),
    (error: unknown) =>
      postMessage({
        ok: false,
        reason: error instanceof Refused ? error.reason : 'failed',
        error: error instanceof Error ? error.message : String(error)
      } satisfies AgentImageConvertResponse)
  )
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = ({ data }: MessageEvent<ArrayBuffer>): void => {
    void handleAgentImageConvertMessage({ data })
  }
}
