import { createHash, type Hash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { discardResponseBody, raceAbort, requestWithAbort } from '../bounded-response'
import { DesktopBucketAccessDeniedError, fetchDesktopBucketResource } from '../desktop-package-bucket'
import { describeInsufficientDiskSpace, readDiskSpace } from '../disk-space'
import { isExpectedContentRange } from '../download-retry'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertSafeDataFile, assertSafeDataFiles, ensureSafeDataDirectory, removeSafeDataFile, renameWithTransientRetry } from '../safe-local-data'
import { speechModelUrl, type SpeechModelFile } from './model-files'

/**
 * 下载语音包，放进软件自己的数据目录。
 *
 * 地址只由写死的存储桶加文件表拼出来，跳转一律拒绝；大小和 SHA-256 都对上才改成正式的名字，
 * 所以正式名字的文件在，就是下完整了的。两百多兆在慢网上要下很久：断了、取消了、软件关了，
 * 下到一半的都留着，下次接着下。
 */

const label = '语音包'
/** 除了还要下的，再留这么多，免得把盘塞到一点不剩。 */
const spareBytes = 100 * 1024 ** 2
/** 这么久一个字节都没来，这条连接不要了，重新连。 */
const stallMs = 60_000
const retryDelaysMs: readonly number[] = [1_000, 2_000, 5_000, 10_000]
/** 重连以后又下了这么多，说明网是通的，前面断过几次不再算数。 */
const progressResetBytes = 4 * 1024 ** 2

export type SpeechModelFailure = 'cancelled' | 'network' | 'denied' | 'missing' | 'disk' | 'damaged' | 'storage'

export class SpeechModelError extends Error {
  constructor(readonly reason: SpeechModelFailure, message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'SpeechModelError'
  }
}

export interface SpeechModelStoreOptions {
  readonly directory: string
  readonly files: readonly SpeechModelFile[]
  /** 桶里的目录。为空时不会有任何请求。 */
  readonly bucketDirectory: string | null
  readonly fetch: typeof fetch
  readonly request?: typeof fetchDesktopBucketResource
  readonly readSpace?: typeof readDiskSpace
  readonly wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
  readonly stallMs?: number
}

export interface SpeechModelStore {
  readonly totalBytes: number
  isReady(): boolean
  /** 能不能放得下。放得下返回空，放不下返回给客户看的那句话。 */
  describeShortage(): Promise<string | null>
  /** onProgress 给的是两个文件合起来已经有的字节数。 */
  download(signal: AbortSignal, onProgress: (transferred: number) => void): Promise<void>
  /** 识别进程说文件坏了：删掉，回到没下载。 */
  remove(): Promise<void>
}

function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout>
  return raceAbort(new Promise<void>((resolve) => { timer = setTimeout(resolve, milliseconds) }), signal)
    .finally(() => clearTimeout(timer))
}

function partName(file: SpeechModelFile): string {
  // 带上校验值的开头：换了模型以后，旧的半个文件不会被接着往下写。
  return `${file.name}.${file.sha256.slice(0, 8)}.part`
}

function storageError(error: unknown): SpeechModelError {
  if (error instanceof SpeechModelError) return error
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOSPC' || code === 'EDQUOT'
    ? new SpeechModelError('disk', '磁盘写满了', error)
    : new SpeechModelError('storage', '语音包写不进磁盘', error)
}

async function onDisk<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw storageError(error)
  }
}

