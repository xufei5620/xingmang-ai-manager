import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { transpileModule, ModuleKind } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { accelerationEntryMode, accelerationWorkerArgument } from './acceleration-worker-entry'
import { linuxLaunchRefusal, linuxLaunchRefusalNotice } from './linux-launch-guard'
import { macosLaunchRefusal } from './macos-launch-guard'
import { formatRelaunchedWithout, launchArgumentRelaunchEnvironmentKey, takeLaunchArgumentRelaunch } from './launch-argument-relaunch'
import { loginLaunchArgument } from './login-launch'
import { resolvePackagedLaunchArguments } from './security'
import { uninstallCleanupArgument, uninstallCleanupEntryMode } from './uninstall-cleanup-entry'

interface EntryIdentity {
  /** Omitted means the process has no geteuid, as on Windows. */
  effectiveUid?: number
  env?: Record<string, string>
  /** Omitted means a development run, where Electron reports isPackaged false. */
  packaged?: boolean
}

function runEntry(argv: string[], connected: boolean, platform = 'win32', identity: EntryIdentity = {}) {
  const loaded: string[] = []
  const events: string[] = []
  const setActivationPolicy = vi.fn((policy: string) => events.push(`activation:${policy}`))
  const isolateAccelerationElectronProfile = vi.fn(() => events.push('profile:isolate'))
  const exit = vi.fn()
  const startUninstallCleanup = vi.fn((_app: unknown, done: (code: number) => void) => {
    events.push('cleanup:start')
    done(0)
  })
  const appExit = vi.fn((code: number) => events.push(`app:exit:${code}`))
  const relaunch = vi.fn((options: { args: string[] }) => events.push(`relaunch:${options.args.join(' ')}`))
  const showErrorBox = vi.fn((title: string) => events.push(`dialog:${title}`))
  const removed: string[] = []
  const env: Record<string, string> = { HOME: '/home/alice', ...identity.env }
  const source = fs.readFileSync(path.join(__dirname, 'platform', 'entry.ts'), 'utf8')
  const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText
  vm.runInNewContext(compiled, {
    exports: {},
    process: {
      argv,
      connected,
      platform,
      env,
      ...(identity.effectiveUid === undefined ? {} : { geteuid: () => identity.effectiveUid }),
      send: connected ? () => undefined : undefined,
      exit,
      stderr: { on: () => undefined, write: () => { throw new Error('EPIPE') } },
    },
    require(name: string) {
      if (name === '../acceleration-worker-entry') return { accelerationEntryMode }
      if (name === '../linux-launch-guard') return { linuxLaunchRefusal, linuxLaunchRefusalNotice }
      if (name === '../macos-launch-guard') return { macosLaunchRefusal }
      if (name === '../security') return { resolvePackagedLaunchArguments }
      if (name === '../launch-argument-relaunch') return { formatRelaunchedWithout, launchArgumentRelaunchEnvironmentKey, takeLaunchArgumentRelaunch }
      if (name === '../uninstall-cleanup-entry') return { uninstallCleanupEntryMode }
      if (name === '../uninstall-cleanup') return { startUninstallCleanup }
      if (name === 'electron') {
        return {
          app: {
            isPackaged: identity.packaged === true,
            setActivationPolicy,
            disableHardwareAcceleration: () => events.push('gpu:off'),
            setPath: (name: string, value: string) => events.push(`path:${name}=${value}`),
            whenReady: () => Promise.resolve(),
            exit: appExit,
            relaunch,
          },
          dialog: { showErrorBox },
        }
      }
      if (name === '../acceleration-electron-profile') return { isolateAccelerationElectronProfile }
      // Only the refusal reaches for these, to point Chromium's files at a scratch directory.
      if (name === 'node:fs') return { mkdtempSync: (prefix: string) => `${prefix}scratch`, promises: { rm: async (target: string) => { removed.push(target) } } }
      if (name === 'node:os') return { tmpdir: () => '/tmp' }
      if (name === 'node:path') return path.posix
      events.push(`load:${name}`)
      loaded.push(name)
      return {}
    },
  })
  return { loaded, exit, appExit, relaunch, showErrorBox, removed, env, setActivationPolicy, isolateAccelerationElectronProfile, startUninstallCleanup, events }
}

