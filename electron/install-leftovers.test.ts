import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { trackDeepSeekDownload } from './agents/deepseek-download-owner'
import {
  buildInstallLeftoverLocations,
  installLeftoverMinimumAgeMs,
  isInstallLeftoverName,
  managedNpmTransactionLeftoverPrefixes,
  managedNpmTransactionPreservedEntries,
  manualInstallLeftoverMinimumAgeMs,
  measureInstallLeftovers,
  sweepInstallLeftovers,
  trustedCacheLeftoverPrefixes,
  userTemporaryLeftoverPrefixes,
  type InstallLeftoverLocation,
} from './install-leftovers'

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'install-leftovers-test-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function makeDirectory(name: string, ageMs: number, contents: Record<string, number> = {}): string {
  const directory = path.join(root, name)
  fs.mkdirSync(directory, { recursive: true })
  for (const [file, size] of Object.entries(contents)) {
    const target = path.join(directory, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, Buffer.alloc(size))
  }
  const when = new Date(Date.now() - ageMs)
  fs.utimesSync(directory, when, when)
  return directory
}

const old = installLeftoverMinimumAgeMs + 60_000

// Leave the same receipt the downloader would leave if interrupted just
// before removing the package, or just after removing it.
async function leaveDownload(name: string, file: string, size = 2048): Promise<string> {
  // Setting a modification time earlier than the creation time also moves the
  // creation time back on macOS, and the receipt pins it. Start from an older
  // folder so that ageing it afterwards leaves its creation time alone.
  const directory = makeDirectory(name, old * 2)
  if (process.getuid) fs.chmodSync(directory, 0o700)
  const target = path.join(directory, file)
  const owner = trackDeepSeekDownload(target)
  const fd = fs.openSync(target, 'wx', 0o600)
  try {
    owner.onFileCreated(fs.fstatSync(fd, { bigint: true }))
    fs.writeFileSync(fd, Buffer.alloc(size))
  } finally {
    fs.closeSync(fd)
  }
  owner.checkpoint(size)
  await owner.release()
  return directory
}

describe('install leftover names', () => {
  it('accepts only known prefixes followed by a mkdtemp suffix', () => {
    expect(isInstallLeftoverName('xingmang-npm-transaction-Ab12Cd', userTemporaryLeftoverPrefixes)).toBe(true)
    expect(isInstallLeftoverName('xingmang-node-runtime-zzzzzz', userTemporaryLeftoverPrefixes)).toBe(true)
    expect(isInstallLeftoverName('xingmang-npm-transaction-', userTemporaryLeftoverPrefixes)).toBe(false)
    expect(isInstallLeftoverName('xingmang-npm-transaction-Ab12Cd7', userTemporaryLeftoverPrefixes)).toBe(false)
    expect(isInstallLeftoverName('xingmang-npm-transaction-Ab.2Cd', userTemporaryLeftoverPrefixes)).toBe(false)
    expect(isInstallLeftoverName('xingmang-my-project-Ab12Cd', userTemporaryLeftoverPrefixes)).toBe(false)
    expect(isInstallLeftoverName('npm-transaction-Ab12Cd', userTemporaryLeftoverPrefixes)).toBe(false)
    expect(isInstallLeftoverName('npm-transaction-Ab12Cd', trustedCacheLeftoverPrefixes)).toBe(true)
    // Claude Desktop 官网离线安装包那一路（claude-desktop-msix-installer.ts）两种身份下建的目录。
    expect(isInstallLeftoverName('xingmang-claude-desktop-Ab12Cd', userTemporaryLeftoverPrefixes)).toBe(true)
    expect(isInstallLeftoverName('claude-desktop-Ab12Cd', trustedCacheLeftoverPrefixes)).toBe(true)
    // Windows 普通权限装 Antigravity 命令行与桌面端时在用户临时目录里建的（antigravity-cli-installer.ts、
    // antigravity-desktop-windows.ts）。
    expect(isInstallLeftoverName('xingmang-antigravity-cli-Ab12Cd', userTemporaryLeftoverPrefixes)).toBe(true)
    expect(isInstallLeftoverName('xingmang-antigravity-desktop-Ab12Cd', userTemporaryLeftoverPrefixes)).toBe(true)
    // Mac 上装 Antigravity 命令行时在受信缓存里建的，以及 0.2.25 Windows 上两个安装器落在那里的。
    expect(isInstallLeftoverName('antigravity-cli-Ab12Cd', trustedCacheLeftoverPrefixes)).toBe(true)
    expect(isInstallLeftoverName('antigravity-desktop-Ab12Cd', trustedCacheLeftoverPrefixes)).toBe(true)
    expect(isInstallLeftoverName('antigravity-Ab12Cd', trustedCacheLeftoverPrefixes)).toBe(false)
  })
})

