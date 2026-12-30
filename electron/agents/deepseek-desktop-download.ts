import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { discardResponseBody, readBoundedResponseText, requestWithAbort } from '../bounded-response'
import { downloadCeilingMs, DownloadStalledError, downloadWithResume } from '../download-retry'
import { isRecord } from '../input-guards'
import { assertNoReparseComponents, createUnchangedFileCheck, withTransientFileRetry } from '../safe-local-data'
import { createTrustedTemporaryDirectory } from '../trusted-temp'
import type { WindowsCliExecutionMode } from '../windows-elevation'
import { createWorkbenchDownloadGuard } from '../workbench-download'
import { trackDeepSeekDownload } from './deepseek-download-owner'

interface DownloadOptions {
  platform: 'win32' | 'darwin'
  windowsExecutionMode?: WindowsCliExecutionMode
  signal: AbortSignal
  assertCurrent(): void
  onProgress(percent: number): void
  fetchImpl?: typeof fetch
  createTemporaryDirectory?(): Promise<string>
  waitForResume?(milliseconds: number, signal?: AbortSignal): Promise<void>
}

interface Release {
  version: string
  url: string
  size: number
  sha512: string
}

const origin = 'https://download.deepseek.com/dsh-desk'
const platforms = {
  win32: { target: 'win-x64', feed: 'stable.yml', extension: '.exe' },
  darwin: { target: 'mac-arm64', feed: 'stable-mac.yml', extension: '.zip' },
}
// The official stable feeds themselves carry versions such as 0.4.0-rc.2.
const versionPattern = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}(?:-rc\.(?:0|[1-9]\d{0,5}))?$/
const packageLabel = 'DeepSeek 桌面端安装包'

function parseFeed(text: string, platform: DownloadOptions['platform']): Release {
  const invalid = new Error('DeepSeek 桌面端的版本信息无效')
  const document = parseDocument(text, {
    schema: 'core', customTags: [], resolveKnownTags: false, merge: false,
    strict: true, uniqueKeys: true, logLevel: 'silent',
  })
  if (document.errors.length || document.warnings.length) throw invalid
  const data: unknown = document.toJS({ maxAliasCount: 0 })
  if (!isRecord(data) || !Array.isArray(data.files) || data.files.length !== 1) throw invalid
  const version = data.version
  const file: unknown = data.files[0]
  if (typeof version !== 'string' || !versionPattern.test(version) || !isRecord(file)) throw invalid
  // Never resolve or normalize a URL supplied by the feed. Even the legacy
  // fields must name the same platform, release and digest as the single file.
  const { target, extension } = platforms[platform]
  const url = `${origin}/bin/${target}/stable/deepseek-harness-${version}-${target}${extension}`
  const { size, sha512 } = file
  if (file.url !== url || data.path !== url || data.sha512 !== sha512) throw invalid
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 16 * 1024 * 1024 || size > 1024 * 1024 * 1024) throw invalid
  if (typeof sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sha512)
    || Buffer.from(sha512, 'base64').toString('base64') !== sha512) throw invalid
  return { version, url, size, sha512 }
}

async function request(options: DownloadOptions, url: string, signal: AbortSignal, headers?: Record<string, string>): Promise<Response> {
  options.assertCurrent()
  const response = await (options.fetchImpl ?? fetch)(url, { headers, signal, redirect: 'error', credentials: 'omit' })
  if (response.redirected || (response.url && response.url !== url) || response.status !== (headers?.Range ? 206 : 200)) {
    discardResponseBody(response.body)
    // downloadWithResume retries transport exceptions, but stops on a refused
    // range. Never pass through an untrusted 206, even with a matching range.
    if (headers?.Range) return Response.error()
    throw new Error('DeepSeek 桌面端下载地址或响应异常')
  }
  return response
}

async function readFeed(options: DownloadOptions): Promise<Release> {
  const { target, feed } = platforms[options.platform]
  const url = `${origin}/feeds/${target}/${feed}`
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
  const response = await requestWithAbort(signal, () => request(options, url, signal))
  const text = await readBoundedResponseText(response, 16 * 1024, 'DeepSeek 桌面端版本信息', {
    guard: { signal, onChunk: options.assertCurrent },
  })
  return parseFeed(text, options.platform)
}