describe('packaged acceleration worker entry', () => {
  it.each(['win32', 'darwin'])('loads only the fixed worker for an IPC-connected %s helper', (platform) => {
    const result = runEntry(['app.exe', accelerationWorkerArgument], true, platform)
    expect(result.loaded).toEqual(['../acceleration-development-worker'])
    expect(result.exit).not.toHaveBeenCalled()
    expect(result.isolateAccelerationElectronProfile).toHaveBeenCalledOnce()
    if (platform === 'darwin') {
      expect(result.setActivationPolicy).toHaveBeenCalledExactlyOnceWith('prohibited')
      expect(result.events).toEqual(['profile:isolate', 'activation:prohibited', 'load:../acceleration-development-worker'])
    } else {
      expect(result.setActivationPolicy).not.toHaveBeenCalled()
      expect(result.events).toEqual(['profile:isolate', 'load:../acceleration-development-worker'])
    }
  })

  it.each([['win32', false], ['darwin', false], ['linux', true]] as const)('rejects invalid helper invocation on %s with parent=%s without loading the desktop', (platform, connected) => {
    const result = runEntry(['app.exe', accelerationWorkerArgument], connected, platform)
    expect(result.loaded).toEqual([])
    expect(result.exit).toHaveBeenCalledWith(1)
    expect(result.setActivationPolicy).not.toHaveBeenCalled()
    expect(result.isolateAccelerationElectronProfile).not.toHaveBeenCalled()
  })

  it.each(['win32', 'darwin'])('preserves the %s desktop activation and does not treat arbitrary path arguments as scripts', (platform) => {
    const result = runEntry(['app.exe', 'C:/untrusted/worker.js'], false, platform)
    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.exit).not.toHaveBeenCalled()
    expect(result.setActivationPolicy).not.toHaveBeenCalled()
    expect(result.isolateAccelerationElectronProfile).not.toHaveBeenCalled()
  })

  it('hands the uninstall switch to the cleanup and exits with its code without loading the desktop', () => {
    const result = runEntry(['app.exe', uninstallCleanupArgument], false, 'win32')
    expect(result.loaded).toEqual([])
    expect(result.events).toEqual(['cleanup:start'])
    expect(result.exit).toHaveBeenCalledExactlyOnceWith(0)
    expect(result.isolateAccelerationElectronProfile).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux'])('never opens the desktop for the uninstall switch on %s', (platform) => {
    const result = runEntry(['app', uninstallCleanupArgument], false, platform)
    expect(result.loaded).toEqual([])
    expect(result.startUninstallCleanup).not.toHaveBeenCalled()
    expect(result.exit).toHaveBeenCalledWith(1)
  })

  it.each([
    ['root', [], 0, {}],
    ['root, even with a helper switch', [uninstallCleanupArgument], 0, {}],
    ['another account through sudo', [], 1000, { SUDO_UID: '1001' }],
  ] as const)('refuses a Linux launch as %s without loading anything else', async (_label, extraArgs, effectiveUid, env) => {
    const result = runEntry(['app', ...extraArgs], false, 'linux', { effectiveUid, env })
    await new Promise((resolve) => setImmediate(resolve))

    expect(result.loaded).toEqual([])
    expect(result.startUninstallCleanup).not.toHaveBeenCalled()
    expect(result.isolateAccelerationElectronProfile).not.toHaveBeenCalled()
    // Chromium's profile and caches go to a scratch directory, never the customer's home.
    expect(result.env.HOME).toBe('/tmp/xingmang-refused-scratch')
    expect(result.env.XDG_CACHE_HOME).toBe('/tmp/xingmang-refused-scratch')
    expect(result.events).toContain('gpu:off')
    expect(result.events).toContain('path:userData=/tmp/xingmang-refused-scratch')
    expect(result.showErrorBox).toHaveBeenCalledOnce()
    expect(result.showErrorBox.mock.calls[0][0]).toBe('请用平时登录电脑的账号打开')
    expect(result.removed).toEqual(['/tmp/xingmang-refused-scratch'])
    expect(result.appExit).toHaveBeenCalledExactlyOnceWith(1)
    expect(result.events.at(-1)).toBe('app:exit:1')
  })

  it.each([
    ['root', [], 0],
    ['root, even with a helper switch', [accelerationWorkerArgument], 0],
  ] as const)('refuses a macOS launch as %s, in the Linux wording, without loading anything else', async (_label, extraArgs, effectiveUid) => {
    const result = runEntry(['app', ...extraArgs], true, 'darwin', { effectiveUid })
    await new Promise((resolve) => setImmediate(resolve))

    expect(result.loaded).toEqual([])
    expect(result.isolateAccelerationElectronProfile).not.toHaveBeenCalled()
    expect(result.setActivationPolicy).not.toHaveBeenCalled()
    expect(result.events).toContain('gpu:off')
    expect(result.events).toContain('path:userData=/tmp/xingmang-refused-scratch')
    expect(result.showErrorBox).toHaveBeenCalledExactlyOnceWith(
      '请用平时登录电脑的账号打开',
      '星芒AI管理工具不支持以管理员身份打开。以管理员身份打开时，安装的工具和设置将归管理员所有，日常使用的账号将无法使用。请关闭此提示，从应用菜单中直接打开。本次未作任何改动。',
    )
    expect(result.removed).toEqual(['/tmp/xingmang-refused-scratch'])
    expect(result.appExit).toHaveBeenCalledExactlyOnceWith(1)
    expect(result.events.at(-1)).toBe('app:exit:1')
  })

  it.each([
    ['win32', 0],
    ['darwin', 501],
    ['linux', 1000],
  ] as const)('opens the desktop as before on %s with euid %s', (platform, effectiveUid) => {
    const result = runEntry(['app'], false, platform, { effectiveUid, env: { SUDO_UID: '1000' } })
    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.showErrorBox).not.toHaveBeenCalled()
    expect(result.env.HOME).toBe('/home/alice')
  })
})

