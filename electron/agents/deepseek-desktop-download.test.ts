import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildInstallLeftoverLocations, installLeftoverMinimumAgeMs, measureInstallLeftovers, sweepInstallLeftovers } from '../install-leftovers'
import { withDeepSeekDesktopDownload } from './deepseek-desktop-download'

type Options = Parameters<typeof withDeepSeekDesktopDownload>[0]
const origin = 'https://download.deepseek.com/dsh-desk'
const windowsFeed = origin + '/feeds/win-x64/stable.yml'
const windowsPackage = origin + '/bin/win-x64/stable/deepseek-harness-0.4.0-rc.2-win-x64.exe'
const macFeed = origin + '/feeds/mac-arm64/stable-mac.yml'
const macPackage = origin + '/bin/mac-arm64/stable/deepseek-harness-0.4.0-rc.2-mac-arm64.zip'
const bytes = new Uint8Array(16 * 1024 * 1024).fill(17)
const digest = createHash('sha512').update(bytes).digest('base64')

// The two stable feeds use folded scalars, even for a one-line URL and digest.
function manifest(url = windowsPackage): string {
  return [
    'version: 0.4.0-rc.2',
    'files:',
    '  - url: >-',
    '      ' + url,
    '    size: ' + bytes.length,
    '    sha512: >-',
    '      ' + digest,
    'path: >-',
    '  ' + url,
    'sha512: >-',
    '  ' + digest,
    'stagingPercentage: 30',
    'releaseDate: \'2026-12-29T11:17:30.719Z\'',
    '',
  ].join('\n')
}

function binary(data = bytes, size = data.length): Response {
  return new Response(data, { headers: { 'content-length': String(size) } })
}

let root: string
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-deepseek-test-')))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

function fixture(platform: Options['platform'] = 'win32', prefix = 'attempt-') {
  const feed = platform === 'win32' ? windowsFeed : macFeed
  const url = platform === 'win32' ? windowsPackage : macPackage
  const controller = new AbortController()
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    if (String(input) === feed) return new Response(manifest(url))
    if (String(input) === url) return binary()
    throw new Error('Unexpected URL')
  })
  const onProgress = vi.fn<(percent: number) => void>()
  const assertCurrent = vi.fn<() => void>()
  const use = vi.fn<Parameters<typeof withDeepSeekDesktopDownload>[1]>(async () => {})
  const options: Options = {
    platform, windowsExecutionMode: 'same-user', signal: controller.signal,
    fetchImpl, onProgress, assertCurrent,
    createTemporaryDirectory: () => fs.promises.mkdtemp(path.join(root, prefix)),
    waitForResume: async () => {},
  }
  return {
    run: () => withDeepSeekDesktopDownload(options, use),
    use, fetchImpl, onProgress, assertCurrent, controller,
  }
}

