import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BACKGROUND_RELAUNCH_WINDOW_MS,
  LAUNCH_INSTALL_WINDOW_MS,
  buildAutoInstallNotice,
  canInstallUnattended,
  createPendingUpdateStore,
  decideLaunchInstall,
  decideQuitInstall,
  isBackgroundInstallFailed,
  isRelaunchAfterBackgroundInstall,
  memoizeUnattendedInstall,
  previousAutoInstallFailureMessage,
  resolveLaunchInstallMode,
  resolvePreviousAutoInstallFailure,
  shouldStillInstallAtLaunch,
  emptyPendingUpdateRecord,
  parsePendingUpdateRecord,
  quitInstallPrompt,
  resolveDownloadedVersionToRecord,
  resolveRecordToWriteAtLaunch,
  undoLaunchInstallAttempt,
  undoQuitInstallAttempt,
  type LaunchInstallInput,
  type LaunchInstallModeInput,
  type LaunchInstallRecheckInput,
} from './auto-update-install'
import { updateInstallLaunchTimeoutCode, type UpdateSnapshot } from './updater'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function snapshot(patch: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'downloaded',
    currentVersion: '0.2.11',
    availableVersion: '0.2.12',
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    development: false,
    ...patch,
  }
}

function input(patch: Partial<LaunchInstallInput> = {}): LaunchInstallInput {
  return {
    autoUpdate: true,
    snapshot: snapshot(),
    recordAtLaunch: { downloadedVersion: '0.2.12', attemptedVersion: null },
    elapsedSinceLaunchMs: 5_000,
    busy: false,
    working: false,
    ...patch,
  }
}

describe('decideLaunchInstall', () => {
  it('installs a version that was already downloaded before this launch', () => {
    expect(decideLaunchInstall(input())).toBe('0.2.12')
  })

  it('leaves a version downloaded during this session for the quit path', () => {
    expect(decideLaunchInstall(input({ recordAtLaunch: { ...emptyPendingUpdateRecord } }))).toBeNull()
    expect(decideLaunchInstall(input({ recordAtLaunch: { downloadedVersion: '0.2.11', attemptedVersion: null } }))).toBeNull()
  })

  it('tries each version at launch only once so a broken installer cannot loop', () => {
    expect(decideLaunchInstall(input({ recordAtLaunch: { downloadedVersion: '0.2.12', attemptedVersion: '0.2.12' } }))).toBeNull()
  })

  it('does not interrupt someone who is already using the app', () => {
    expect(decideLaunchInstall(input({ elapsedSinceLaunchMs: LAUNCH_INSTALL_WINDOW_MS + 1 }))).toBeNull()
    expect(decideLaunchInstall(input({ busy: true }))).toBeNull()
  })

  it('does not restart over a chat reply, a canvas run, a video being stitched or an open payment page', () => {
    // O07: those stop with the app and do not pick up again after the restart.
    expect(decideLaunchInstall(input({ working: true }))).toBeNull()
    expect(decideLaunchInstall(input({ working: false }))).toBe('0.2.12')
  })

  it('stays out of the way when auto-update is off or the package is not ready', () => {
    expect(decideLaunchInstall(input({ autoUpdate: false }))).toBeNull()
    expect(decideLaunchInstall(input({ snapshot: snapshot({ phase: 'downloading' }) }))).toBeNull()
    expect(decideLaunchInstall(input({ snapshot: snapshot({ error: { code: 'X', message: '安装失败' } }) }))).toBeNull()
    expect(decideLaunchInstall(input({ snapshot: snapshot({ development: true }) }))).toBeNull()
  })
})

describe('resolveLaunchInstallMode', () => {
  function modeInput(patch: Partial<LaunchInstallModeInput> = {}): LaunchInstallModeInput {
    return { platform: 'darwin', launchedAtLogin: true, windowShown: false, accelerationActive: false, unattended: true, ...patch }
  }

  it('keeps the announced install for a normal launch or once the window has been shown', () => {
    expect(resolveLaunchInstallMode(modeInput({ launchedAtLogin: false }))).toBe('notice')
    expect(resolveLaunchInstallMode(modeInput({ launchedAtLogin: false, accelerationActive: true, unattended: false }))).toBe('notice')
    expect(resolveLaunchInstallMode(modeInput({ windowShown: true }))).toBe('notice')
    expect(resolveLaunchInstallMode(modeInput({ windowShown: true, unattended: false }))).toBe('notice')
    expect(resolveLaunchInstallMode(modeInput({ platform: 'win32', launchedAtLogin: false, unattended: false }))).toBe('notice')
    expect(resolveLaunchInstallMode(modeInput({ platform: 'win32', windowShown: true, unattended: false }))).toBe('notice')
  })

  it('installs in the background after a login launch whose window was never opened', () => {
    expect(resolveLaunchInstallMode(modeInput())).toBe('background')
  })

  it('leaves the version for the quit when installing would pop up a prompt or cut off acceleration', () => {
    expect(resolveLaunchInstallMode(modeInput({ unattended: false }))).toBe('skip')
    expect(resolveLaunchInstallMode(modeInput({ accelerationActive: true }))).toBe('skip')
    expect(resolveLaunchInstallMode(modeInput({ platform: 'linux', unattended: false }))).toBe('skip')
  })

  it('waits on Windows for the first time the window is opened, since every install asks for permission there', () => {
    expect(resolveLaunchInstallMode(modeInput({ platform: 'win32', unattended: false }))).toBe('window')
    expect(resolveLaunchInstallMode(modeInput({ platform: 'win32', unattended: false, accelerationActive: true }))).toBe('window')
  })
})