describe('packaged launch switch guard', () => {
  it.each([
    ['the desktop', 'win32', ['/remote-debugging-port=9222'], false, {}],
    ['the uninstall cleanup', 'win32', [uninstallCleanupArgument, '-remote-debugging-port=9222'], false, {}],
    ['an IPC-connected helper', 'darwin', [accelerationWorkerArgument, '--gpu-launcher=/bin/sh'], true, {}],
    ['a refused Linux root launch', 'linux', ['--renderer-cmd-prefix=sh'], false, { effectiveUid: 0 }],
  ] as const)('exits before %s when a packaged launch carries a blocked switch', async (_label, platform, extraArgs, connected, identity) => {
    const result = runEntry(['app', ...extraArgs], connected, platform, { ...identity, packaged: true })
    await new Promise((resolve) => setImmediate(resolve))

    expect(result.exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(result.loaded).toEqual([])
    expect(result.events).toEqual([])
    expect(result.startUninstallCleanup).not.toHaveBeenCalled()
    expect(result.isolateAccelerationElectronProfile).not.toHaveBeenCalled()
    expect(result.showErrorBox).not.toHaveBeenCalled()
  })

  it('opens the packaged desktop as before without a blocked switch', () => {
    const result = runEntry(['app.exe', '--launched-at-login'], false, 'win32', { packaged: true })
    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.exit).not.toHaveBeenCalled()
  })

  it('reads a leading slash as a switch only on Windows', () => {
    expect(runEntry(['app', '/remote-debugging-port=9222'], false, 'darwin', { packaged: true }).loaded).toEqual(['./desktop-entry'])
    expect(runEntry(['app', '/remote-debugging-port=9222'], false, 'win32', { packaged: true }).loaded).toEqual([])
  })

  it('leaves development runs free to debug', () => {
    const result = runEntry(['app', '--remote-debugging-port=9222'], false, 'win32')
    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.exit).not.toHaveBeenCalled()
  })
})

describe('packaged Windows launch allowlist', () => {
  it('starts again without the switches it does not know, keeping the rest in order', () => {
    const result = runEntry(['app.exe', '--disable-gpu', 'xingmang://open', loginLaunchArgument, '/Lang=en'], false, 'win32', { packaged: true })

    expect(result.relaunch).toHaveBeenCalledExactlyOnceWith({ args: ['xingmang://open', loginLaunchArgument] })
    expect(result.env[launchArgumentRelaunchEnvironmentKey]).toBe('disable-gpu,lang')
    expect(result.exit).toHaveBeenCalledExactlyOnceWith(0)
    expect(result.loaded).toEqual([])
    expect(result.events).toEqual([`relaunch:xingmang://open ${loginLaunchArgument}`])
  })

  it('opens the relaunched desktop and takes the marker out of the environment', () => {
    const result = runEntry(['app.exe', 'xingmang://open', loginLaunchArgument], false, 'win32', {
      packaged: true,
      env: { [launchArgumentRelaunchEnvironmentKey]: 'disable-gpu,lang' },
    })

    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.relaunch).not.toHaveBeenCalled()
    expect(result.exit).not.toHaveBeenCalled()
    expect(launchArgumentRelaunchEnvironmentKey in result.env).toBe(false)
  })

  it('exits instead of starting again when a relaunched process still carries an unknown switch', () => {
    const result = runEntry(['app.exe', '--disable-gpu'], false, 'win32', {
      packaged: true,
      env: { [launchArgumentRelaunchEnvironmentKey]: 'disable-gpu' },
    })

    expect(result.exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(result.relaunch).not.toHaveBeenCalled()
    expect(result.loaded).toEqual([])
  })

  it('exits a helper launch that carries an unknown switch instead of relaunching it', () => {
    const cleanup = runEntry(['app.exe', uninstallCleanupArgument, '--disable-gpu'], false, 'win32', { packaged: true })
    expect(cleanup.exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(cleanup.startUninstallCleanup).not.toHaveBeenCalled()
    expect(cleanup.relaunch).not.toHaveBeenCalled()

    const worker = runEntry(['app.exe', accelerationWorkerArgument, '--user-data-dir=C:\\Temp\\p', '--lang=en'], true, 'win32', { packaged: true })
    expect(worker.exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(worker.loaded).toEqual([])
    expect(worker.relaunch).not.toHaveBeenCalled()
  })

  it('opens the packaged worker with its private profile as before', () => {
    const result = runEntry(['app.exe', accelerationWorkerArgument, '--user-data-dir=C:\\Temp\\p'], true, 'win32', { packaged: true })
    expect(result.loaded).toEqual(['../acceleration-development-worker'])
    expect(result.relaunch).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux'])('leaves switches outside the blocklist alone on %s', (platform) => {
    const result = runEntry(['app', '--disable-gpu'], false, platform, { packaged: true, effectiveUid: 1000 })
    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.relaunch).not.toHaveBeenCalled()
  })

  it('leaves development runs free to take any switch', () => {
    const result = runEntry(['app', '--disable-gpu'], false, 'win32')
    expect(result.loaded).toEqual(['./desktop-entry'])
    expect(result.relaunch).not.toHaveBeenCalled()
  })
})
