import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { runCommand } from '../command-runner'
import { isDarwinForeignWritablePath } from '../darwin-path-trust'
import { buildInstallLeftoverLocations, installLeftoverMinimumAgeMs, measureInstallLeftovers, sweepInstallLeftovers } from '../install-leftovers'
import { installDeepSeekMac, uninstallDeepSeekMac, type DeepSeekMacOptions } from './deepseek-desktop-mac'

// The temporary tree belongs to the test even when its parent is world-writable.
vi.mock('../darwin-path-trust', async importOriginal => ({
  ...await importOriginal<typeof import('../darwin-path-trust')>(),
  isDarwinForeignWritablePath: vi.fn(() => false),
}))

const version = '0.4.0-rc.2'
const app = 'DeepSeek Harness.app'
const main = 'Contents/MacOS/DeepSeek Harness'
const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(isDarwinForeignWritablePath).mockReset()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function makeBundle(bundle: string) {
  fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'plist')
  fs.writeFileSync(path.join(bundle, main), 'app', { mode: 0o755 })
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-dsh-mac-')))
  roots.push(root)
  const home = path.join(root, 'User')
  const applications = path.join(root, 'Applications')
  const archive = path.join(root, 'official.zip')
  const system = path.posix.join(applications, app)
  const personal = path.posix.join(home, 'Applications', app)
  fs.mkdirSync(home)
  fs.mkdirSync(applications)
  fs.writeFileSync(archive, 'verified zip')
  const controller = new AbortController()
  const beforeChange = vi.fn(async () => undefined)
  const trashItem = vi.fn(async (bundle: string) => fs.renameSync(bundle, path.join(root, 'Trash')))
  const state = {
    plist: { CFBundleIdentifier: 'com.deepseek.dsh', CFBundleExecutable: 'DeepSeek Harness', CFBundleShortVersionString: version, LSMinimumSystemVersion: '13.0' },
    ps: '1 0 /sbin/launchd\n',
    rejected: '',
    extract: makeBundle,
  }
  const execute = vi.fn<typeof runCommand>(async ({ executable, argv }) => {
    if (executable === state.rejected) throw new Error('untrusted command output')
    if (executable === '/usr/bin/tar') state.extract(path.posix.join(argv[3], app))
    const stdout = executable === '/usr/bin/plutil' ? JSON.stringify(state.plist)
      : executable === '/usr/bin/sw_vers' ? '15.2\n' : executable === '/bin/ps' ? state.ps : ''
    return { executable, argv: [...argv], stdout, stderr: '', exitCode: 0, signal: null, outputBytes: stdout.length, durationMs: 1 }
  })
  const options: DeepSeekMacOptions = {
    userHome: home, systemApplicationsDirectory: applications, signal: controller.signal, version,
    beforeChange, assertCurrent: vi.fn(), runCommand: execute, trashItem,
  }
  return { options, state, root, home, archive, applications, system, personal, execute, beforeChange, trashItem, controller }
}