describe('shouldStillInstallAtLaunch', () => {
  function recheck(patch: Partial<LaunchInstallRecheckInput> = {}): LaunchInstallRecheckInput {
    return { version: '0.2.12', autoUpdate: true, snapshot: snapshot(), busy: false, working: false, mode: 'notice', windowShown: false, accelerationActive: false, ...patch }
  }

  it('goes ahead when nothing changed while the notice was up', () => {
    expect(shouldStillInstallAtLaunch(recheck())).toBe(true)
    expect(shouldStillInstallAtLaunch(recheck({ windowShown: true, accelerationActive: true }))).toBe(true)
  })

  it('backs off when auto-update was turned off, a tool install started or the version is no longer installable', () => {
    for (const mode of ['notice', 'background', 'window'] as const) {
      expect(shouldStillInstallAtLaunch(recheck({ mode, autoUpdate: false }))).toBe(false)
      expect(shouldStillInstallAtLaunch(recheck({ mode, busy: true }))).toBe(false)
      expect(shouldStillInstallAtLaunch(recheck({ mode, snapshot: snapshot({ availableVersion: '0.2.13' }) }))).toBe(false)
      expect(shouldStillInstallAtLaunch(recheck({ mode, snapshot: snapshot({ phase: 'available' }) }))).toBe(false)
    }
  })

  it('backs off when a chat, canvas, video stitch or payment started while the notice was up', () => {
    for (const mode of ['notice', 'background', 'window'] as const) {
      expect(shouldStillInstallAtLaunch(recheck({ mode, windowShown: mode === 'window', working: true }))).toBe(false)
      expect(shouldStillInstallAtLaunch(recheck({ mode, windowShown: mode === 'window', working: false }))).toBe(true)
    }
  })

  it('backs off a background install once the window was opened or acceleration was turned on', () => {
    expect(shouldStillInstallAtLaunch(recheck({ mode: 'background' }))).toBe(true)
    expect(shouldStillInstallAtLaunch(recheck({ mode: 'background', windowShown: true }))).toBe(false)
    expect(shouldStillInstallAtLaunch(recheck({ mode: 'background', accelerationActive: true }))).toBe(false)
  })

  it('installs on the first window open unless acceleration is connected by then', () => {
    expect(shouldStillInstallAtLaunch(recheck({ mode: 'window', windowShown: true }))).toBe(true)
    expect(shouldStillInstallAtLaunch(recheck({ mode: 'window', windowShown: true, accelerationActive: true }))).toBe(false)
  })
})

describe('isBackgroundInstallFailed', () => {
  const record = { ...emptyPendingUpdateRecord, backgroundInstall: { version: '0.2.12', startedAt: 1_760_000_000_000 } }
  const failed = snapshot({ error: { code: 'UPDATE_INSTALL_FAILED', message: '新版本没装上' }, failedStep: 'install' })

  it('flags a background install that failed while the app kept running', () => {
    expect(isBackgroundInstallFailed(record, failed)).toBe(true)
  })

  it('keeps the record while the installer may still relaunch the app, or when there is nothing to take back', () => {
    expect(isBackgroundInstallFailed(record, snapshot({ error: { code: updateInstallLaunchTimeoutCode, message: '新版本没装上' }, failedStep: 'install' }))).toBe(false)
    expect(isBackgroundInstallFailed(record, snapshot())).toBe(false)
    expect(isBackgroundInstallFailed(record, snapshot({ error: { code: 'UPDATE_DOWNLOAD_FAILED', message: '下载失败' }, failedStep: 'download' }))).toBe(false)
    expect(isBackgroundInstallFailed({ ...record, backgroundInstall: null }, failed)).toBe(false)
  })
})