describe('buildInstallLeftoverLocations', () => {
  it('only sweeps the protected installer cache when Windows runs as administrator', () => {
    expect(buildInstallLeftoverLocations({
      platform: 'win32',
      windowsExecutionMode: 'trusted-only',
      temporaryDirectory: 'C:\\Users\\a\\AppData\\Local\\Temp',
      trustedCacheRoot: 'C:\\ProgramData\\XingMangAI\\InstallerCache',
    })).toEqual([{ directory: 'C:\\ProgramData\\XingMangAI\\InstallerCache', prefixes: trustedCacheLeftoverPrefixes }])
  })

  it('sweeps nothing as administrator when the protected cache cannot be resolved', () => {
    expect(buildInstallLeftoverLocations({
      platform: 'win32',
      windowsExecutionMode: 'trusted-only',
      temporaryDirectory: 'C:\\Temp',
      trustedCacheRoot: null,
    })).toEqual([])
  })

  it('only sweeps the user temp directory when Windows runs as a normal user', () => {
    expect(buildInstallLeftoverLocations({
      platform: 'win32',
      windowsExecutionMode: 'same-user',
      temporaryDirectory: 'C:\\Temp',
      trustedCacheRoot: 'C:\\ProgramData\\XingMangAI\\InstallerCache',
    })).toEqual([{ directory: 'C:\\Temp', prefixes: [...userTemporaryLeftoverPrefixes, 'xingmang-deepseek-desktop-'] }])
  })

  it('sweeps the temp directory and the private installer cache on macOS', () => {
    const locations = buildInstallLeftoverLocations({
      platform: 'darwin',
      windowsExecutionMode: 'trusted-only',
      temporaryDirectory: '/tmp/x',
      trustedCacheRoot: '/tmp/x/xingmang-installer-cache',
    })
    expect(locations.map((location) => location.directory)).toEqual([
      '/tmp/x', '/tmp/x/xingmang-installer-cache', '/Applications', path.join(os.homedir(), 'Applications'),
    ])
    expect(locations[0].prefixes).toContain('InstallerCache-')
  })

  it('also sweeps the managed npm cache wherever CLIs install into the managed prefix', () => {
    function managedNpmCache(directory: string): InstallLeftoverLocation {
      return {
        directory,
        prefixes: managedNpmTransactionLeftoverPrefixes,
        preserveIfContains: managedNpmTransactionPreservedEntries,
      }
    }
    for (const platform of ['darwin', 'linux'] as const) {
      const directory = `/home/a/${platform}/XingMangAI/Cli/npm-cache`
      expect(buildInstallLeftoverLocations({
        platform,
        windowsExecutionMode: 'same-user',
        temporaryDirectory: '/tmp/x',
        trustedCacheRoot: '/tmp/x/xingmang-installer-cache',
        managedNpmCacheRoot: directory,
      }).map((location) => location.directory)).toEqual([
        '/tmp/x', '/tmp/x/xingmang-installer-cache',
        ...(platform === 'darwin' ? ['/Applications', path.join(os.homedir(), 'Applications')] : []),
        directory,
      ])
      expect(buildInstallLeftoverLocations({
        platform,
        windowsExecutionMode: 'same-user',
        temporaryDirectory: '/tmp/x',
        trustedCacheRoot: null,
        managedNpmCacheRoot: directory,
      }).at(-1)).toEqual(managedNpmCache(directory))
    }
    expect(buildInstallLeftoverLocations({
      platform: 'win32',
      windowsExecutionMode: 'trusted-only',
      temporaryDirectory: 'C:\\Temp',
      trustedCacheRoot: 'C:\\ProgramData\\XingMangAI\\InstallerCache',
      managedNpmCacheRoot: 'C:\\ProgramData\\XingMangAI\\Cli\\npm-cache',
    })).toEqual([
      { directory: 'C:\\ProgramData\\XingMangAI\\InstallerCache', prefixes: trustedCacheLeftoverPrefixes },
      managedNpmCache('C:\\ProgramData\\XingMangAI\\Cli\\npm-cache'),
    ])
  })

  it('leaves the managed npm cache alone when Windows runs as a normal user', () => {
    expect(buildInstallLeftoverLocations({
      platform: 'win32',
      windowsExecutionMode: 'same-user',
      temporaryDirectory: 'C:\\Temp',
      trustedCacheRoot: 'C:\\ProgramData\\XingMangAI\\InstallerCache',
      managedNpmCacheRoot: 'C:\\ProgramData\\XingMangAI\\Cli\\npm-cache',
    })).toEqual([{ directory: 'C:\\Temp', prefixes: [...userTemporaryLeftoverPrefixes, 'xingmang-deepseek-desktop-'] }])
  })
})