async function downloadPackage(
  options: DownloadOptions, release: Release, file: string, owner: ReturnType<typeof trackDeepSeekDownload>,
): Promise<void> {
  let last = -1
  const result = await downloadWithResume({
    targetPath: file, fileMode: 0o600, maximumBytes: release.size, onFileCreated: owner.onFileCreated,
    oversizeMessage: 'DeepSeek 桌面端安装包超过了公布的大小',
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(downloadCeilingMs)]),
    responseTimeoutMs: 20_000, idleTimeoutMs: 45_000, wait: options.waitForResume,
    request: (headers, signal) => request(options, release.url, signal, headers),
    acceptResponse(response) {
      const length = response.headers.get('content-length')
      if (length !== null && length !== String(release.size)) throw new Error('DeepSeek 桌面端安装包大小不符')
      return release.size
    },
    onProgress(transferred) {
      options.assertCurrent()
      const percent = Math.min(99, Math.floor(transferred * 100 / release.size))
      if (percent === last) return
      owner.checkpoint(transferred)
      last = percent
      if (percent > 0) options.onProgress(percent)
    },
  })
  if (result.size !== release.size) throw new Error('DeepSeek 桌面端安装包未下载完整')
}

// Hash the actual file handed to the signature check, including any resumed
// bytes. The manifest and artifact share an origin, so this cannot replace
// the caller's independent Authenticode or Developer ID verification.
async function verifyPackage(options: DownloadOptions, release: Release, file: string): Promise<void> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.nlink !== 1 || stats.size !== release.size) throw new Error('DeepSeek 桌面端安装包已变化')
    const hash = createHash('sha512')
    const input = handle.createReadStream({ autoClose: false, end: release.size - 1, highWaterMark: 1024 * 1024 })
    for await (const chunk of input) {
      options.assertCurrent()
      hash.update(chunk)
    }
    if (hash.digest('base64') !== release.sha512) throw new Error('DeepSeek 桌面端安装包校验未通过')
  } finally {
    await handle.close()
  }
}

async function privateDirectory(options: DownloadOptions): Promise<string> {
  if (options.createTemporaryDirectory) return options.createTemporaryDirectory()
  // Only an explicitly non-elevated Windows process can use the user's temp
  // folder. Elevated or unknown mode must use the ACL-protected cache.
  if (options.platform === 'win32' && options.windowsExecutionMode === 'same-user') {
    return fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-deepseek-desktop-'))
  }
  return createTrustedTemporaryDirectory('deepseek-desktop', { platform: options.platform })
}

export async function withDeepSeekDesktopDownload(
  input: DownloadOptions,
  use: (file: string, version: string) => Promise<void>,
): Promise<void> {
  // Rejecting an account check must cancel even a pending range retry.
  const { signal, assertCurrent } = createWorkbenchDownloadGuard(input.signal, () => {}, input.assertCurrent)
  const options = { ...input, signal, assertCurrent }
  let owner: ReturnType<typeof trackDeepSeekDownload> | undefined
  let cleanFile: (() => Promise<void>) | undefined
  try {
    let file: string
    let release: Release
    try {
      assertCurrent()
      options.onProgress(0)
      release = await readFeed(options)
      assertCurrent()
      const directory = await privateDirectory(options)
      assertNoReparseComponents(directory, packageLabel)
      file = path.join(fs.realpathSync.native(directory), 'deepseek-harness' + platforms[options.platform].extension)
      owner = trackDeepSeekDownload(file)
      await downloadPackage(options, release, file, owner)
      const unchanged = createUnchangedFileCheck(file, packageLabel)
      if (!unchanged()) throw new Error('未找到下载的安装包')
      owner.checkpoint(release.size)
      cleanFile = () => withTransientFileRetry(async () => {
        if (unchanged()) await fs.promises.unlink(file)
      })
      assertCurrent()
      await verifyPackage(options, release, file)
      assertCurrent()
      options.onProgress(100)
      if (!unchanged()) throw new Error('未找到下载的安装包')
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof DownloadStalledError || (error instanceof Error && error.name === 'TimeoutError')) {
        throw new Error('DeepSeek 桌面端下载超时，请检查网络后重试。')
      }
      throw new Error('DeepSeek 桌面端下载未完成或校验未通过，请稍后重试。')
    }
    assertCurrent()
    await use(file, release.version)
  } finally {
    // downloadWithResume owns partial files. Never recursively remove a
    // replacement or unrelated contents, even when signature checking fails.
    await cleanFile?.().catch(() => undefined)
    await owner?.release().catch(() => undefined)
  }
}