describe('canInstallUnattended', () => {
  const bundle = '/Applications/星芒AI管理工具.app'
  function sameRealPath(target: string): string {
    return target
  }
  function writable(...targets: string[]): (target: string) => boolean {
    return (target) => targets.includes(target)
  }

  it('never counts on an unattended install on Windows or through the system installer', () => {
    expect(canInstallUnattended({ platform: 'win32', bundlePath: bundle, canWrite: () => true, realPath: sameRealPath })).toBe(false)
    expect(canInstallUnattended({ platform: 'linux', bundlePath: bundle, canWrite: () => true, realPath: sameRealPath })).toBe(false)
    expect(canInstallUnattended({ platform: 'darwin', installMethod: 'system-installer', bundlePath: bundle, canWrite: () => true, realPath: sameRealPath })).toBe(false)
  })

  it('needs the resolved bundle and its folder writable on macOS, as Squirrel.Mac checks before asking for a password', () => {
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: bundle, canWrite: writable(bundle, '/Applications'), realPath: sameRealPath })).toBe(true)
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: bundle, canWrite: writable(bundle), realPath: sameRealPath })).toBe(false)
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: bundle, canWrite: writable('/Applications'), realPath: sameRealPath })).toBe(false)
    const linked = '/Users/alex/Apps/星芒AI管理工具.app'
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: bundle, canWrite: writable(bundle, '/Applications'), realPath: () => linked })).toBe(false)
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: bundle, canWrite: writable(linked, '/Users/alex/Apps'), realPath: () => linked })).toBe(true)
  })

  it('assumes a prompt when the bundle is unknown or cannot be inspected', () => {
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: null, canWrite: () => true, realPath: sameRealPath })).toBe(false)
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: bundle, canWrite: () => true, realPath: () => { throw new Error('ENOENT') } })).toBe(false)
  })

  it('checks the real folders for the current user by default', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-unattended-install-'))
    directories.push(directory)
    const app = path.join(directory, '星芒AI管理工具.app')
    fs.mkdirSync(app)
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: app })).toBe(true)
    expect(canInstallUnattended({ platform: 'darwin', bundlePath: path.join(directory, 'missing.app') })).toBe(false)
  })

  // root writes through any mode bits, and Windows ignores them on folders.
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('assumes a prompt when the current user cannot write the folder holding the bundle', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-unattended-install-'))
    directories.push(directory)
    const app = path.join(directory, '星芒AI管理工具.app')
    fs.mkdirSync(app)
    fs.chmodSync(directory, 0o555)
    try {
      expect(canInstallUnattended({ platform: 'darwin', bundlePath: app })).toBe(false)
    } finally {
      fs.chmodSync(directory, 0o755)
    }
  })
})

describe('memoizeUnattendedInstall', () => {
  it('computes once per install method and again after the memo expires', () => {
    let clock = 1_760_000_000_000
    const seen: Array<string | null | undefined> = []
    const unattended = memoizeUnattendedInstall((installMethod) => {
      seen.push(installMethod)
      return installMethod !== 'system-installer'
    }, { now: () => clock, ttlMs: 60_000 })

    expect(unattended('manual')).toBe(true)
    clock += 2_000
    expect(unattended('manual')).toBe(true)
    clock += 2_000
    expect(unattended('manual')).toBe(true)
    expect(seen).toEqual(['manual'])

    // 装法是下载完才知道的：换了就重算，不等满一分钟。
    expect(unattended('system-installer')).toBe(false)
    expect(seen).toEqual(['manual', 'system-installer'])

    clock += 60_000
    expect(unattended('system-installer')).toBe(false)
    expect(seen).toEqual(['manual', 'system-installer', 'system-installer'])
  })

  it('does not remember an answer across different install methods', () => {
    const seen: Array<string | null | undefined> = []
    const unattended = memoizeUnattendedInstall((installMethod) => {
      seen.push(installMethod)
      return installMethod === 'manual'
    }, { now: () => 0 })

    expect(unattended(null)).toBe(false)
    expect(unattended('manual')).toBe(true)
    expect(unattended(null)).toBe(false)
    expect(seen).toEqual([null, 'manual', null])
  })
})

describe('isRelaunchAfterBackgroundInstall', () => {
  const startedAt = 1_760_000_000_000
  const record = { ...emptyPendingUpdateRecord, downloadedVersion: '0.2.12', attemptedVersion: '0.2.12', backgroundInstall: { version: '0.2.12', startedAt } }

  it('recognises the relaunch the installer starts after a background install, installed or not', () => {
    expect(isRelaunchAfterBackgroundInstall(record, startedAt + 40_000)).toBe(true)
    expect(isRelaunchAfterBackgroundInstall(record, startedAt + BACKGROUND_RELAUNCH_WINDOW_MS)).toBe(true)
  })

  it('opens the window as usual without a background install, for a much later start or after a clock jump', () => {
    expect(isRelaunchAfterBackgroundInstall({ ...record, backgroundInstall: null }, startedAt + 40_000)).toBe(false)
    expect(isRelaunchAfterBackgroundInstall(record, startedAt + BACKGROUND_RELAUNCH_WINDOW_MS + 1)).toBe(false)
    expect(isRelaunchAfterBackgroundInstall(record, startedAt - 1)).toBe(false)
  })
})

describe('resolveDownloadedVersionToRecord', () => {
  it('records a freshly downloaded version once', () => {
    expect(resolveDownloadedVersionToRecord(snapshot(), { ...emptyPendingUpdateRecord })).toBe('0.2.12')
    expect(resolveDownloadedVersionToRecord(snapshot(), { downloadedVersion: '0.2.12', attemptedVersion: null })).toBeNull()
    expect(resolveDownloadedVersionToRecord(snapshot({ phase: 'available' }), { ...emptyPendingUpdateRecord })).toBeNull()
  })
})