describe('sweepInstallLeftovers', () => {
  it.each([
    ['win32', 'xingmang-deepseek-desktop-', 'deepseek-harness.exe'],
    ['darwin', 'deepseek-desktop-', 'deepseek-harness.zip'],
  ] as const)('leaves unclaimed %s folders and packages untouched even when their names match', async (platform, prefix, file) => {
    const locations = buildInstallLeftoverLocations({
      platform, windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: root,
    }).filter(location => location.directory === root)
    const directories = fc.sample(fc.stringMatching(/^[A-Za-z0-9]{5}$/), { numRuns: 8 }).map((suffix, index) =>
      makeDirectory(prefix + index + suffix, old, { [file]: 2048 }))
    const empty = makeDirectory(prefix + 'Ab1234', old)
    for (const options of [{}, { minimumAgeMs: 0 }]) {
      expect(await measureInstallLeftovers(locations, options)).toBe(0)
      expect(await sweepInstallLeftovers(locations, options)).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    }
    expect(fs.readdirSync(empty)).toEqual([])
    for (const directory of directories) expect(fs.statSync(path.join(directory, file)).size).toBe(2048)
  })

  it.each([
    ['win32', 'temp', 'xingmang-deepseek-desktop-', 'deepseek-harness.exe'],
    ['darwin', 'cache', 'deepseek-desktop-', 'deepseek-harness.zip'],
  ] as const)('only measures and removes stale DeepSeek downloads in the %s installer directory', async (platform, folder, prefix, file) => {
    const locations = buildInstallLeftoverLocations({
      platform, windowsExecutionMode: 'same-user',
      temporaryDirectory: path.join(root, 'temp'),
      trustedCacheRoot: path.join(root, 'cache'),
    }).filter(location => location.directory.startsWith(root + path.sep))
    const leftover = await leaveDownload(path.join(folder, prefix + 'Ab12Cd'), file)
    const empty = await leaveDownload(path.join(folder, prefix + 'Mn78Op'), file)
    fs.unlinkSync(path.join(empty, file))
    const when = new Date(Date.now() - old)
    for (const directory of [leftover, empty]) fs.utimesSync(directory, when, when)
    const mixed = makeDirectory(path.join(folder, prefix + 'Ij56Kl'), old, { [file]: 512, 'notes.txt': 10 })
    const kept = [
      makeDirectory(path.join(folder, prefix + 'Ef34Gh'), 60_000, { [file]: 512 }),
      makeDirectory(path.join(folder, prefix + 'Ab12Cd-copy'), old),
      makeDirectory(path.join(folder, prefix + 'Qr90St'), old, { [file + '/notes.txt']: 10 }),
      makeDirectory(path.join(folder, prefix + 'Uv12Wx'), old, { 'other.zip': 10 }),
      makeDirectory('temp/deepseek-desktop-Ab12Cd', old),
      makeDirectory('cache/xingmang-deepseek-desktop-Ab12Cd', old),
      makeDirectory('temp/.xingmang-deepseek-Ab12Cd', old),
    ]

    await expect(measureInstallLeftovers(locations)).resolves.toBe(2048)
    await expect(sweepInstallLeftovers(locations)).resolves.toEqual({ removed: 2, freedBytes: 2048, failed: 0 })
    expect(fs.existsSync(leftover)).toBe(false)
    expect(fs.existsSync(empty)).toBe(false)
    for (const directory of kept) expect(fs.existsSync(directory)).toBe(true)
    expect(fs.readdirSync(mixed).sort()).toEqual([file, 'notes.txt'])
  })

  it('preserves linked DeepSeek downloads and directories even during a manual clean', async () => {
    const locations = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    })
    const target = makeDirectory('customer', old, { 'deepseek-harness.exe': 2048 })
    const link = path.join(root, 'xingmang-deepseek-desktop-Ab12Cd')
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    const folder = makeDirectory('xingmang-deepseek-desktop-Ef34Gh', old)
    const hardLink = path.join(folder, 'deepseek-harness.exe')
    fs.linkSync(path.join(target, 'deepseek-harness.exe'), hardLink)

    await expect(sweepInstallLeftovers(locations, { minimumAgeMs: 0 })).resolves.toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.lstatSync(hardLink).nlink).toBe(2)
  })

  it('applies the same ownership check inside a temporary Mac installer cache', async () => {
    const locations = buildInstallLeftoverLocations({
      platform: 'darwin', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    }).filter(location => location.directory === root)
    const options = { now: Date.now() + old }
    const file = 'deepseek-harness.zip'
    const own = await leaveDownload('InstallerCache-Ab12Cd/deepseek-desktop-Ef34Gh', file)
    const other = makeDirectory('InstallerCache-Ij56Kl/deepseek-desktop-Mn78Op', old, { [file]: 123 })
    expect(await measureInstallLeftovers(locations, options)).toBe(2048)
    expect(await sweepInstallLeftovers(locations, options)).toEqual({ removed: 1, freedBytes: 2048, failed: 0 })
    expect(fs.existsSync(own)).toBe(false)
    expect(fs.statSync(path.join(other, file)).size).toBe(123)
  })

  it.each(['extra', 'receipt', 'package link', 'receipt link'])('does not sweep a claimed download after a change to its contents: %s', async change => {
    const locations = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    })
    const directory = await leaveDownload('xingmang-deepseek-desktop-Ab12Cd', 'deepseek-harness.exe')
    const file = path.join(directory, 'deepseek-harness.exe')
    const receipt = path.join(directory, 'xingmang-download.v1')
    if (change === 'extra') fs.writeFileSync(path.join(directory, 'notes.txt'), 'keep')
    if (change === 'receipt') fs.writeFileSync(receipt, 'invalid')
    if (change.endsWith('link')) fs.linkSync(change === 'package link' ? file : receipt, path.join(root, 'keep'))
    const options = { minimumAgeMs: 0 }
    expect(await measureInstallLeftovers(locations, options)).toBe(0)
    expect(await sweepInstallLeftovers(locations, options)).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    expect(fs.statSync(file).size).toBe(2048)
    expect(fs.existsSync(receipt)).toBe(true)
  })

  it('does not remove a replacement directory after unlinking a DeepSeek download', async () => {
    const locations = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'same-user', temporaryDirectory: root, trustedCacheRoot: null,
    })
    const directory = await leaveDownload('xingmang-deepseek-desktop-Ab12Cd', 'deepseek-harness.exe')
    const when = new Date(Date.now() - old)
    fs.utimesSync(directory, when, when)
    const unlink = fs.promises.unlink
    const hook = vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async file => {
      await unlink(file)
      fs.renameSync(directory, path.join(root, 'original'))
      fs.mkdirSync(directory)
    })
    try {
      await expect(sweepInstallLeftovers(locations)).resolves.toEqual({ removed: 0, freedBytes: 0, failed: 1 })
      expect(fs.existsSync(directory)).toBe(true)
    } finally {
      hook.mockRestore()
    }
  })

  it('ignores DeepSeek prefixes outside the supported platform and root with random suffixes', () => {
    const [elevated] = buildInstallLeftoverLocations({
      platform: 'win32', windowsExecutionMode: 'trusted-only', temporaryDirectory: 'temp', trustedCacheRoot: 'cache',
    })
    for (const platform of ['linux', 'darwin'] as const) {
      const [temp, cache] = buildInstallLeftoverLocations({
        platform, windowsExecutionMode: 'same-user', temporaryDirectory: 'temp', trustedCacheRoot: 'cache',
      })
      fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9]{6}$/), suffix => {
        expect(isInstallLeftoverName('xingmang-deepseek-desktop-' + suffix, temp.prefixes)).toBe(false)
        expect(isInstallLeftoverName('deepseek-desktop-' + suffix, elevated.prefixes)).toBe(false)
        if (platform === 'linux') expect(isInstallLeftoverName('deepseek-desktop-' + suffix, cache.prefixes)).toBe(false)
      }))
    }
  })

  it('removes old leftovers and reports their size', async () => {
    const leftover = makeDirectory('xingmang-npm-transaction-Ab12Cd', old, { 'attempt-0/cache/blob': 4096, 'pkg.tgz': 1024 })
    const result = await sweepInstallLeftovers([{ directory: root, prefixes: userTemporaryLeftoverPrefixes }])
    expect(fs.existsSync(leftover)).toBe(false)
    expect(result).toEqual({ removed: 1, freedBytes: 5120, failed: 0 })
  })

  it('keeps recent directories that an install may still be using', async () => {
    const recent = makeDirectory('xingmang-npm-transaction-Ab12Cd', 60_000, { file: 10 })
    const result = await sweepInstallLeftovers([{ directory: root, prefixes: userTemporaryLeftoverPrefixes }])
    expect(fs.existsSync(recent)).toBe(true)
    expect(result.removed).toBe(0)
  })

  it('never touches directories it did not create', async () => {
    const own = makeDirectory('xingmang-projects-Ab12Cd', old, { 'notes.txt': 10 })
    const other = makeDirectory('customer-files', old, { 'a.txt': 10 })
    const plainFile = path.join(root, 'xingmang-node-runtime-Qw12Er')
    fs.writeFileSync(plainFile, 'x')
    const when = new Date(Date.now() - old)
    fs.utimesSync(plainFile, when, when)
    const result = await sweepInstallLeftovers([{ directory: root, prefixes: userTemporaryLeftoverPrefixes }])
    expect(fs.existsSync(own)).toBe(true)
    expect(fs.existsSync(other)).toBe(true)
    expect(fs.existsSync(plainFile)).toBe(true)
    expect(result.removed).toBe(0)
  })

  it.runIf(process.platform !== 'win32')('does not follow a leftover-named link to somewhere else', async () => {
    const target = makeDirectory('customer-folder', old, { 'keep.txt': 10 })
    const link = path.join(root, 'xingmang-git-runtime-Zx12Cv')
    fs.symlinkSync(target, link, 'dir')
    const result = await sweepInstallLeftovers([{ directory: root, prefixes: userTemporaryLeftoverPrefixes }])
    expect(fs.existsSync(path.join(target, 'keep.txt'))).toBe(true)
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(result.removed).toBe(0)
  })

  it.runIf(process.platform !== 'win32')('removes links inside a leftover without deleting what they point at', async () => {
    const target = makeDirectory('customer-folder', old, { 'keep.txt': 10 })
    const leftover = makeDirectory('xingmang-grok-binary-Zx12Cv', old)
    fs.symlinkSync(target, path.join(leftover, 'inner-link'), 'dir')
    const when = new Date(Date.now() - old)
    fs.utimesSync(leftover, when, when)
    const result = await sweepInstallLeftovers([{ directory: root, prefixes: userTemporaryLeftoverPrefixes }])
    expect(fs.existsSync(leftover)).toBe(false)
    expect(fs.existsSync(path.join(target, 'keep.txt'))).toBe(true)
    expect(result.removed).toBe(1)
  })

  it('skips a missing location without failing', async () => {
    const result = await sweepInstallLeftovers([{ directory: path.join(root, 'missing'), prefixes: userTemporaryLeftoverPrefixes }])
    expect(result).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
  })
})

