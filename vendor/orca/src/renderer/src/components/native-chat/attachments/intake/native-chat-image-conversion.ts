import { basename } from '@/lib/path'
import { translate } from '../../../../i18n/i18n'
import { readBrowserAttachmentFile } from '@/lib/files/drop/browser-attachment-files'
import { userNamedFileAccess } from '@/lib/files/access/local-file-access'
import { readRuntimeFileBytes } from '@/runtime/files/reads/runtime-paged-file-read'
import { withTimeout } from '../../../../../../shared/concurrency/promise-timeout-fallback'
import { filePreviewExtension } from '../../../../../../shared/file-preview/file-preview-kind'
import {
  isAgentConvertibleImagePath,
  type ConvertedImageDestination
} from '../../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import type { NativeChatReservedAttachment } from './native-chat-session-attachment-drop'
import type { AgentImageConvertResponse } from './conversion/agent-image-convert.worker'

// Phone photos are a few MB; large scans stay well under this.
const CONVERTIBLE_IMAGE_MAX_BYTES = 64 * 1024 * 1024
// A 48-megapixel HEIC decodes in a few seconds; a stuck read or decoder must not hold the queue.
const CONVERSION_TIMEOUT_MS = 60_000

class PagesRefused extends Error {}
// XINGMANG-HOOK: Refuse every local HEIC/HEIF conversion failure cleanly without attaching raw bytes or rewriting extensions (M0-01 §4, 2562-3).
class HeicConversionRefused extends Error {}

const HEIC_IMAGE_EXTENSIONS = new Set(['.heic', '.heif'])

function isHeicImagePath(path: string): boolean {
  return HEIC_IMAGE_EXTENSIONS.has(filePreviewExtension(path))
}

// One conversion at a time across every composer: each is a full-image decode.
let conversions: Promise<unknown> = Promise.resolve()

/** A worker per image, so a crashed or stuck decode takes nothing else with it. */
function convertInWorker(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  let worker: Worker | undefined
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Image conversion timed out')),
      CONVERSION_TIMEOUT_MS
    )
    try {
      worker = new Worker(
        new URL('./conversion/agent-image-convert.worker.ts', import.meta.url),
        {
          type: 'module'
        }
      )
      worker.onmessage = ({ data }: MessageEvent<AgentImageConvertResponse>) => {
        clearTimeout(timer)
        if (data.ok) {
          resolve(data.jpeg)
        } else if (data.reason === 'pages') {
          reject(new PagesRefused())
        } else if (data.reason === 'heic-unsupported' || data.reason === 'heic-failed') {
          reject(new HeicConversionRefused())
        } else {
          reject(new Error(data.error))
        }
      }
      worker.onerror = () => {
        clearTimeout(timer)
        reject(new Error('Image converter failed'))
      }
      worker.onmessageerror = () => {
        clearTimeout(timer)
        reject(new Error('Image converter failed'))
      }
      worker.postMessage(bytes, [bytes])
    } catch (error) {
      clearTimeout(timer)
      reject(error)
    }
  }).finally(() => worker?.terminate())
}

async function convertOne(
  path: string,
  destination: ConvertedImageDestination,
  isAbandoned: () => boolean
): Promise<string | null> {
  // A hung mount never settles the read; past the deadline the queue moves on and the file attaches as is.
  const read = await withTimeout(
    readRuntimeFileBytes(
      { target: { kind: 'local' }, filePath: path, access: userNamedFileAccess() },
      CONVERTIBLE_IMAGE_MAX_BYTES
    ),
    CONVERSION_TIMEOUT_MS,
    { kind: 'unsupported' } as const
  )
  if (isAbandoned()) {
    return null
  }
  if (read.kind !== 'ok') {
    throw new Error('Image file is unreadable or too large')
  }
  const jpeg = await convertInWorker(read.bytes.buffer)
  if (isAbandoned()) {
    return null
  }
  return window.api.fs.saveConvertedImage({
    name: basename(path),
    bytes: new Uint8Array(jpeg),
    destination
  })
}