describe('resolveRecordToWriteAtLaunch', () => {
  const backgroundInstall = { version: '0.2.12', startedAt: 1_760_000_000_000 }

  it('forgets the version that is now running, so rolling back does not report it as a failed install', () => {
    const installedOnQuit = { downloadedVersion: '0.2.12', attemptedVersion: null, quitAttemptedVersion: '0.2.12', backgroundInstall: null }
    const settled = resolveRecordToWriteAtLaunch(installedOnQuit, '0.2.12')
    expect(settled).toEqual(emptyPendingUpdateRecord)
    // Back on 0.2.11 the same version is downloaded again: no failure message,
    // and the next quit installs it the way auto-update does for any new version.
    const afterRollback = settled ?? installedOnQuit
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', afterRollback)).toBeNull()
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record: afterRollback })).toBe('install')
    expect(decideLaunchInstall(input({ recordAtLaunch: afterRollback }))).toBeNull()
    // Forgetting only the attempt would put a still-cached package straight back
    // at the first launch after rolling back.
    expect(decideLaunchInstall(input({ recordAtLaunch: { ...installedOnQuit, quitAttemptedVersion: null } }))).toBe('0.2.12')
    // Kept as it was, the old version took it for a failed install and stopped installing it.
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', installedOnQuit)).toBe('0.2.12')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record: installedOnQuit })).toBe('ask')
  })

  it('also forgets a version installed at launch, along with the one-shot background install', () => {
    expect(resolveRecordToWriteAtLaunch({ downloadedVersion: '0.2.12', attemptedVersion: '0.2.12', backgroundInstall }, '0.2.12')).toEqual(emptyPendingUpdateRecord)
    expect(resolveRecordToWriteAtLaunch({ downloadedVersion: '0.2.12', attemptedVersion: '0.2.12' }, '0.2.12')).toEqual(emptyPendingUpdateRecord)
  })

  it('keeps a newer version that did not install, so the failure is still reported once', () => {
    const failed = { downloadedVersion: '0.2.12', attemptedVersion: '0.2.12', quitAttemptedVersion: '0.2.12', backgroundInstall: null }
    expect(resolveRecordToWriteAtLaunch(failed, '0.2.11')).toBeNull()
    expect(resolveRecordToWriteAtLaunch({ ...failed, backgroundInstall }, '0.2.11')).toEqual(failed)
  })

  it('keeps an older version a withdrawn release failed to go back to, so the consent window does not return on every quit', () => {
    const failedGoingBack = { downloadedVersion: '0.2.11', attemptedVersion: null, quitAttemptedVersion: '0.2.11', backgroundInstall: null }
    expect(resolveRecordToWriteAtLaunch(failedGoingBack, '0.2.12')).toBeNull()
    expect(resolvePreviousAutoInstallFailure('0.2.11', '0.2.12', failedGoingBack)).toBe('0.2.11')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.11', record: failedGoingBack })).toBe('ask')
  })

  it('leaves a record with nothing to clear alone', () => {
    expect(resolveRecordToWriteAtLaunch({ ...emptyPendingUpdateRecord }, '0.2.12')).toBeNull()
    expect(resolveRecordToWriteAtLaunch({ downloadedVersion: '0.2.13', attemptedVersion: null }, '0.2.12')).toBeNull()
  })
})

