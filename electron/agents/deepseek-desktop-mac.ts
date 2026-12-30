import fs from 'node:fs'
import path from 'node:path'
import { runCommand, trustedCommandEnvironment } from '../command-runner'
import { isDarwinForeignWritablePath } from '../darwin-path-trust'
import { deepSeekStagingPrefix, deepSeekUnpackDirectory } from '../install-leftovers'
import {
  extractMacosDesktopArchive,
  resolveApplicationsDirectory,
  verifyMacosDesktopBundle,
  type MacosDesktopAppProcess,
} from '../macos-desktop-app-installer'
import { parseMacosBundleProcesses } from '../macos-desktop-app-update'
import { isMacosDesktopSystemTooOld } from '../macos-desktop-install-failure'
import { removeTree } from '../remove-tree'
import { assertNoReparseComponents, assertSafeDataFile, createUnchangedFileCheck, localPathPresentSync } from '../safe-local-data'

const identity = { name: 'DeepSeek 桌面版', bundleIdentifier: 'com.deepseek.dsh', teamIdentifier: 'NAN929V4UM' }
const program = 'DeepSeek Harness'
const bundleName = `${program}.app`
const unsafeLocation = '无法确认 DeepSeek 桌面版的位置，请在「应用程序」中检查后重试。'
const changed = 'DeepSeek 桌面版的文件已改变，请重新检测。'
const cannotInstall = '无法将 DeepSeek 桌面版放入「应用程序」，请检查文件夹权限和磁盘空间后重试。'

export interface DeepSeekMacOptions {
  userHome: string
  version?: string
  signal: AbortSignal
  assertCurrent(): void
  beforeChange(): Promise<void>
  systemApplicationsDirectory?: string
  runCommand?: typeof runCommand
  trashItem?(bundle: string): Promise<void>
}

function assertCurrent(options: DeepSeekMacOptions): void {
  options.signal.throwIfAborted()
  options.assertCurrent()
}

function standardBundles(options: DeepSeekMacOptions): string[] {
  if (!path.isAbsolute(options.userHome) || isDarwinForeignWritablePath(options.userHome)) throw new Error(unsafeLocation)
  return [
    path.posix.join(options.systemApplicationsDirectory ?? '/Applications', bundleName),
    path.posix.join(options.userHome, 'Applications', bundleName),
  ]
}

function assertVacant(bundles: string[]): void {
  for (const bundle of bundles) {
    assertNoReparseComponents(path.posix.dirname(bundle), identity.name)
    if (localPathPresentSync(bundle)) throw new Error('「应用程序」中已有 DeepSeek Harness，请重新检测，已有文件不会被替换。')
  }
}

function createRunner(options: DeepSeekMacOptions) {
  const env = trustedCommandEnvironment({ HOME: options.userHome }, undefined, 'darwin')
  return async ({ executable, argv, timeoutMs }: MacosDesktopAppProcess) => {
    assertCurrent(options)
    const result = await (options.runCommand ?? runCommand)({ executable, argv }, {
      env, trustedOnly: false, timeoutMs, signal: options.signal, maxOutputBytes: 4 * 1024 * 1024,
    })
    assertCurrent(options)
    return result
  }
}

function captureDirectory(directory: string): () => boolean {
  const original = fs.lstatSync(directory, { bigint: true })
  return () => {
    try {
      assertNoReparseComponents(directory, identity.name)
      const current = fs.lstatSync(directory, { bigint: true })
      return current.isDirectory() && original.dev === current.dev && original.ino === current.ino
    } catch {
      return false
    }
  }
}

// Verify the files themselves before letting plutil read them, then pin their identities
// across the asynchronous signature, process and account checks. A path alone can go stale.
function captureBundle(bundle: string): () => void {
  const info = path.posix.join(bundle, 'Contents', 'Info.plist')
  const executable = path.posix.join(bundle, 'Contents', 'MacOS', program)
  const sameInfo = createUnchangedFileCheck(info, identity.name)
  const sameExecutable = createUnchangedFileCheck(executable, identity.name)
  const sameDirectory = captureDirectory(bundle)
  function check() {
    if (!sameDirectory() || !sameInfo() || !sameExecutable() || isDarwinForeignWritablePath(info) || isDarwinForeignWritablePath(executable)) {
      throw new Error(changed)
    }
    try {
      fs.accessSync(executable, fs.constants.X_OK)
    } catch {
      throw new Error(changed)
    }
  }
  check()
  return check
}