describe('DeepSeek desktop official download', () => {
  it.each([
    ['win32', 'xingmang-deepseek-desktop-'],
    ['darwin', 'deepseek-desktop-'],
  ] as const)('counts only the original %s download after handoff and a failed cleanup', async (platform, prefix) => {
    const locations = buildInstallLeftoverLocations({
      platform, windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: root,
    }).filter(location => location.directory === root)
    const old = { now: Date.now() + installLeftoverMinimumAgeMs + 60_000 }
    const manual = { minimumAgeMs: 0 }
    const f = fixture(platform, prefix)
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValue(new Error('busy'))
    await f.run()
    unlink.mockRestore()
    const file = f.use.mock.calls[0][0]
    const folder = path.dirname(file)
    expect(await measureInstallLeftovers(locations)).toBe(0)
    expect(await measureInstallLeftovers(locations, old)).toBe(bytes.length)
    const copy = path.join(root, prefix + 'Ab12Cd')
    fs.cpSync(folder, copy, { recursive: true })
    expect(await measureInstallLeftovers(locations, manual)).toBe(bytes.length)
    expect(await sweepInstallLeftovers(locations, old)).toEqual({ removed: 1, freedBytes: bytes.length, failed: 0 })
    expect(fs.existsSync(folder)).toBe(false)
    expect(fs.statSync(path.join(copy, path.basename(file))).size).toBe(bytes.length)
  })

  it.each(['replaced', 'rewritten'])('preserves a %s package from handoff through the next cleanup', async change => {
    const locations = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    })
    const f = fixture('win32', 'xingmang-deepseek-desktop-')
    f.use.mockImplementation(async file => {
      if (change === 'replaced') fs.renameSync(file, path.join(root, 'original'))
      fs.writeFileSync(file, Buffer.alloc(bytes.length, 23))
      const previous = new Date(Date.now() - 60_000)
      fs.utimesSync(file, previous, previous)
    })
    await f.run()
    const file = f.use.mock.calls[0][0]
    for (const options of [{ minimumAgeMs: 0 }, { now: Date.now() + installLeftoverMinimumAgeMs + 60_000 }]) {
      expect(await measureInstallLeftovers(locations, options)).toBe(0)
      expect(await sweepInstallLeftovers(locations, options)).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    }
    expect(fs.readFileSync(file)[0]).toBe(23)
  })

  it('counts an interrupted transfer only while it is still the original partial file', async () => {
    const locations = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    })
    const old = { now: Date.now() + installLeftoverMinimumAgeMs + 60_000 }
    const f = fixture('win32', 'xingmang-deepseek-desktop-')
    const partial = bytes.subarray(0, bytes.length / 2)
    f.fetchImpl.mockResolvedValueOnce(new Response(manifest()))
      .mockResolvedValueOnce(binary(partial, bytes.length))
    f.onProgress.mockImplementation(percent => { if (percent > 0) f.controller.abort(new Error('cancelled')) })
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('busy') })
    await expect(f.run()).rejects.toThrow('cancelled')
    unlink.mockRestore()
    const file = path.join(root, fs.readdirSync(root)[0], 'deepseek-harness.exe')
    expect(fs.statSync(file).size).toBe(partial.length)
    expect(await measureInstallLeftovers(locations, old)).toBe(partial.length)
    fs.appendFileSync(file, 'other content')
    expect(await measureInstallLeftovers(locations, old)).toBe(0)
    expect(await sweepInstallLeftovers(locations, old)).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    expect(fs.statSync(file).size).toBe(partial.length + 'other content'.length)
  })

  it('leaves an in-use package alone and allows a later manual sweep of the same download', async () => {
    const locations = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    })
    const options = { minimumAgeMs: 0 }
    const f = fixture('win32', 'xingmang-deepseek-desktop-')
    f.use.mockImplementation(async () => {
      expect(await measureInstallLeftovers(locations, options)).toBe(0)
      expect(await sweepInstallLeftovers(locations, options)).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    })
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(new Error('busy'))
    await f.run()
    unlink.mockRestore()
    expect(await sweepInstallLeftovers(locations, options)).toEqual({ removed: 1, freedBytes: bytes.length, failed: 0 })
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.each([
    ['win32', windowsFeed, windowsPackage, '.exe'],
    ['darwin', macFeed, macPackage, '.zip'],
  ] as const)('hands off only the verified %s file, then removes its private directory', async (platform, feed, url, extension) => {
    const f = fixture(platform)
    f.use.mockImplementation(async (file, version) => {
      expect(version).toBe('0.4.0-rc.2')
      expect(path.extname(file)).toBe(extension)
      expect(path.dirname(path.dirname(file))).toBe(root)
      expect(createHash('sha512').update(fs.readFileSync(file)).digest('base64')).toBe(digest)
      expect(f.onProgress).toHaveBeenLastCalledWith(100)
    })
    await f.run()
    expect(f.fetchImpl.mock.calls.map(([input]) => String(input))).toEqual([feed, url])
    for (const [, init] of f.fetchImpl.mock.calls) {
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', signal: expect.any(AbortSignal) })
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
    }
    expect(f.use).toHaveBeenCalledOnce()
    expect(f.onProgress).toHaveBeenCalledWith(0)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.each([
    ['other origin', manifest(windowsPackage.replace('.com/', '.com.example/'))],
    ['embedded credentials', manifest(windowsPackage.replace('https://', 'https://user@'))],
    ['other platform', manifest(macPackage)],
    ['other version', manifest(windowsPackage.replace('rc.2', 'rc.3'))],
    ['noncanonical path', manifest(windowsPackage.replace('/bin/', '/foo/../bin/'))],
    ['invalid version', manifest().replaceAll('0.4.0-rc.2', '0.4.0/other')],
    ['duplicate version', manifest() + 'version: 0.4.0-rc.2'],
    ['conflicting path', manifest().replace('path: >-\n  ' + windowsPackage, 'path: >-\n  ' + macPackage)],
    ['conflicting digest', manifest().replace(digest, 'Z' + digest.slice(1))],
    ['noncanonical digest', manifest().replaceAll(digest, digest.slice(0, 85) + 'B==')],
    ['multiple files', manifest().replace('path:', '  - url: another.exe\npath:')],
    ['alias', manifest() + 'extra: &a 123\ncopy: *a'],
    ['zero bytes', manifest().replace(String(bytes.length), '0')],
    ['oversized package', manifest().replace(String(bytes.length), '1073741825')],
    ['oversized feed', manifest() + ' '.repeat(20 * 1024)],
  ])('rejects a feed with %s before any package request', async (_reason, text) => {
    const f = fixture()
    f.fetchImpl.mockResolvedValueOnce(new Response(text))
    await expect(f.run()).rejects.toThrow('重试')
    expect(f.fetchImpl).toHaveBeenCalledOnce()
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('rejects random suffixes on the exact versioned package URL', async () => {
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9]{1,16}$/), async suffix => {
      const f = fixture()
      f.fetchImpl.mockResolvedValueOnce(new Response(manifest(windowsPackage + '?' + suffix)))
      await expect(f.run()).rejects.toThrow()
      expect(f.fetchImpl).toHaveBeenCalledOnce()
      expect(f.use).not.toHaveBeenCalled()
    }))
  })

  it.each(['feed', 'package'] as const)('discards a redirected %s even when the transport returns 200', async stage => {
    const f = fixture()
    const cancel = vi.fn()
    const redirected = new Response(new ReadableStream({ cancel }))
    Object.defineProperty(redirected, 'url', { value: 'https://other.example/file' })
    if (stage === 'package') f.fetchImpl.mockResolvedValueOnce(new Response(manifest()))
    f.fetchImpl.mockResolvedValueOnce(redirected)
    await expect(f.run()).rejects.toThrow('重试')
    expect(cancel).toHaveBeenCalledOnce()
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.each([
    ['wrong declared length', () => binary(bytes.subarray(0, 1))],
    ['too many bytes', () => binary(new Uint8Array(bytes.length + 1), bytes.length)],
    ['different bytes', () => binary(new Uint8Array(bytes.length))],
    ['redirect', () => Response.redirect('https://other.example/')],
    ['network failure', () => { throw new Error('network unavailable') }],
  ] as const)('stops on %s, cleans up and allows a fresh attempt', async (_reason, makeResponse) => {
    const f = fixture()
    f.fetchImpl.mockResolvedValueOnce(new Response(manifest())).mockImplementationOnce(async () => makeResponse())
    await expect(f.run()).rejects.toThrow('重试')
    expect(f.use).not.toHaveBeenCalled()
    expect(f.onProgress).not.toHaveBeenCalledWith(100)
    expect(fs.readdirSync(root)).toEqual([])
    await f.run()
    expect(f.use).toHaveBeenCalledOnce()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('verifies the full package after a successful same-URL range resume', async () => {
    const f = fixture()
    const offset = bytes.length / 2
    f.fetchImpl.mockResolvedValueOnce(new Response(manifest()))
      .mockResolvedValueOnce(binary(bytes.subarray(0, offset), bytes.length))
      .mockResolvedValueOnce(new Response(bytes.subarray(offset), {
        status: 206, headers: { 'content-range': 'bytes ' + offset + '-' + (bytes.length - 1) + '/' + bytes.length },
      }))
    await f.run()
    expect(f.fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([windowsFeed, windowsPackage, windowsPackage])
    expect(f.onProgress.mock.calls.flat()).toEqual([0, 50, 99, 100])
    expect(f.use).toHaveBeenCalledOnce()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('keeps a partial file private and refuses a redirect on the resume request', async () => {
    const f = fixture()
    f.fetchImpl.mockResolvedValueOnce(new Response(manifest()))
      .mockResolvedValueOnce(binary(bytes.subarray(0, 100), bytes.length))
      .mockImplementation(async () => Response.redirect('https://other.example/'))
    await expect(f.run()).rejects.toThrow('重试')
    expect(f.fetchImpl).toHaveBeenCalledTimes(3)
    expect(new Headers(f.fetchImpl.mock.calls[2][1]?.headers).get('range')).toBe('bytes=100-')
    expect(f.fetchImpl.mock.calls.slice(1).every(([input]) => String(input) === windowsPackage)).toBe(true)
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('never installs or deletes a replacement supplied after verification', async () => {
    const f = fixture()
    let replaced = ''
    f.onProgress.mockImplementation(percent => {
      if (percent !== 100) return
      const folder = path.join(root, fs.readdirSync(root)[0])
      replaced = path.join(folder, 'deepseek-harness.exe')
      fs.renameSync(replaced, path.join(root, 'original'))
      fs.writeFileSync(replaced, 'replacement')
    })
    await expect(f.run()).rejects.toThrow('重试')
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readFileSync(replaced, 'utf8')).toBe('replacement')
  })

  it('cleans up after a rejected signature and preserves the installer error', async () => {
    const f = fixture()
    const refused = new Error('签名未通过')
    f.use.mockRejectedValueOnce(refused)
    await expect(f.run()).rejects.toBe(refused)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('aborts on cancellation after a partial write without resuming or installing', async () => {
    const f = fixture()
    const stop = new Error('已取消')
    f.fetchImpl.mockResolvedValueOnce(new Response(manifest()))
      .mockResolvedValueOnce(binary(bytes.subarray(0, bytes.length / 2), bytes.length))
    f.onProgress.mockImplementation(percent => { if (percent > 0) f.controller.abort(stop) })
    await expect(f.run()).rejects.toBe(stop)
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('checks account ownership again immediately before handoff', async () => {
    const f = fixture()
    const stale = new Error('账号已切换')
    f.onProgress.mockImplementation(percent => {
      if (percent === 100) f.assertCurrent.mockImplementation(() => { throw stale })
    })
    await expect(f.run()).rejects.toBe(stale)
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('checks ownership again before a requested resume leaves the computer', async () => {
    const f = fixture()
    const stale = new Error('账号已切换')
    f.fetchImpl.mockResolvedValueOnce(new Response(manifest()))
      .mockResolvedValueOnce(binary(bytes.subarray(0, bytes.length / 2), bytes.length))
    f.onProgress.mockImplementation(percent => {
      if (percent === 50) f.assertCurrent.mockImplementation(() => { throw stale })
    })
    await expect(f.run()).rejects.toBe(stale)
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('bounds the feed wait even if the transport ignores cancellation', async () => {
    const f = fixture()
    const timeout = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    f.fetchImpl.mockImplementation(async () => {
      timeout.abort(new DOMException('timeout', 'TimeoutError'))
      return new Promise<Response>(() => {})
    })
    await expect(f.run()).rejects.toThrow('超时')
    expect(f.use).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })
})