describe('pending update store', () => {
  function storePath(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-pending-update-'))
    directories.push(directory)
    return path.join(directory, 'pending-update.json')
  }

  it('round-trips the record and reads a missing file as empty', async () => {
    const filePath = storePath()
    const store = createPendingUpdateStore({ filePath })
    expect(store.read()).toEqual(emptyPendingUpdateRecord)
    await store.write({ downloadedVersion: '0.2.12', attemptedVersion: '0.2.12' })
    expect(store.read()).toEqual({ downloadedVersion: '0.2.12', attemptedVersion: '0.2.12', quitAttemptedVersion: null, backgroundInstall: null })
    await store.write({ downloadedVersion: '0.2.12', attemptedVersion: null, quitAttemptedVersion: '0.2.12' })
    expect(store.read()).toEqual({ downloadedVersion: '0.2.12', attemptedVersion: null, quitAttemptedVersion: '0.2.12', backgroundInstall: null })
    const backgroundInstall = { version: '0.2.12', startedAt: 1_760_000_000_000 }
    await store.write({ downloadedVersion: '0.2.12', attemptedVersion: '0.2.12', backgroundInstall })
    expect(store.read()).toEqual({ downloadedVersion: '0.2.12', attemptedVersion: '0.2.12', quitAttemptedVersion: null, backgroundInstall })
  })

  it('treats a damaged or foreign record as no record', () => {
    expect(parsePendingUpdateRecord('not json')).toEqual(emptyPendingUpdateRecord)
    expect(parsePendingUpdateRecord(JSON.stringify({ version: 2, downloadedVersion: '0.2.12' }))).toEqual(emptyPendingUpdateRecord)
    expect(parsePendingUpdateRecord(JSON.stringify({ version: 1, downloadedVersion: '../x', attemptedVersion: 3 })))
      .toEqual(emptyPendingUpdateRecord)
    for (const backgroundInstall of ['0.2.12', { version: '../x', startedAt: 1 }, { version: '0.2.12', startedAt: 0 }, { version: '0.2.12', startedAt: 1.5 }, { version: '0.2.12', startedAt: '1' }]) {
      expect(parsePendingUpdateRecord(JSON.stringify({ version: 1, downloadedVersion: '0.2.12', backgroundInstall })).backgroundInstall).toBeNull()
    }
  })

  it.each(['attemptedVersion', 'quitAttemptedVersion'] as const)('keeps %s invisible to a restart until dispatch', async (field) => {
    const filePath = storePath()
    const store = createPendingUpdateStore({ filePath })
    const version = '0.2.28'
    const original = { ...emptyPendingUpdateRecord, downloadedVersion: version, [field]: '0.2.25' }
    const next = { ...original, [field]: version }
    await store.write(original)
    const commit = await store.stageAttempt(next)
    const restart = () => createPendingUpdateStore({ filePath }).read()
    expect(restart()).toEqual(original)
    expect(resolvePreviousAutoInstallFailure(version, '0.2.27', restart())).toBeNull()
    commit()
    expect(restart()).toEqual(next)
    expect(resolvePreviousAutoInstallFailure(version, '0.2.27', restart())).toBe(version)
  })

  it('never publishes a stale attempt over a newer download', async () => {
    const filePath = storePath()
    const store = createPendingUpdateStore({ filePath })
    const commit = await store.stageAttempt({ downloadedVersion: '0.2.28', attemptedVersion: '0.2.28' })
    await store.write({ downloadedVersion: '1.0.0', attemptedVersion: null })
    expect(commit).toThrow()
    expect(store.read()).toMatchObject({ downloadedVersion: '1.0.0', attemptedVersion: null })
  })

  it('can show the window on restart without publishing the background attempt early', async () => {
    const filePath = storePath()
    const store = createPendingUpdateStore({ filePath })
    const version = '0.2.28'
    const original = { ...emptyPendingUpdateRecord, downloadedVersion: version, quitAttemptedVersion: '0.2.24' }
    await store.write(original)
    const commit = await store.stageAttempt({ ...original, attemptedVersion: version, backgroundInstall: { version, startedAt: 100 } })
    expect(store.read()).toEqual(original)
    commit({ showWindow: true })
    expect(store.read()).toEqual({ ...original, attemptedVersion: version })
    expect(() => commit()).toThrow()
  })

  it('checks the selected restart record and rejects either choice after a newer download', async () => {
    const filePath = storePath()
    const store = createPendingUpdateStore({ filePath })
    const version = '0.2.28'
    const commit = await store.stageAttempt({ downloadedVersion: version, attemptedVersion: version, backgroundInstall: { version, startedAt: 100 } })
    fs.writeFileSync(`${filePath}.staged-visible`, '{}')
    expect(() => commit({ showWindow: true })).toThrow()
    expect(store.read()).toEqual(emptyPendingUpdateRecord)
    await store.write({ downloadedVersion: '1.0.0', attemptedVersion: null })
    expect(() => commit()).toThrow()
    expect(store.read()).toMatchObject({ downloadedVersion: '1.0.0', attemptedVersion: null })
  })

  it('refuses a relative path', () => {
    expect(() => createPendingUpdateStore({ filePath: 'pending-update.json' })).toThrow()
  })
})

describe('quit-time auto install', () => {
  const record = { downloadedVersion: '0.2.12', attemptedVersion: null }

  it('installs on quit once per version, then goes back to asking', () => {
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record })).toBe('install')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record: { ...record, quitAttemptedVersion: '0.2.12' } })).toBe('ask')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.13', record: { ...record, quitAttemptedVersion: '0.2.12' } })).toBe('install')
  })

  it('asks when auto-update is off or the version is unreadable', () => {
    expect(decideQuitInstall({ autoUpdate: false, version: '0.2.12', record })).toBe('ask')
    expect(decideQuitInstall({ autoUpdate: true, version: null, record })).toBe('ask')
    expect(decideQuitInstall({ autoUpdate: true, version: '../x', record })).toBe('ask')
  })

  it('does not retry at launch a version already tried on quit', () => {
    expect(decideLaunchInstall(input({ recordAtLaunch: { ...record, quitAttemptedVersion: '0.2.12' } }))).toBeNull()
  })

  it('neither installs nor asks while the system shuts down, leaving the version for the next launch', () => {
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, systemShuttingDown: true })).toBe('later')
    expect(decideQuitInstall({ autoUpdate: false, version: '0.2.12', record, systemShuttingDown: true })).toBe('later')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record: { ...record, quitAttemptedVersion: '0.2.12' }, systemShuttingDown: true })).toBe('later')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, systemShuttingDown: false })).toBe('install')
    // Nothing was recorded on the way down, so the next launch installs it.
    expect(decideLaunchInstall(input({ recordAtLaunch: record }))).toBe('0.2.12')
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', record)).toBeNull()
  })

  it('takes back a quit attempt that a power-off cut short, so the next launch installs it', () => {
    const tried = { ...record, quitAttemptedVersion: '0.2.12' }
    const undone = undoQuitInstallAttempt(tried, { version: '0.2.12', previous: null })
    expect(undone).toEqual({ ...record, quitAttemptedVersion: null })
    expect(decideLaunchInstall(input({ recordAtLaunch: undone ?? tried }))).toBe('0.2.12')
    expect(undoQuitInstallAttempt({ ...record, quitAttemptedVersion: '0.2.12' }, { version: '0.2.12', previous: '0.2.11' })).toEqual({ ...record, quitAttemptedVersion: '0.2.11' })
  })

  it('leaves the record alone when this quit wrote nothing or it has changed since', () => {
    const tried = { ...record, quitAttemptedVersion: '0.2.12' }
    expect(undoQuitInstallAttempt(tried, null)).toBeNull()
    expect(undoQuitInstallAttempt(tried, { version: '0.2.13', previous: null })).toBeNull()
    expect(undoQuitInstallAttempt(record, { version: '0.2.12', previous: null })).toBeNull()
  })
})