export function createSpeechModelStore(options: SpeechModelStoreOptions): SpeechModelStore {
  const { files } = options
  // 主目录搬到别的盘的客户，先换成实际位置再严查（AGENTS.md 的 I8）。
  const directory = resolveRelocatedPath(options.directory)
  const request = options.request ?? fetchDesktopBucketResource
  const readSpace = options.readSpace ?? readDiskSpace
  const wait = options.wait ?? waitFor
  const totalBytes = files.reduce((total, file) => total + file.bytes, 0)

  /** 每个文件现在有多少：下完的是整个，没下完的是半个文件的大小。 */
  function present(): Array<{ ready: boolean, bytes: number }> {
    const sizes = assertSafeDataFiles(directory, files.flatMap((file) => [file.name, partName(file)]), label)
    return files.map((file, index) => {
      const ready = sizes[index * 2] === file.bytes
      const part = sizes[index * 2 + 1] ?? 0
      return { ready, bytes: ready ? file.bytes : part > file.bytes ? 0 : part }
    })
  }

  function isReady(): boolean {
    try {
      return present().every(({ ready }) => ready)
    } catch {
      // 目录读不了，或者有人放了链接：当没下载。真去下载时会说清楚放不进去。
      return false
    }
  }

  async function openPart(file: SpeechModelFile): Promise<fs.promises.FileHandle> {
    const target = path.join(directory, partName(file))
    const exists = assertSafeDataFile(target, label)
    const handle = await fs.promises.open(target, exists ? 'r+' : 'wx+', 0o600)
    const stats = await handle.stat()
    if (!stats.isFile() || stats.nlink !== 1) {
      await handle.close()
      throw new SpeechModelError('storage', '语音包的临时文件不对')
    }
    return handle
  }

  async function downloadFile(file: SpeechModelFile, bucketDirectory: string, signal: AbortSignal, onBytes: (transferred: number) => void): Promise<void> {
    const url = speechModelUrl(file, bucketDirectory)
    const handle = await onDisk(() => openPart(file))
    let hash: Hash = createHash('sha256')
    let transferred = 0
    let failures = 0
    let rejectedWhole = false

    async function restart(): Promise<void> {
      await onDisk(() => handle.truncate(0))
      hash = createHash('sha256')
      transferred = 0
      onBytes(0)
    }

    async function resumePart(): Promise<void> {
      const { size } = await handle.stat()
      if (size === 0 || size > file.bytes) {
        await restart()
        return
      }
      for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false, highWaterMark: 1024 * 1024 })) {
        signal.throwIfAborted()
        hash.update(chunk as Buffer)
      }
      transferred = size
      onBytes(size)
    }

    async function append(chunk: Uint8Array): Promise<void> {
      if (transferred + chunk.byteLength > file.bytes) throw new SpeechModelError('damaged', '下载的比语音包大')
      hash.update(chunk)
      await onDisk(async () => {
        for (let written = 0; written < chunk.byteLength;) {
          const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written, transferred + written)
          if (bytesWritten <= 0) throw new Error('没有写进去')
          written += bytesWritten
        }
      })
      transferred += chunk.byteLength
      onBytes(transferred)
    }

    /** 连一次，能下多少下多少。抛 SpeechModelError 的重连也没用，其余的都可以再试。 */
    async function transfer(): Promise<void> {
      const stalled = new AbortController()
      const connection = AbortSignal.any([signal, stalled.signal])
      let timer: ReturnType<typeof setTimeout>
      function touch(): void {
        clearTimeout(timer)
        timer = setTimeout(() => stalled.abort(new Error('下载没有动静')), options.stallMs ?? stallMs)
      }
      touch()
      try {
        const response = await requestWithAbort(connection, () => request(url, {
          headers: {
            Accept: 'application/octet-stream',
            // 压缩过的字节数和校验值都对不上，断点也没法算。
            'Accept-Encoding': 'identity',
            'Cache-Control': 'no-store',
            ...(transferred > 0 ? { Range: `bytes=${transferred}-` } : {}),
          },
          signal: connection,
        }, options.fetch))
        const { body, status } = response
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
        try {
          await acceptResponse(response)
          if (!body) throw new Error('没有内容')
          reader = body.getReader()
          for (;;) {
            const { done, value } = await raceAbort(reader.read(), connection)
            if (done) return
            touch()
            await append(value)
          }
        } catch (error) {
          // 开始读以后正文归读的那一头管，从正文上取消不了，连接会一直开着。
          discardResponseBody(reader ?? body)
          throw error instanceof Error ? error : new Error(`HTTP ${status}`)
        }
      } finally {
        clearTimeout(timer!)
      }
    }

    async function acceptResponse(response: Response): Promise<void> {
      const { status } = response
      if (response.redirected || (status >= 300 && status < 400)) throw new SpeechModelError('missing', '语音包的地址跳转了')
      if (status === 401 || status === 403) throw new SpeechModelError('denied', `HTTP ${status}`)
      if (status === 404 || status === 410) throw new SpeechModelError('missing', `HTTP ${status}`)
      if (status === 416) {
        await restart()
        throw new Error('断点的位置不对')
      }
      if (status === 206 && isExpectedContentRange(response.headers.get('content-range'), transferred, file.bytes)) return
      if (status !== 200) throw new Error(`HTTP ${status}`)
      const declared = response.headers.get('content-length')
      if (declared !== null && Number(declared) !== file.bytes) throw new SpeechModelError('damaged', '语音包的大小对不上')
      // 没理会断点，从头给的：从头写。
      if (transferred > 0) await restart()
    }

    try {
      await onDisk(resumePart).catch((error: unknown) => { throw signal.aborted ? signal.reason : error })
      for (;;) {
        const before = transferred
        if (transferred < file.bytes) {
          try {
            await transfer()
          } catch (error) {
            if (signal.aborted) throw signal.reason
            if (error instanceof DesktopBucketAccessDeniedError) throw new SpeechModelError('denied', error.message, error)
            if (error instanceof SpeechModelError) throw error
          }
        }
        if (transferred === file.bytes) {
          if (hash.copy().digest('hex') === file.sha256) break
          await restart()
          if (rejectedWhole) throw new SpeechModelError('damaged', '语音包的校验值对不上')
          // 可能是上次留下的半个文件坏了：从头再下一遍，还不对就不下了。
          rejectedWhole = true
          continue
        }
        if (transferred - before >= progressResetBytes) failures = 0
        if (failures >= retryDelaysMs.length) throw new SpeechModelError('network', '网络断了，重连几次都不行')
        await wait(retryDelaysMs[failures], signal)
        failures += 1
      }
      await onDisk(() => handle.sync())
    } finally {
      await handle.close()
    }
    const source = path.join(directory, partName(file))
    const target = path.join(directory, file.name)
    await onDisk(() => renameWithTransientRetry(source, target, () => {
      assertSafeDataFile(source, label)
      assertSafeDataFile(target, label)
    }))
  }

  return {
    totalBytes,
    isReady,
    async describeShortage() {
      let existing = 0
      try {
        existing = present().reduce((total, { bytes }) => total + bytes, 0)
      } catch {
        // 目录还没有，或者读不了：按全都要下来算。
      }
      return describeInsufficientDiskSpace(await readSpace(directory), totalBytes - existing + spareBytes)
    },
    async download(signal, onProgress) {
      const { bucketDirectory } = options
      if (bucketDirectory === null) throw new SpeechModelError('missing', '语音包的地址还没有定')
      try {
        await onDisk(() => ensureSafeDataDirectory(directory, label))
        const states = await onDisk(present)
        const transferred = states.map(({ bytes }) => bytes)
        for (const [index, file] of files.entries()) {
          if (states[index].ready) continue
          await downloadFile(file, bucketDirectory, signal, (bytes) => {
            transferred[index] = bytes
            onProgress(transferred.reduce((total, part) => total + part, 0))
          })
        }
      } catch (error) {
        if (signal.aborted) throw new SpeechModelError('cancelled', '下载已取消', error)
        throw error
      }
    },
    async remove() {
      for (const file of files) await removeSafeDataFile(path.join(directory, file.name), label)
    },
  }
}