describe('DeepSeek desktop on macOS', () => {
  it('recognizes its interrupted unpack directory without treating an installed app or a lookalike as disposable', async () => {
    const f = fixture()
    const locations = buildInstallLeftoverLocations({
      platform: 'darwin', windowsExecutionMode: 'same-user', temporaryDirectory: path.join(f.root, 'temp'),
      trustedCacheRoot: null,
    }).filter(location => location.directory === '/Applications').map(location => ({ ...location, directory: f.applications }))
    const old = { now: Date.now() + installLeftoverMinimumAgeMs + 60_000 }
    const lookalike = path.join(f.applications, '.xingmang-deepseek-ABC123')
    makeBundle(path.join(lookalike, app))
    // Simulate interruption by preventing the installer's final unlink, never operating on a real Applications directory.
    const cleanup = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('busy'))
    f.beforeChange.mockRejectedValueOnce(new Error('interrupted'))
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow('interrupted')
    cleanup.mockRestore()
    makeBundle(f.system)
    expect(await measureInstallLeftovers(locations)).toBe(0)
    expect(await measureInstallLeftovers(locations, old)).toBe(8)
    vi.mocked(isDarwinForeignWritablePath).mockReturnValue(true)
    expect(await measureInstallLeftovers(locations, old)).toBe(0)
    vi.mocked(isDarwinForeignWritablePath).mockReturnValue(false)
    await expect(sweepInstallLeftovers(locations, old)).resolves.toEqual({ removed: 1, freedBytes: 8, failed: 0 })
    expect(fs.readdirSync(f.applications).sort()).toEqual(['.xingmang-deepseek-ABC123', app])
    expect(fs.readFileSync(path.join(f.system, main), 'utf8')).toBe('app')
  })

  it('checks the single extracted app, pinned signing identity and Gatekeeper before committing', async () => {
    const f = fixture()
    f.beforeChange.mockImplementation(async () => {
      expect(f.execute.mock.calls.map(([plan]) => plan.executable)).toContain('/usr/sbin/spctl')
      expect(fs.existsSync(f.system)).toBe(false)
    })
    await installDeepSeekMac(f.archive, f.options)
    expect(f.beforeChange).toHaveBeenCalledTimes(1)
    const plans = f.execute.mock.calls.map(([plan]) => plan)
    const bundle = path.posix.join(plans[0].argv[3], app)
    expect(plans[0]).toEqual({ executable: '/usr/bin/tar', argv: ['-xf', f.archive, '-C', expect.any(String)] })
    const codesign = plans.find(plan => plan.executable === '/usr/bin/codesign')!
    expect(codesign.argv).toEqual(['--verify', '--strict', '--deep', expect.stringContaining('identifier "com.deepseek.dsh"'), bundle])
    expect(codesign.argv[3]).toContain('certificate leaf[subject.OU] = "NAN929V4UM"')
    expect(plans).toContainEqual({ executable: '/usr/sbin/spctl', argv: ['--assess', '--type', 'execute', bundle] })
    expect(f.execute.mock.calls.every(([, options]) => options?.signal === f.controller.signal && options.trustedOnly === false)).toBe(true)
    expect(fs.readdirSync(f.applications)).toEqual([app])
    expect(fs.readFileSync(path.join(f.system, main), 'utf8')).toBe('app')
    expect(fs.existsSync(f.archive)).toBe(true)
  })

  it('uses personal Applications when the global folder is unavailable and accepts the matching short version', async () => {
    const f = fixture()
    fs.rmdirSync(f.applications)
    f.state.plist.CFBundleShortVersionString = '0.4.0'
    await installDeepSeekMac(f.archive, f.options)
    expect(fs.readdirSync(path.dirname(f.personal))).toEqual([app])
  })

  it.each([
    { CFBundleIdentifier: 'other' }, { CFBundleExecutable: 'Another App' },
    { CFBundleShortVersionString: '0.4.0-rc.1' }, { LSMinimumSystemVersion: '99.0' },
  ])('rejects an incompatible or unexpected signed app (%j)', async fields => {
    const f = fixture()
    Object.assign(f.state.plist, fields)
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow()
    expect(f.beforeChange).not.toHaveBeenCalled()
    expect(fs.readdirSync(f.applications)).toEqual([])
  })

  it.each(['/usr/bin/tar', '/usr/bin/codesign', '/usr/sbin/spctl', '/bin/ps'])('fails closed and cleans staging if %s fails', async command => {
    const f = fixture()
    f.state.rejected = command
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow(/DeepSeek/)
    expect(fs.readdirSync(f.applications)).toEqual([])
    expect(f.beforeChange).not.toHaveBeenCalled()
  })

  it.each(['extra', 'linked-main', 'missing-plist'])('rejects a malformed archive (%s)', async kind => {
    const f = fixture()
    f.state.extract = bundle => {
      makeBundle(bundle)
      if (kind === 'extra') fs.mkdirSync(path.join(path.dirname(bundle), 'other.app'))
      if (kind === 'linked-main') fs.linkSync(path.join(bundle, main), path.join(f.root, 'link'))
      if (kind === 'missing-plist') fs.unlinkSync(path.join(bundle, 'Contents', 'Info.plist'))
    }
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow()
    expect(f.beforeChange).not.toHaveBeenCalled()
    expect(fs.readdirSync(f.applications)).toEqual([])
  })

  it.each(['system', 'personal'] as const)('preserves a customer app appearing in %s Applications during the last check', async location => {
    const f = fixture()
    f.beforeChange.mockImplementation(async () => { fs.mkdirSync(f[location], { recursive: true }) })
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow(/已有/)
    expect(fs.readdirSync(f[location])).toEqual([])
    expect(fs.readdirSync(f.applications)).toEqual(location === 'system' ? [app] : [])
  })

  it('honors cancellation and account changes before committing', async () => {
    const f = fixture()
    f.beforeChange.mockImplementation(async () => { f.controller.abort(new Error('cancelled')) })
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow('cancelled')
    expect(fs.readdirSync(f.applications)).toEqual([])
    const second = fixture()
    second.beforeChange.mockImplementation(async () => {
      second.options.assertCurrent = () => { throw new Error('different account') }
    })
    await expect(installDeepSeekMac(second.archive, second.options)).rejects.toThrow('different account')
    expect(fs.readdirSync(second.applications)).toEqual([])
  })

  it('never cleans a different directory substituted for the staging directory', async () => {
    const f = fixture()
    const moved = path.join(f.root, 'moved')
    f.beforeChange.mockImplementation(async () => {
      const temporary = path.join(f.applications, fs.readdirSync(f.applications)[0])
      fs.renameSync(temporary, moved)
      fs.mkdirSync(temporary)
      fs.writeFileSync(path.join(temporary, 'mine'), 'customer')
    })
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow()
    const replacement = path.join(f.applications, fs.readdirSync(f.applications)[0])
    expect(fs.readFileSync(path.join(replacement, 'mine'), 'utf8')).toBe('customer')
  })

  it('keeps raw filesystem errors and paths out of the installation result', async () => {
    const f = fixture()
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('EPERM: ' + f.system))
    await expect(installDeepSeekMac(f.archive, f.options)).rejects.toThrow(/无法.*应用程序/)
    expect(fs.readdirSync(f.applications)).toEqual([])
  })

  it.each(['system', 'personal'] as const)('trashes only the verified %s bundle, preserving conversations and settings', async location => {
    const f = fixture()
    const data = path.join(f.home, '.dsh')
    fs.writeFileSync(data, 'customer')
    makeBundle(f[location])
    await uninstallDeepSeekMac(f[location], f.options)
    expect(f.trashItem.mock.calls).toEqual([[f[location]]])
    expect(f.beforeChange).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(data, 'utf8')).toBe('customer')
    expect(fs.existsSync(f[location])).toBe(false)
  })

  it.each(['/usr/bin/codesign', '/usr/sbin/spctl', '/bin/ps'])('refuses to remove the app if %s fails', async rejected => {
    const f = fixture()
    makeBundle(f.system)
    f.state.rejected = rejected
    await expect(uninstallDeepSeekMac(f.system, f.options)).rejects.toThrow(/DeepSeek/)
    expect(f.trashItem).not.toHaveBeenCalled()
  })

  it.each(['main', 'helper', 'empty'])('requires proof that all instances are closed (%s)', async kind => {
    const f = fixture()
    makeBundle(f.personal)
    // ps reports absolute POSIX paths even when this mock runs under a Windows drive.
    f.options.systemApplicationsDirectory = '/Applications'
    const other = path.posix.join('/Applications', app)
    f.state.ps = kind === 'empty' ? '' : ' 123  501 ' + (kind === 'main'
      ? path.posix.join(other, main) : path.posix.join(other, 'Contents/Frameworks/Helper.app/Contents/MacOS/Helper'))
    await expect(uninstallDeepSeekMac(f.personal, f.options)).rejects.toThrow(kind === 'empty' ? /确认/ : /退出/)
    expect(f.beforeChange).not.toHaveBeenCalled()
    expect(f.trashItem).not.toHaveBeenCalled()
  })

  it('refuses a last-minute replacement and never falls back to permanent deletion', async () => {
    const f = fixture()
    makeBundle(f.system)
    f.beforeChange.mockImplementation(async () => {
      fs.renameSync(f.system, path.join(f.root, 'old'))
      makeBundle(f.system)
    })
    await expect(uninstallDeepSeekMac(f.system, f.options)).rejects.toThrow()
    expect(f.trashItem).not.toHaveBeenCalled()
    f.beforeChange.mockReset()
    f.trashItem.mockRejectedValueOnce(new Error('EPERM'))
    await expect(uninstallDeepSeekMac(f.system, f.options)).rejects.toThrow(/废纸篓/)
    expect(fs.existsSync(f.system)).toBe(true)
  })

  it('refuses a launch during the asynchronous account and inventory recheck', async () => {
    const f = fixture()
    makeBundle(f.personal)
    f.options.systemApplicationsDirectory = '/Applications'
    f.beforeChange.mockImplementation(async () => {
      f.state.ps = ' 123 501 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
    })
    await expect(uninstallDeepSeekMac(f.personal, f.options)).rejects.toThrow(/退出/)
    expect(f.trashItem).not.toHaveBeenCalled()
  })

  it('rejects linked and foreign-writable paths', async () => {
    const f = fixture()
    makeBundle(f.personal)
    makeBundle(f.system)
    const linked = fs.lstatSync(f.system)
    linked.isSymbolicLink = () => true
    vi.spyOn(fs.promises, 'lstat').mockResolvedValueOnce(linked)
    await expect(uninstallDeepSeekMac(f.system, f.options)).rejects.toThrow()
    vi.mocked(isDarwinForeignWritablePath).mockReturnValue(true)
    await expect(uninstallDeepSeekMac(f.personal, f.options)).rejects.toThrow()
    expect(f.trashItem).not.toHaveBeenCalled()
  })

  it('never accepts other uninstall locations with random inputs', async () => {
    const f = fixture()
    await fc.assert(fc.asyncProperty(fc.string(), async name => {
      const other = `${f.applications}/${name}/../${app}`
      await expect(uninstallDeepSeekMac(other, f.options)).rejects.toThrow(/位置/)
    }))
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.trashItem).not.toHaveBeenCalled()
  })
})