describe('undoLaunchInstallAttempt', () => {
  const record = { ...emptyPendingUpdateRecord, downloadedVersion: '0.2.12' }

  it('takes back a launch attempt that backed off before installing, so it is neither a failure nor skipped next time', () => {
    const tried = { ...record, attemptedVersion: '0.2.12' }
    const undone = undoLaunchInstallAttempt(tried, { version: '0.2.12', previous: null })
    expect(undone).toEqual(record)
    // Left in place, the next launch would call it a failed install and stop installing it on its own.
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', tried)).toBe('0.2.12')
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', undone ?? tried)).toBeNull()
    expect(decideLaunchInstall(input({ recordAtLaunch: undone ?? tried }))).toBe('0.2.12')
    expect(undoLaunchInstallAttempt({ ...record, attemptedVersion: '0.2.12' }, { version: '0.2.12', previous: '0.2.11' })).toEqual({ ...record, attemptedVersion: '0.2.11' })
  })

  it('drops the background install written with it, so a later relaunch shows its window', () => {
    const tried = { ...record, attemptedVersion: '0.2.12', backgroundInstall: { version: '0.2.12', startedAt: 1_760_000_000_000 } }
    expect(undoLaunchInstallAttempt(tried, { version: '0.2.12', previous: null })).toEqual({ ...record, backgroundInstall: null })
  })

  it('leaves the record alone when this launch wrote nothing or it has changed since', () => {
    const tried = { ...record, attemptedVersion: '0.2.12' }
    expect(undoLaunchInstallAttempt(tried, null)).toBeNull()
    expect(undoLaunchInstallAttempt(tried, { version: '0.2.13', previous: null })).toBeNull()
    expect(undoLaunchInstallAttempt(record, { version: '0.2.12', previous: null })).toBeNull()
  })
})

describe('resolvePreviousAutoInstallFailure', () => {
  it('recognises a version that was auto-installed but is still pending', () => {
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', { downloadedVersion: '0.2.12', attemptedVersion: null, quitAttemptedVersion: '0.2.12' })).toBe('0.2.12')
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', { downloadedVersion: '0.2.12', attemptedVersion: '0.2.12' })).toBe('0.2.12')
  })

  it('stays quiet when nothing was tried, a different version was tried, or the install worked', () => {
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.11', { downloadedVersion: '0.2.12', attemptedVersion: null })).toBeNull()
    expect(resolvePreviousAutoInstallFailure('0.2.13', '0.2.11', { downloadedVersion: '0.2.12', attemptedVersion: '0.2.12' })).toBeNull()
    expect(resolvePreviousAutoInstallFailure('0.2.12', '0.2.12', { downloadedVersion: '0.2.12', attemptedVersion: '0.2.12' })).toBeNull()
    expect(resolvePreviousAutoInstallFailure('bad', '0.2.11', { downloadedVersion: null, attemptedVersion: null })).toBeNull()
  })
})