describe('sweeping the managed npm cache', () => {
  function managedNpmCache(): InstallLeftoverLocation {
    return {
      directory: root,
      prefixes: managedNpmTransactionLeftoverPrefixes,
      preserveIfContains: managedNpmTransactionPreservedEntries,
    }
  }

  it('keeps old transactions the next install still needs to recover from', async () => {
    // Cut short before the new version passed its check: previous-prefix may be the only copy of the CLIs.
    const unverified = makeDirectory('npm-transaction-Ab12Cd', old, { 'previous-prefix/lib/cli.js': 100 })
    // The recovery itself stopped halfway: the active copy already moved aside, the old one not yet back.
    const recoveryStopped = makeDirectory('npm-transaction-Ef34Gh', old, {
      'previous-prefix/lib/cli.js': 100,
      'interrupted-prefix/lib/cli.js': 100,
    })

    const result = await sweepInstallLeftovers([managedNpmCache()])

    expect(fs.readFileSync(path.join(unverified, 'previous-prefix', 'lib', 'cli.js')).length).toBe(100)
    expect(fs.readFileSync(path.join(recoveryStopped, 'previous-prefix', 'lib', 'cli.js')).length).toBe(100)
    expect(fs.readFileSync(path.join(recoveryStopped, 'interrupted-prefix', 'lib', 'cli.js')).length).toBe(100)
    expect(result).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
  })

  it('removes old transactions once their update was verified, rolled back or never got that far', async () => {
    const verified = makeDirectory('npm-transaction-Ab12Cd', old, { 'superseded-prefix/lib/cli.js': 100, 'attempt-0/cache/blob': 200 })
    const halfDownloaded = makeDirectory('npm-transaction-Ef34Gh', old, { 'attempt-0/cache/blob': 300 })
    // The recovery finished but its own cleanup did not: nothing restores from interrupted-prefix.
    const rolledBack = makeDirectory('npm-transaction-Mn78Op', old, { 'interrupted-prefix/lib/cli.js': 100 })
    const recent = makeDirectory('npm-transaction-Ij56Kl', 60_000, { 'superseded-prefix/lib/cli.js': 100 })
    const npmOwnCache = makeDirectory('_cacache', old, { 'index-v5/blob': 10 })

    const result = await sweepInstallLeftovers([managedNpmCache()])

    expect(fs.existsSync(verified)).toBe(false)
    expect(fs.existsSync(halfDownloaded)).toBe(false)
    expect(fs.existsSync(rolledBack)).toBe(false)
    expect(fs.existsSync(recent)).toBe(true)
    expect(fs.existsSync(npmOwnCache)).toBe(true)
    expect(result).toEqual({ removed: 3, freedBytes: 700, failed: 0 })
  })
})