async function verifyBundle(bundle: string, options: DeepSeekMacOptions, installing: boolean): Promise<() => void> {
  const run = createRunner(options)
  try {
    const check = captureBundle(bundle)
    const readSystem = async () => (await run({ executable: '/usr/bin/sw_vers', argv: ['-productVersion'], timeoutMs: 30_000 })).stdout
    const info = await verifyMacosDesktopBundle(identity, bundle, run, installing ? readSystem : undefined)
    if (info.CFBundleExecutable !== program) throw new Error(changed)
    const version = installing && options.version
    if (version && info.CFBundleShortVersionString !== version && info.CFBundleShortVersionString !== version.replace(/-rc\.\d+$/, '')) {
      throw new Error(changed)
    }
    return check
  } catch (error) {
    assertCurrent(options)
    if (error instanceof Error && isMacosDesktopSystemTooOld(error.message)) throw error
    throw new Error('未能核实 DeepSeek 桌面版的应用信息、签名或公证，请重新检测。')
  }
}

async function assertStopped(options: DeepSeekMacOptions, bundles: string[]): Promise<void> {
  let processes: string
  try {
    processes = (await createRunner(options)({ executable: '/bin/ps', argv: ['-axo', 'pid=,uid=,comm='], timeoutMs: 10_000 })).stdout
    if (!/^\s*\d+\s+\d+\s+\//m.test(processes)) throw new Error()
  } catch {
    assertCurrent(options)
    throw new Error('未能确认 DeepSeek 桌面版是否还在运行，请稍后重试。')
  }
  if (bundles.some(bundle => parseMacosBundleProcesses(processes, bundle).length > 0)) {
    throw new Error('DeepSeek 桌面版还在运行，请先退出再重试。')
  }
}

async function beforeChange(options: DeepSeekMacOptions, bundles: string[]): Promise<void> {
  await assertStopped(options, bundles)
  await options.beforeChange()
  // 复核账号和安装状态期间，客户可能自己从程序坞打开了应用。
  await assertStopped(options, bundles)
}

async function prepareStaging(options: DeepSeekMacOptions) {
  try {
    const directory = await resolveApplicationsDirectory(options.userHome, options.systemApplicationsDirectory ?? '/Applications')
    assertNoReparseComponents(directory, identity.name)
    if (isDarwinForeignWritablePath(directory)) throw new Error(unsafeLocation)
    // A private sibling keeps the final rename on one volume even when HOME is elsewhere.
    const staging = await fs.promises.mkdtemp(path.posix.join(directory, deepSeekStagingPrefix))
    return { directory, staging, sameStaging: captureDirectory(staging) }
  } catch {
    throw new Error(cannotInstall)
  }
}

/** 下载端已核对官方清单的大小和 SHA-512，并负责在本次调用结束后清理压缩包。 */
export async function installDeepSeekMac(file: string, options: DeepSeekMacOptions): Promise<void> {
  assertCurrent(options)
  const bundles = standardBundles(options)
  assertVacant(bundles)
  if (!path.isAbsolute(file) || !assertSafeDataFile(file, identity.name)) throw new Error(unsafeLocation)
  const { directory, staging, sameStaging } = await prepareStaging(options)
  try {
    let bundle: string
    try {
      if (!sameStaging()) throw new Error(changed)
      const unpack = deepSeekUnpackDirectory(staging)
      await fs.promises.mkdir(unpack, { mode: 0o700 })
      const sameUnpack = captureDirectory(unpack)
      await extractMacosDesktopArchive('zip', file, unpack, createRunner(options))
      const entries = await fs.promises.readdir(unpack)
      if (!sameStaging() || !sameUnpack() || entries.length !== 1 || entries[0] !== bundleName) throw new Error(changed)
      bundle = path.posix.join(unpack, bundleName)
    } catch {
      assertCurrent(options)
      throw new Error('无法解压并确认 DeepSeek 桌面版安装包的内容，请重新安装。')
    }
    const check = await verifyBundle(bundle, options, true)
    await beforeChange(options, bundles)
    check()
    assertVacant(bundles)
    assertCurrent(options)
    try {
      await fs.promises.rename(bundle, path.posix.join(directory, bundleName))
    } catch {
      throw new Error(cannotInstall)
    }
  } finally {
    if (sameStaging()) await removeTree(staging).catch(() => undefined)
  }
}

export async function uninstallDeepSeekMac(bundle: string, options: DeepSeekMacOptions): Promise<void> {
  assertCurrent(options)
  const bundles = standardBundles(options)
  if (!bundles.includes(bundle)) throw new Error(unsafeLocation)
  const check = await verifyBundle(bundle, options, false)
  const trash = options.trashItem ? { trashItem: options.trashItem } : (await import('electron')).shell
  await beforeChange(options, bundles)
  check()
  assertCurrent(options)
  try {
    await trash.trashItem(bundle)
  } catch {
    throw new Error('没能把 DeepSeek 桌面版移到废纸篓，请在「应用程序」中手动移除。')
  }
}