describe('auto install wording', () => {
  it('warns Windows users about the consent window before either install moment', () => {
    for (const moment of ['quit', 'launch'] as const) {
      const notice = buildAutoInstallNotice('0.2.12', moment, 'win32')
      expect(notice.body).toContain('0.2.12')
      expect(notice.body).toContain('授权窗口')
      expect(notice.body).toContain('「是」')
      expect(notice.body).toContain('自动打开')
    }
  })

  it('leaves the consent window out on macOS', () => {
    expect(buildAutoInstallNotice('0.2.12', 'quit', 'darwin').body).not.toContain('授权')
    expect(buildAutoInstallNotice('0.2.12', 'launch', 'darwin').body).toContain('先关闭')
    expect(previousAutoInstallFailureMessage('darwin')).not.toContain('授权')
  })

  it('tells Mac users how to answer the keychain prompt after either install moment', () => {
    expect(buildAutoInstallNotice('0.2.12', 'quit', 'darwin')).toEqual({
      title: '正在安装星芒AI新版本',
      body: '正在安装新版 0.2.12，安装完成后将自动打开。重启后 Mac 可能弹出钥匙串密码框，请输入本机开机密码并点击「始终允许」。',
    })
    expect(buildAutoInstallNotice('0.2.12', 'launch', 'darwin')).toEqual({
      title: '星芒AI即将更新',
      body: '已下载的新版 0.2.12 将在几秒后开始安装，软件将先关闭，安装完成后自动打开。重启后 Mac 可能弹出钥匙串密码框，请输入本机开机密码并点击「始终允许」。',
    })
    for (const moment of ['quit', 'launch'] as const) {
      for (const elevated of [true, false]) expect(buildAutoInstallNotice('0.2.12', moment, 'win32', elevated).body).not.toContain('钥匙串')
    }
  })

  it('leaves the consent window out when the app already runs with administrator rights on Windows', () => {
    // 已知19：自带 Administrator 之类不弹授权窗口，那句不说，别的照旧。
    expect(buildAutoInstallNotice('0.2.12', 'quit', 'win32', true)).toEqual({
      title: '正在安装星芒AI新版本',
      body: '正在安装新版 0.2.12，安装完成后将自动打开。',
    })
    expect(buildAutoInstallNotice('0.2.12', 'launch', 'win32', true)).toEqual({
      title: '星芒AI即将更新',
      body: '已下载的新版 0.2.12 将在几秒后开始安装，软件将先关闭，安装完成后自动打开。',
    })
    for (const moment of ['quit', 'launch'] as const) {
      expect(buildAutoInstallNotice('0.2.12', moment, 'win32', false).body).toContain('授权窗口')
    }
  })

  it('says the app is switching back, not installing a new version, when the publisher rolled back to an older one', () => {
    // D11：撤回本机这一版、退回旧版时还说「新版」，客户以为写错了或者中了毒。
    expect(buildAutoInstallNotice('0.2.23', 'quit', 'win32', false, true)).toEqual({
      title: '正在回退至星芒AI 0.2.23 版',
      body: '正在回退至 0.2.23 版，安装完成后将自动打开。Windows 弹出授权窗口时，请点击「是」。',
    })
    expect(buildAutoInstallNotice('0.2.23', 'launch', 'win32', true, true)).toEqual({
      title: '星芒AI即将更新',
      body: '已下载的 0.2.23 版将在几秒后开始安装，软件将先关闭，安装完成后自动打开。',
    })
    // 钥匙串那句、授权那句跟平时一样接在后面。
    expect(buildAutoInstallNotice('0.2.23', 'quit', 'darwin', false, true).body)
      .toBe('正在回退至 0.2.23 版，安装完成后将自动打开。重启后 Mac 可能弹出钥匙串密码框，请输入本机开机密码并点击「始终允许」。')
    for (const moment of ['quit', 'launch'] as const) {
      for (const platform of ['win32', 'darwin', 'linux'] as const) {
        const notice = buildAutoInstallNotice('0.2.23', moment, platform, false, true)
        expect(`${notice.title}${notice.body}`).not.toContain('新版')
      }
      // 不是退回时照旧。
      expect(buildAutoInstallNotice('0.2.12', moment, 'win32', false, false)).toEqual(buildAutoInstallNotice('0.2.12', moment, 'win32'))
    }
  })

  it('names the retry button without guessing what happened at a Windows consent prompt', () => {
    const message = previousAutoInstallFailureMessage('win32')
    expect(message).not.toMatch(/授权窗口|「是」|取消/)
    expect(message).toContain('「重新安装」')
  })

  it('names the suggested older version, not a new one, when the install that failed was a rollback', () => {
    // D11：同一页上一句已经说「建议回退的 X 版」，这句不能再说「新版本」。
    expect(previousAutoInstallFailureMessage('win32', '0.2.22'))
      .toBe('建议回退的 0.2.22 版上次未能安装完成。请点击「重新安装」重试。')
    for (const platform of ['darwin', 'linux'] as const) {
      expect(previousAutoInstallFailureMessage(platform, '0.2.22')).toBe('建议回退的 0.2.22 版上次安装失败，安装程序未能启动。请点击「重新安装」重试。')
    }
    // 平时更新、读不到版本号时照旧。
    expect(previousAutoInstallFailureMessage('win32'))
      .toBe('新版本上次未能安装完成。请点击「重新安装」重试。')
    expect(previousAutoInstallFailureMessage('darwin', null)).toBe('新版本上次安装失败，安装程序未能启动。请点击「重新安装」重试。')
    expect(previousAutoInstallFailureMessage('linux', '')).toBe(previousAutoInstallFailureMessage('linux'))
  })

  it('uses no technical words', () => {
    const texts = [
      ...(['quit', 'launch'] as const).flatMap((moment) => (['win32', 'darwin'] as const).map((platform) => buildAutoInstallNotice('0.2.12', moment, platform))).flatMap((notice) => [notice.title, notice.body]),
      previousAutoInstallFailureMessage('win32'),
      previousAutoInstallFailureMessage('darwin'),
    ]
    for (const text of texts) expect(text).not.toMatch(/UAC|NSIS|installer|updater|管理员权限|用户账户控制/i)
  })
})