describe('measuring what a manual clean would free', () => {
  it('adds up exactly the leftovers a sweep with the same age would remove', async () => {
    makeDirectory('xingmang-npm-transaction-Ab12Cd', old, { 'attempt-0/cache/blob': 4096, 'pkg.tgz': 1024 })
    makeDirectory('xingmang-node-runtime-Qw12Er', 60_000, { 'node.zip': 2048 })
    makeDirectory('customer-files', old, { 'a.txt': 10 })
    const locations = [{ directory: root, prefixes: userTemporaryLeftoverPrefixes }]

    await expect(measureInstallLeftovers(locations)).resolves.toBe(5120)
    await expect(measureInstallLeftovers(locations, { minimumAgeMs: 0 })).resolves.toBe(7168)
    // Measuring removes nothing.
    expect(fs.readdirSync(root).sort()).toEqual(['customer-files', 'xingmang-node-runtime-Qw12Er', 'xingmang-npm-transaction-Ab12Cd'])

    await expect(sweepInstallLeftovers(locations, { minimumAgeMs: 0 })).resolves.toEqual({ removed: 2, freedBytes: 7168, failed: 0 })
    expect(fs.readdirSync(root)).toEqual(['customer-files'])
  })

  it('still keeps a transaction the next install needs to recover from', async () => {
    makeDirectory('npm-transaction-Ab12Cd', 0, { 'previous-prefix/lib/cli.js': 100 })
    const location = { directory: root, prefixes: managedNpmTransactionLeftoverPrefixes, preserveIfContains: managedNpmTransactionPreservedEntries }

    await expect(measureInstallLeftovers([location], { minimumAgeMs: 0 })).resolves.toBe(0)
    await expect(sweepInstallLeftovers([location], { minimumAgeMs: 0 })).resolves.toEqual({ removed: 0, freedBytes: 0, failed: 0 })
  })

  it('only waits the six hours on a manual clean when Windows runs as administrator', () => {
    expect(manualInstallLeftoverMinimumAgeMs('win32', 'trusted-only')).toBe(installLeftoverMinimumAgeMs)
    expect(manualInstallLeftoverMinimumAgeMs('win32', 'same-user')).toBe(0)
    expect(manualInstallLeftoverMinimumAgeMs('darwin', 'same-user')).toBe(0)
    expect(manualInstallLeftoverMinimumAgeMs('linux', 'same-user')).toBe(0)
  })
})