function formatConversionNotice(
  refused: Record<'pages' | 'failed' | 'heicUnsupported', string[]>
): string {
  const { pages, failed, heicUnsupported } = refused
  return [
    pages.length
      ? translate(
          'components.native-chat.composer.imageConversionPages',
          '{{files}} has several pages, so it attached as a file instead of one JPEG.',
          { files: pages.join(', ') }
        )
      : '',
    heicUnsupported.length
      ? translate(
          'components.native-chat.composer.imageConversionHeicUnsupported',
          'Convert {{files}} to PNG or JPEG locally before attaching; local HEIC/HEIF conversion failed or is unavailable on this system.',
          { files: heicUnsupported.join(', ') }
        )
      : '',
    failed.length
      ? translate(
          'components.native-chat.composer.imageConversionFailed',
          "Couldn't convert {{files}} to JPEG, so it attached as a file. The image may be damaged.",
          { files: failed.join(', ') }
        )
      : ''
  ]
    .filter(Boolean)
    .join(' ')
}

/** HEIC/HEIF/TIFF become JPEG copies, then attach through `attach`; failed HEIC/HEIF conversions
 *  are skipped without attaching, while other images fall back as is. Temp copies go once
 *  their upload or staging read them. */
export async function attachConvertingImages(
  picked: NativeChatReservedAttachment[],
  args: {
    destination: ConvertedImageDestination
    isAbandoned: () => boolean
    attach: (
      reserved: NativeChatReservedAttachment[],
      setNotice: (notice: string | null) => void,
      preserveNotice?: () => boolean
    ) => Promise<void>
    onSkipped?: (entry: NativeChatReservedAttachment) => void
    setNotice: (notice: string | null) => void
  }
): Promise<void> {
  const refused: Record<'pages' | 'failed' | 'heicUnsupported', string[]> = {
    pages: [],
    failed: [],
    heicUnsupported: []
  }
  const converted: NativeChatReservedAttachment[] = []
  const temporary: string[] = []
  const skippedChips = new Set<string>()
  const skipEntry = (entry: NativeChatReservedAttachment): void => {
    if (skippedChips.has(entry.chipId)) {
      return
    }
    skippedChips.add(entry.chipId)
    args.onSkipped?.(entry)
  }
  const dropAllRemaining = (): void => {
    for (const entry of picked) {
      skipEntry(entry)
    }
  }
  for (const entry of picked) {
    if (args.isAbandoned()) {
      break
    }
    // A browser-held file (web client) has no local path to read; it attaches as picked.
    if (!isAgentConvertibleImagePath(entry.path) || readBrowserAttachmentFile(entry.path)) {
      converted.push(entry)
      continue
    }
    // Checked again once the queue reaches it: a closed draft must not decode or write anything.
    const run: Promise<string | null> = conversions.then(() =>
      args.isAbandoned() ? null : convertOne(entry.path, args.destination, args.isAbandoned)
    )
    conversions = run.catch(() => {})
    try {
      const path = await run
      if (path && args.destination === 'temp') {
        temporary.push(path)
      }
      if (args.isAbandoned()) {
        break
      }
      if (path) {
        converted.push({ ...entry, path })
      } else if (isHeicImagePath(entry.path)) {
        skipEntry(entry)
      } else {
        converted.push(entry)
      }
    } catch (error) {
      if (args.isAbandoned()) {
        break
      }
      if (error instanceof HeicConversionRefused || isHeicImagePath(entry.path)) {
        refused.heicUnsupported.push(basename(entry.path))
        skipEntry(entry)
        continue
      }
      refused[error instanceof PagesRefused ? 'pages' : 'failed'].push(basename(entry.path))
      converted.push(entry)
    }
  }
  const conversionNotice = formatConversionNotice(refused)
  const attachNotices: string[] = []
  const hasFailureNotice = (): boolean => Boolean(conversionNotice) || attachNotices.length > 0
  const setAttachNotice = (next: string | null): void => {
    if (args.isAbandoned()) {
      return
    }
    if (next === null) {
      attachNotices.length = 0
      args.setNotice(conversionNotice || null)
      return
    }
    if (next && !attachNotices.includes(next)) {
      attachNotices.push(next)
    }
    const combined = (
      conversionNotice ? [...attachNotices, conversionNotice] : attachNotices
    ).join(' ')
    args.setNotice(combined || null)
  }
  try {
    if (args.isAbandoned()) {
      dropAllRemaining()
      return
    }
    if (converted.length > 0) {
      await args.attach(converted, setAttachNotice, hasFailureNotice)
    }
  } finally {
    if (temporary.length > 0) {
      void window.api.fs.discardConvertedImages(temporary)
    }
  }
  // Last, since attaching clears notices; preserve conversion failure notices alongside attach failures (2562-4).
  if (!args.isAbandoned() && conversionNotice && attachNotices.length === 0) {
    args.setNotice(conversionNotice)
  }
}