describe('Windows account outside the administrators group', () => {
  const record = { downloadedVersion: '0.2.12', attemptedVersion: null }

  it('never installs at launch, so the first window open after a login launch does not install either', () => {
    expect(decideLaunchInstall(input({ standardAccount: true }))).toBeNull()
    // 管理员账号、没问出来的照旧装。
    expect(decideLaunchInstall(input({ standardAccount: false }))).toBe('0.2.12')
    expect(decideLaunchInstall(input())).toBe('0.2.12')
  })

  it('quits without installing or asking when auto-update is on, and asks as before when it is off', () => {
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, standardAccount: true })).toBe('leave')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record: { ...record, quitAttemptedVersion: '0.2.12' }, standardAccount: true })).toBe('leave')
    expect(decideQuitInstall({ autoUpdate: false, version: '0.2.12', record, standardAccount: true })).toBe('ask')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, standardAccount: true, systemShuttingDown: true })).toBe('later')
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, standardAccount: false })).toBe('install')
  })
})

describe('system installer channel (Linux .deb)', () => {
  const record = { downloadedVersion: '0.2.12', attemptedVersion: null }

  it('never installs on its own, at launch or at quit', () => {
    expect(decideLaunchInstall(input({ snapshot: snapshot({ installMethod: 'system-installer' }) }))).toBeNull()
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, installMethod: 'system-installer' })).toBe('ask')
    // Windows and macOS keep installing on quit.
    expect(decideQuitInstall({ autoUpdate: true, version: '0.2.12', record, installMethod: null })).toBe('install')
    expect(decideLaunchInstall(input({ snapshot: snapshot({ installMethod: null }) }))).toBe('0.2.12')
  })

  it('tells the user up front that the app closes and the system asks for the login password', () => {
    const linux = quitInstallPrompt('0.2.12', 'system-installer')
    expect(linux.message).toBe('新版本 0.2.12 已下载，是否立即安装？')
    expect(linux.detail).toContain('输入开机密码')
    expect(linux.detail).toContain('重新打开星芒')
    expect(linux.buttons).toEqual(['关闭并安装', '退出，下次再安装'])
    expect(quitInstallPrompt('0.2.12', undefined)).toEqual({
      message: '新版本 0.2.12 已下载，是否一并安装？',
      detail: '星芒将先关闭，安装完成后自动打开。如暂不安装，更新将保留，下次退出时将再次询问。',
      buttons: ['重启并安装', '退出，下次再安装'],
    })
    expect(quitInstallPrompt(null, 'system-installer').message).toBe('新版本已下载，是否立即安装？')
  })

  it.each(['win32', 'darwin', 'linux'] as const)('explains how to resume a deferred download during a rollback hold on %s', (platform) => {
    const prompt = quitInstallPrompt('1.0.0', platform === 'linux' ? 'system-installer' : null, platform, false, true)
    expect(prompt.detail).toContain('设置 › 版本更新')
    expect(prompt.detail).toContain('检查更新')
    expect(prompt.detail).not.toContain('下次退出')
    expect(prompt.buttons[1]).toBe('退出，暂不安装')
    if (platform === 'darwin') expect(prompt.detail).toContain('钥匙串')
    if (platform === 'linux') expect(prompt.detail).toContain('开机密码')
  })

  it('warns Mac users about the keychain prompt in the quit question, and nobody else', () => {
    expect(quitInstallPrompt('0.2.12', null, 'darwin').detail)
      .toBe('星芒将先关闭，安装完成后自动打开。重启后 Mac 可能弹出钥匙串密码框，请输入本机开机密码并点击「始终允许」。如暂不安装，更新将保留，下次退出时将再次询问。')
    expect(quitInstallPrompt('0.2.12', null, 'win32')).toEqual(quitInstallPrompt('0.2.12', null))
    expect(quitInstallPrompt('0.2.12', 'system-installer', 'linux').detail).not.toContain('钥匙串')
  })

  it('asks about the suggested older version, in the settings page wording, when the install is a rollback', () => {
    // D11：跟设置页「建议退回」一个说法，只换问的那句。
    expect(quitInstallPrompt('0.2.23', null, 'win32', true)).toEqual({
      ...quitInstallPrompt('0.2.23', null, 'win32'),
      message: '建议回退的 0.2.23 版已下载，是否一并安装？',
    })
    expect(quitInstallPrompt('0.2.23', 'system-installer', 'linux', true)).toEqual({
      ...quitInstallPrompt('0.2.23', 'system-installer', 'linux'),
      message: '建议回退的 0.2.23 版已下载，是否立即安装？',
    })
    // 说不出版本号时没法说「X 版」，照旧。
    expect(quitInstallPrompt(null, null, 'win32', true)).toEqual(quitInstallPrompt(null, null, 'win32'))
    expect(quitInstallPrompt(null, 'system-installer', 'linux', true)).toEqual(quitInstallPrompt(null, 'system-installer', 'linux'))
    // 下面那行小字平时和退回同一句，都不说「新版本」。
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      for (const installMethod of [null, 'system-installer'] as const) {
        expect(quitInstallPrompt('0.2.23', installMethod, platform, true).detail).not.toContain('新版')
      }
    }
  })
})
