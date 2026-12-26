import zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_BASE = 0x184d2a50

/** 从 offset 起的一帧到哪里结束；帧头坏了或没写完返回 null。 */
function zstdFrameEnd(bytes: Buffer, offset: number): number | null {
  if (offset + 5 > bytes.length) return null
  const descriptor = bytes[offset + 4]!
  const singleSegment = (descriptor & 0x20) !== 0
  const contentSizeFlag = descriptor >> 6
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 0x03]!
  let cursor = offset + 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  for (;;) {
    if (cursor + 3 > bytes.length) return null
    const header = bytes.readUIntLE(cursor, 3)
    const blockType = (header >> 1) & 0x03
    if (blockType === 3) return null
    cursor += 3 + (blockType === 1 ? 1 : header >> 3)
    if ((header & 1) === 1) break
  }
  if ((descriptor & 0x04) !== 0) cursor += 4
  return cursor <= bytes.length ? cursor : null
}

export interface ZstdFrames {
  readonly frames: readonly Buffer[]
  /** 尾巴上有没写完的一段，或者中间坏了。 */
  readonly truncated: boolean
}

/**
 * 记录每次追加都另起一段，文件是很多段接在一起的。Node 22 的解压只认第一段，新一点的 Node 会全解，
 * 但尾巴断在半截时整份报错；自己按段界切开，两种 Node 结果一样，断掉的也只丢最后一段。
 */
export function splitZstdFrames(bytes: Buffer): ZstdFrames {
  const frames: Buffer[] = []
  let offset = 0
  while (offset < bytes.length) {
    if (offset + 4 > bytes.length) return { frames, truncated: true }
    const magic = bytes.readUInt32LE(offset)
    if ((magic & 0xfffffff0) >>> 0 === SKIPPABLE_MAGIC_BASE) {
      if (offset + 8 > bytes.length) return { frames, truncated: true }
      offset += 8 + bytes.readUInt32LE(offset + 4)
      if (offset > bytes.length) return { frames, truncated: true }
      continue
    }
    if (magic !== ZSTD_MAGIC) return { frames, truncated: true }
    const end = zstdFrameEnd(bytes, offset)
    if (end === null) return { frames, truncated: true }
    frames.push(bytes.subarray(offset, end))
    offset = end
  }
  return { frames, truncated: false }
}

export class ZstdOutputLimitError extends Error {}

function decompressFrame(frame: Buffer, maximumBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.zstdDecompress(frame, { maxOutputLength: maximumBytes }, (error, result) => {
      if (error) reject(error)
      else resolve(result)
    })
  })
}

/** 解出全部段。总大小有上限：几 KB 的文件也能解出几十 GB。 */
export async function decompressZstdFrames(
  bytes: Buffer,
  maximumBytes: number,
): Promise<{ readonly content: Buffer; readonly truncated: boolean }> {
  const { frames, truncated } = splitZstdFrames(bytes)
  const chunks: Buffer[] = []
  let total = 0
  for (const frame of frames) {
    const remaining = maximumBytes - total
    if (remaining <= 0) throw new ZstdOutputLimitError('decompressed record exceeds the limit')
    let chunk: Buffer
    try {
      chunk = await decompressFrame(frame, remaining)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        throw new ZstdOutputLimitError('decompressed record exceeds the limit')
      }
      return { content: Buffer.concat(chunks), truncated: true }
    }
    chunks.push(chunk)
    total += chunk.length
  }
  return { content: Buffer.concat(chunks), truncated }
}
