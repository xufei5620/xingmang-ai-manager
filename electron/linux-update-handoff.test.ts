import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { systemInstallerRevealedMessage } from './linux-deb-update'
import { buildLinuxTerminalScript, type LinuxTerminalLaunchPlan } from './linux-terminal'
import {
  buildLinuxUpdateTerminalPlan,
  classifyDebDefaultHandler,
  cleanupFinishedLinuxHandoff,
  createLinuxUpdateHandoffRecordStore,
  handOffLinuxUpdatePackage,
  linuxUpdatePasswordPrompt,
  linuxUpdateStagingFolderName,
  linuxUpdateTerminalMessages,
  linuxUpdateTerminalTitle,
  parseDebDefaultHandler,
  parseLinuxUpdateHandoffRecord,
  previousLinuxHandoffFailureMessage,
  queryDebDefaultHandler,
  resolveLinuxUpdateStagingDirectory,
  resolvePreviousLinuxHandoff,
  stageLinuxUpdatePackage,
  type LinuxUpdateHandoffDependencies,
  type LinuxUpdateHandoffRecord,
  type LinuxUpdateHandoffRecordStore,
  type MimeQueryExecFile,
} from './linux-update-handoff'
import { updatePackageChangedMessage } from './updater'

const posixOnly = process.platform !== 'win32'
const temporaryDirectories: string[] = []

function temporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

// The test machine's /tmp is world-writable, which the real check rightly
// refuses; the trust walk itself is covered by linux-path-trust.test.ts.
const trusted = { isForeignWritable: () => false }

function memoryRecords(initial: LinuxUpdateHandoffRecord | null = null) {
  const store = {
    current: initial,
    read: () => store.current,
    write: vi.fn(async (record: LinuxUpdateHandoffRecord) => { store.current = record }),
    clear: vi.fn(async () => { store.current = null }),
  }
  return store satisfies LinuxUpdateHandoffRecordStore
}

describe('where the package is copied before the handoff', () => {
  it.runIf(posixOnly)('prefers the downloads folder and falls back to home when it is missing or shared', () => {
    const home = temporaryDirectory('xingmang-handoff-home-')
    const downloads = path.join(home, '下载')
    fs.mkdirSync(downloads)
    expect(resolveLinuxUpdateStagingDirectory([downloads, home], trusted)).toBe(path.join(downloads, linuxUpdateStagingFolderName))
    expect(resolveLinuxUpdateStagingDirectory([path.join(home, 'Downloads'), home], trusted)).toBe(path.join(home, linuxUpdateStagingFolderName))
    const shared = resolveLinuxUpdateStagingDirectory([downloads, home], { isForeignWritable: (target) => target === downloads })
    expect(shared).toBe(path.join(home, linuxUpdateStagingFolderName))
    expect(resolveLinuxUpdateStagingDirectory([downloads, home], { isForeignWritable: () => true })).toBeNull()
  })

  it('never uses a relative path, a dot segment or an empty entry', () => {
    const isForeignWritable = vi.fn(() => false)
    expect(resolveLinuxUpdateStagingDirectory(['', 'Downloads', '/home/a/../b', '/home/a/./c', '/x\0'], { isForeignWritable })).toBeNull()
    expect(isForeignWritable).not.toHaveBeenCalled()
  })

  it.runIf(posixOnly)('copies a complete private file into a private folder and clears only its own leftovers', async () => {
    const root = temporaryDirectory('xingmang-handoff-stage-')
    const source = path.join(root, 'xingmang-ai-manager_1.1.0_amd64.deb')
    fs.writeFileSync(source, 'new package')
    const staging = path.join(root, linuxUpdateStagingFolderName)
    fs.mkdirSync(staging, { mode: 0o755 })
    fs.chmodSync(staging, 0o755)
    fs.writeFileSync(path.join(staging, 'xingmang-ai-manager_1.0.0_amd64.deb'), 'old package')
    fs.writeFileSync(path.join(staging, '.xingmang-update-dead.partial'), 'half')
    fs.writeFileSync(path.join(staging, '照片.jpg'), 'not ours')
    fs.writeFileSync(path.join(staging, 'other-tool_2.0_amd64.deb'), 'not ours either')

    const staged = await stageLinuxUpdatePackage(source, staging, trusted)
    expect(staged).toBe(path.join(staging, 'xingmang-ai-manager_1.1.0_amd64.deb'))
    expect(fs.readFileSync(staged, 'utf8')).toBe('new package')
    expect(fs.statSync(staged).mode & 0o777).toBe(0o600)
    expect(fs.statSync(staging).mode & 0o777).toBe(0o700)
    expect(fs.readdirSync(staging).sort()).toEqual(['other-tool_2.0_amd64.deb', 'xingmang-ai-manager_1.1.0_amd64.deb', '照片.jpg'].sort())
    // A second handoff of the same version replaces the copy in place.
    fs.writeFileSync(source, 'new package, again')
    await stageLinuxUpdatePackage(source, staging, trusted)
    expect(fs.readFileSync(staged, 'utf8')).toBe('new package, again')
  })

  it.runIf(posixOnly)('creates the folder itself and refuses one it does not own or that is a link', async () => {
    const root = temporaryDirectory('xingmang-handoff-folder-')
    const source = path.join(root, 'odd name (1).deb')
    fs.writeFileSync(source, 'package')
    const created = path.join(root, 'fresh', linuxUpdateStagingFolderName)
    fs.mkdirSync(path.dirname(created))
    const staged = await stageLinuxUpdatePackage(source, created, trusted)
    expect(path.basename(staged)).toBe('xingmang-ai-manager-update.deb')
    expect(fs.statSync(created).mode & 0o777).toBe(0o700)

    const elsewhere = path.join(root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    const linked = path.join(root, 'linked')
    fs.symlinkSync(elsewhere, linked)
    await expect(stageLinuxUpdatePackage(source, linked, trusted)).rejects.toThrow()
    expect(fs.readdirSync(elsewhere)).toEqual([])

    const owned = path.join(root, 'owned')
    fs.mkdirSync(owned)
    await expect(stageLinuxUpdatePackage(source, owned, { ...trusted, geteuid: () => 4242 })).rejects.toThrow()
    expect(fs.readdirSync(owned)).toEqual([])

    await expect(stageLinuxUpdatePackage(source, path.join(root, 'shared'), { isForeignWritable: () => true })).rejects.toThrow()
    expect(fs.readdirSync(path.join(root, 'shared'))).toEqual([])
  })
})

describe('what the system opens a .deb with', () => {
  it.each([
    'snap-store_ubuntu-software-local-file.desktop',
    'snap-store_snap-store.desktop',
    'org.gnome.Software.desktop',
    'gnome-software-local-file-packagekit.desktop',
    'org.kde.discover.desktop',
    'gdebi.desktop',
    'deepin-deb-installer.desktop',
    'kylin-installer.desktop',
    'captain.desktop',
  ])('hands the package to %s', (desktopId) => {
    expect(classifyDebDefaultHandler(desktopId)).toBe('installer')
  })

  it.each([
    'org.gnome.FileRoller.desktop',
    'file-roller.desktop',
    'org.kde.ark.desktop',
    'engrampa.desktop',
    'xarchiver.desktop',
    'org.gnome.TextEditor.desktop',
    'deepin-compressor.desktop',
  ])('sends %s to the terminal instead', (desktopId) => {
    expect(classifyDebDefaultHandler(desktopId)).toBe('other')
  })

  it('sends an unknown default to the terminal too', () => {
    expect(classifyDebDefaultHandler(null)).toBe('other')
    expect(classifyDebDefaultHandler('')).toBe('other')
  })

  it('reads the desktop file id out of xdg-mime and nothing else', () => {
    expect(parseDebDefaultHandler('org.gnome.FileRoller.desktop\n')).toBe('org.gnome.FileRoller.desktop')
    expect(parseDebDefaultHandler('noise\nsnap-store_snap-store.desktop\n\n')).toBe('snap-store_snap-store.desktop')
    expect(parseDebDefaultHandler('')).toBeNull()
    expect(parseDebDefaultHandler('用于“application/vnd.debian.binary-package”的默认应用程序：org.gnome.FileRoller.desktop')).toBeNull()
    expect(parseDebDefaultHandler('$(rm -rf).desktop')).toBeNull()
  })

  it('asks xdg-mime with constant arguments, in the C locale, with a time limit', async () => {
    const execFile = vi.fn<MimeQueryExecFile>((_file, _args, _options, callback) => callback(null, 'org.gnome.FileRoller.desktop\n'))
    const env = { DISPLAY: ':0', LANG: 'zh_CN.UTF-8', LANGUAGE: 'zh_CN:zh' }
    await expect(queryDebDefaultHandler({ xdgMime: '/usr/bin/xdg-mime', env, execFile })).resolves.toBe('org.gnome.FileRoller.desktop')
    const [file, args, options] = execFile.mock.calls[0]
    expect(file).toBe('/usr/bin/xdg-mime')
    expect(args).toEqual(['query', 'default', 'application/vnd.debian.binary-package'])
    expect(options.env).toMatchObject({ DISPLAY: ':0', LANG: 'zh_CN.UTF-8', LC_ALL: 'C', LANGUAGE: '' })
    expect(options.timeout).toBeGreaterThan(0)
    expect(options.maxBuffer).toBeLessThanOrEqual(64 * 1024)
  })

  it('answers unknown when xdg-mime is missing, fails or throws', async () => {
    await expect(queryDebDefaultHandler({ xdgMime: null, env: {} })).resolves.toBeNull()
    await expect(queryDebDefaultHandler({ xdgMime: '/usr/bin/xdg-mime', env: {}, execFile: (_f, _a, _o, callback) => callback(new Error('timeout'), '') })).resolves.toBeNull()
    await expect(queryDebDefaultHandler({ xdgMime: '/usr/bin/xdg-mime', env: {}, execFile: () => { throw new Error('EACCES') } })).resolves.toBeNull()
  })
})

describe('the terminal fallback', () => {
  const commands = { sudo: '/usr/bin/sudo', apt: '/usr/bin/apt' }

  it('runs apt through sudo on the absolute package path, with every argument separate', () => {
    const plan = buildLinuxUpdateTerminalPlan({ packagePath: '/home/a/下载/星芒更新/xingmang-ai-manager_1.1.0_amd64.deb', version: '1.1.0', commands, env: { HOME: '/home/a', PATH: '/usr/bin' } })
    expect(plan.executable).toBe('/usr/bin/sudo')
    expect(plan.argv).toEqual(['-p', linuxUpdatePasswordPrompt, '/usr/bin/apt', 'install', '-y', '--allow-downgrades', '/home/a/下载/星芒更新/xingmang-ai-manager_1.1.0_amd64.deb'])
    expect(plan.workspace).toBe('/')
    expect(plan.title).toBe(linuxUpdateTerminalTitle)
    expect(plan.messages).toEqual(linuxUpdateTerminalMessages('1.1.0'))
    expect(plan.messages?.before?.[0]).toContain('1.1.0')
  })

  it.runIf(process.platform === 'linux')('keeps a hostile package path a single literal argument in the real shell', () => {
    const directory = temporaryDirectory('xingmang-handoff-terminal-')
    const recorded = path.join(directory, 'argv.txt')
    const fakeSudo = path.join(directory, 'sudo')
    fs.writeFileSync(fakeSudo, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\nexit 0\n`, { mode: 0o700 })
    const packagePath = path.join(directory, "星芒更新 $(touch pwned) 'x'.deb")
    const launcherPath = path.join(directory, 'launch.sh')
    const plan = buildLinuxUpdateTerminalPlan({ packagePath, version: '1.1.0', commands: { sudo: fakeSudo, apt: '/usr/bin/apt' }, env: { HOME: directory, PATH: '/usr/bin:/bin' } })
    fs.writeFileSync(launcherPath, buildLinuxTerminalScript({ ...plan, launcherPath }), { mode: 0o600 })
    const stdout = execFileSync('/bin/sh', [launcherPath], { env: { PATH: '/usr/bin:/bin' }, input: '\n', encoding: 'utf8' })
    expect(fs.readFileSync(recorded, 'utf8').split('\n').slice(0, 7)).toEqual(['-p', linuxUpdatePasswordPrompt, '/usr/bin/apt', 'install', '-y', '--allow-downgrades', packagePath])
    expect(fs.existsSync(path.join(directory, 'pwned'))).toBe(false)
    expect(fs.existsSync(path.join('/', 'pwned'))).toBe(false)
    for (const line of linuxUpdateTerminalMessages('1.1.0').before ?? []) expect(stdout).toContain(line)
    expect(stdout).toContain(linuxUpdateTerminalMessages('1.1.0').success[0])
  })
})

describe('remembering a handoff', () => {
  it.runIf(posixOnly)('round-trips the record through the data folder and clears it', async () => {
    const directory = temporaryDirectory('xingmang-handoff-record-')
    const store = createLinuxUpdateHandoffRecordStore({ filePath: path.join(directory, 'linux-update-handoff.json') })
    expect(store.read()).toBeNull()
    const record: LinuxUpdateHandoffRecord = { targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'installer', stagedPath: '/home/a/下载/星芒更新/xingmang-ai-manager_1.1.0_amd64.deb' }
    await store.write(record)
    expect(store.read()).toEqual(record)
    await store.clear()
    expect(store.read()).toBeNull()
  })

  it('rejects a record it did not write', () => {
    const good = { version: 1, targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'terminal', stagedPath: null }
    expect(parseLinuxUpdateHandoffRecord(JSON.stringify(good))).toEqual({ targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'terminal', stagedPath: null })
    expect(parseLinuxUpdateHandoffRecord(JSON.stringify({ ...good, route: 'shell' }))).toBeNull()
    expect(parseLinuxUpdateHandoffRecord(JSON.stringify({ ...good, targetVersion: '../1' }))).toBeNull()
    expect(parseLinuxUpdateHandoffRecord(JSON.stringify({ ...good, fromVersion: 3 }))).toBeNull()
    expect(parseLinuxUpdateHandoffRecord(JSON.stringify({ ...good, stagedPath: 'relative.deb' }))?.stagedPath).toBeNull()
    expect(parseLinuxUpdateHandoffRecord('not json')).toBeNull()
    expect(parseLinuxUpdateHandoffRecord(null)).toBeNull()
  })

  it('calls the update not installed only when the same version was handed over and the app did not change', () => {
    const record: LinuxUpdateHandoffRecord = { targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'installer', stagedPath: null }
    expect(resolvePreviousLinuxHandoff(record, '1.1.0', '1.0.0')).toBe('installer')
    expect(resolvePreviousLinuxHandoff({ ...record, route: 'terminal' }, '1.1.0', '1.0.0')).toBe('terminal')
    expect(resolvePreviousLinuxHandoff(record, '1.2.0', '1.0.0')).toBeNull()
    expect(resolvePreviousLinuxHandoff(record, '1.1.0', '1.1.0')).toBeNull()
    expect(resolvePreviousLinuxHandoff(record, '1.1.0', '0.9.0')).toBeNull()
    expect(resolvePreviousLinuxHandoff(null, '1.1.0', '1.0.0')).toBeNull()
  })

  it('tells the user which window comes next time, and names a rollback as one', () => {
    expect(previousLinuxHandoffFailureMessage('installer', '1.1.0', false)).toBe('上次已打开安装窗口，但新版本 1.1.0 未安装成功。请点击「安装新版本」重试，本次将改用命令窗口完成安装。')
    expect(previousLinuxHandoffFailureMessage('terminal', '1.1.0', false)).toBe('上次已打开命令窗口，但新版本 1.1.0 未安装成功。请点击「安装新版本」重试，并在命令窗口中输入开机密码；如仍无法安装，请联系客服。')
    expect(previousLinuxHandoffFailureMessage('installer', '0.9.0', true)).toContain('但建议回退的 0.9.0 版未安装成功')
  })

  it.runIf(posixOnly)('removes the copy left in the staging folder once the app version changed', async () => {
    const root = temporaryDirectory('xingmang-handoff-cleanup-')
    const staging = path.join(root, linuxUpdateStagingFolderName)
    fs.mkdirSync(staging, { mode: 0o700 })
    const staged = path.join(staging, 'xingmang-ai-manager_1.1.0_amd64.deb')
    fs.writeFileSync(staged, 'package')
    const records = memoryRecords({ targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'terminal', stagedPath: staged })

    await expect(cleanupFinishedLinuxHandoff({ store: records, currentVersion: '1.0.0', stagingDirectory: () => staging })).resolves.toBe(false)
    expect(fs.existsSync(staged)).toBe(true)

    await expect(cleanupFinishedLinuxHandoff({ store: records, currentVersion: '1.1.0', stagingDirectory: () => staging })).resolves.toBe(true)
    expect(fs.existsSync(staged)).toBe(false)
    expect(fs.existsSync(staging)).toBe(false)
    expect(records.current).toBeNull()
  })

  it.runIf(posixOnly)('never deletes a recorded path outside the staging folder or a folder that still holds other files', async () => {
    const root = temporaryDirectory('xingmang-handoff-cleanup-guard-')
    const staging = path.join(root, linuxUpdateStagingFolderName)
    fs.mkdirSync(staging, { mode: 0o700 })
    fs.writeFileSync(path.join(staging, '照片.jpg'), 'keep')
    const outside = path.join(root, 'xingmang-ai-manager_1.1.0_amd64.deb')
    fs.writeFileSync(outside, 'keep')
    const records = memoryRecords({ targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'installer', stagedPath: outside })
    await cleanupFinishedLinuxHandoff({ store: records, currentVersion: '1.1.0', stagingDirectory: () => staging })
    expect(fs.existsSync(outside)).toBe(true)
    expect(fs.existsSync(staging)).toBe(true)
    expect(records.current).toBeNull()

    const notOurs = path.join(staging, 'notes.deb')
    fs.writeFileSync(notOurs, 'keep')
    const again = memoryRecords({ targetVersion: '1.1.0', fromVersion: '1.0.0', route: 'installer', stagedPath: notOurs })
    await cleanupFinishedLinuxHandoff({ store: again, currentVersion: '1.1.0', stagingDirectory: () => staging })
    expect(fs.existsSync(notOurs)).toBe(true)
  })
})

describe('handing the package over', () => {
  const sha512 = 'signed-digest'
  const version = '1.1.0'
  const commands = { sudo: '/usr/bin/sudo', apt: '/usr/bin/apt' }

  function fixture(overrides: Partial<LinuxUpdateHandoffDependencies> = {}) {
    const root = temporaryDirectory('xingmang-handoff-run-')
    const cache = path.join(root, '.cache', 'xingmang-ai-manager-updater', 'pending')
    fs.mkdirSync(cache, { recursive: true })
    const source = path.join(cache, 'xingmang-ai-manager_1.1.0_amd64.deb')
    fs.writeFileSync(source, 'package')
    const staging = path.join(root, '下载', linuxUpdateStagingFolderName)
    fs.mkdirSync(path.dirname(staging))
    const records = memoryRecords()
    const dependencies: LinuxUpdateHandoffDependencies = {
      currentVersion: '1.0.0',
      env: { HOME: root, PATH: '/usr/bin:/bin' },
      stagingDirectory: staging,
      stagingProbe: trusted,
      verifyDigest: vi.fn(async () => true),
      installerAvailable: true,
      openWithInstaller: vi.fn(async () => undefined),
      queryDefaultHandler: vi.fn(async () => 'snap-store_ubuntu-software-local-file.desktop'),
      terminalCommands: commands,
      launchTerminal: vi.fn(async () => undefined),
      revealInFolder: vi.fn(() => true),
      records,
      log: vi.fn(),
      ...overrides,
    }
    return { source, staged: path.join(staging, 'xingmang-ai-manager_1.1.0_amd64.deb'), staging, records, dependencies }
  }

  it.runIf(posixOnly)('gives a recognised installer the verified copy outside the hidden cache folder', async () => {
    const { source, staged, records, dependencies } = fixture()
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).resolves.toBe('installer')
    expect(dependencies.verifyDigest).toHaveBeenCalledWith(staged, sha512)
    expect(dependencies.openWithInstaller).toHaveBeenCalledWith(staged)
    expect(staged.split('/')).not.toContain('.cache')
    expect(dependencies.launchTerminal).not.toHaveBeenCalled()
    expect(records.current).toEqual({ targetVersion: version, fromVersion: '1.0.0', route: 'installer', stagedPath: staged })
  })

  it.runIf(posixOnly)('opens a terminal instead when the default is an archive manager', async () => {
    const { source, staged, records, dependencies } = fixture({ queryDefaultHandler: vi.fn(async () => 'org.gnome.FileRoller.desktop') })
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).resolves.toBe('terminal')
    expect(dependencies.openWithInstaller).not.toHaveBeenCalled()
    const plan = vi.mocked(dependencies.launchTerminal).mock.calls[0][0] as LinuxTerminalLaunchPlan
    expect(plan.argv.at(-1)).toBe(staged)
    expect(records.current?.route).toBe('terminal')
  })

  it.runIf(posixOnly)('goes straight to the terminal when the installer window already failed for this version', async () => {
    const { source, dependencies, records } = fixture()
    records.current = { targetVersion: version, fromVersion: '1.0.0', route: 'installer', stagedPath: null }
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).resolves.toBe('terminal')
    expect(dependencies.queryDefaultHandler).not.toHaveBeenCalled()
    expect(dependencies.openWithInstaller).not.toHaveBeenCalled()
  })

  it.runIf(posixOnly)('falls back to the terminal when the installer does not open', async () => {
    const { source, dependencies } = fixture({ openWithInstaller: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'UPDATE_SYSTEM_INSTALLER_FAILED' }) }) })
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).resolves.toBe('terminal')
  })

  it.runIf(posixOnly).each(['digest', 'default handler', 'installer', 'terminal'])('stops after the %s revokes permission and removes only the staged copy', async (step) => {
    let allowed = true
    const { source, staged, dependencies, records } = fixture({
      verifyDigest: vi.fn(async () => {
        if (step === 'digest') allowed = false
        return true
      }),
      queryDefaultHandler: vi.fn(async () => {
        if (step === 'default handler') allowed = false
        return 'snap-store_ubuntu-software-local-file.desktop'
      }),
      openWithInstaller: vi.fn(async () => {
        if (step === 'installer') allowed = false
        throw new Error('installer failed')
      }),
      launchTerminal: vi.fn(async () => {
        if (step === 'terminal') allowed = false
        throw new Error('terminal failed')
      }),
    })

    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version, canLaunch: () => allowed }, dependencies))
      .rejects.toMatchObject({ code: 'UPDATE_HANDOFF_CANCELLED' })
    expect(dependencies.queryDefaultHandler).toHaveBeenCalledTimes(step === 'digest' ? 0 : 1)
    expect(dependencies.openWithInstaller).toHaveBeenCalledTimes(step === 'installer' || step === 'terminal' ? 1 : 0)
    expect(dependencies.launchTerminal).toHaveBeenCalledTimes(step === 'terminal' ? 1 : 0)
    expect(dependencies.revealInFolder).not.toHaveBeenCalled()
    expect(records.current).toBeNull()
    expect(fs.existsSync(staged)).toBe(false)
    expect(fs.readFileSync(source, 'utf8')).toBe('package')
  })

  it.each(['digest', 'terminal'])('never opens another window for an unstaged package cancelled during the %s', async (step) => {
    let allowed = true
    const canLaunch = () => allowed
    const { dependencies, records } = fixture({
      stagingDirectory: null,
      lstat: () => ({ isFile: () => true, nlink: 1 }) as fs.Stats,
      verifyDigest: vi.fn(async () => {
        if (step === 'digest') allowed = false
        return true
      }),
      launchTerminal: vi.fn(async () => {
        allowed = false
        throw new Error('terminal failed')
      }),
    })
    const update = { path: '/home/a/.cache/update.deb', sha512, version, canLaunch }

    await expect(handOffLinuxUpdatePackage(update, dependencies)).rejects.toMatchObject({ code: 'UPDATE_HANDOFF_CANCELLED' })
    expect(dependencies.openWithInstaller).not.toHaveBeenCalled()
    expect(dependencies.launchTerminal).toHaveBeenCalledTimes(step === 'terminal' ? 1 : 0)
    if (step === 'terminal') expect(dependencies.launchTerminal).toHaveBeenCalledWith(expect.objectContaining({ canLaunch }))
    expect(dependencies.revealInFolder).not.toHaveBeenCalled()
    expect(records.current).toBeNull()
  })

  it('never hands the hidden cache copy to the installer when the copy could not be made', async () => {
    const source = '/home/a/.cache/xingmang-ai-manager-updater/pending/xingmang-ai-manager_1.1.0_amd64.deb'
    const records = memoryRecords()
    const dependencies: LinuxUpdateHandoffDependencies = {
      currentVersion: '1.0.0',
      env: { HOME: '/home/a', PATH: '/usr/bin' },
      stagingDirectory: null,
      verifyDigest: vi.fn(async () => true),
      installerAvailable: true,
      openWithInstaller: vi.fn(async () => undefined),
      queryDefaultHandler: vi.fn(async () => 'snap-store_snap-store.desktop'),
      terminalCommands: commands,
      launchTerminal: vi.fn(async () => undefined),
      revealInFolder: vi.fn(() => true),
      records,
      log: vi.fn(),
      lstat: () => ({ isFile: () => true, nlink: 1 }) as fs.Stats,
    }
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).resolves.toBe('terminal')
    expect(dependencies.verifyDigest).toHaveBeenCalledWith(source, sha512)
    expect(dependencies.openWithInstaller).not.toHaveBeenCalled()
    expect(vi.mocked(dependencies.launchTerminal).mock.calls[0][0].argv.at(-1)).toBe(source)
    expect(records.current).toMatchObject({ route: 'terminal', stagedPath: null })
  })

  it.runIf(posixOnly)('stops before any window and drops the copy when it no longer matches the signed digest', async () => {
    const { source, staged, records, dependencies } = fixture({ verifyDigest: vi.fn(async () => false) })
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies))
      .rejects.toMatchObject({ code: 'UPDATE_PACKAGE_CHANGED', message: updatePackageChangedMessage })
    expect(fs.existsSync(staged)).toBe(false)
    expect(dependencies.openWithInstaller).not.toHaveBeenCalled()
    expect(dependencies.launchTerminal).not.toHaveBeenCalled()
    expect(dependencies.revealInFolder).not.toHaveBeenCalled()
    expect(records.current).toBeNull()
  })

  it.runIf(posixOnly)('sends a package that vanished during the check back to download', async () => {
    const { source, dependencies } = fixture({ verifyDigest: vi.fn(async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) }) })
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).rejects.toMatchObject({ code: 'UPDATE_PACKAGE_PATH_MISSING' })
  })

  it.runIf(posixOnly)('opens the folder and explains a manual install when no window comes up', async () => {
    const { source, staged, records, dependencies } = fixture({
      queryDefaultHandler: vi.fn(async () => null),
      launchTerminal: vi.fn(async () => { throw new Error('no terminal') }),
    })
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies))
      .rejects.toMatchObject({ code: 'UPDATE_SYSTEM_INSTALLER_FAILED', message: systemInstallerRevealedMessage })
    expect(dependencies.revealInFolder).toHaveBeenCalledWith(staged)
    expect(fs.existsSync(staged)).toBe(true)
    expect(records.current).toBeNull()

    const missingTools = fixture({ queryDefaultHandler: vi.fn(async () => null), terminalCommands: null, installerAvailable: false })
    await expect(handOffLinuxUpdatePackage({ path: missingTools.source, sha512, version }, missingTools.dependencies))
      .rejects.toMatchObject({ code: 'UPDATE_SYSTEM_INSTALLER_MISSING', message: systemInstallerRevealedMessage })
    expect(missingTools.dependencies.launchTerminal).not.toHaveBeenCalled()
  })

  it.runIf(posixOnly)('still reports the handoff when the record cannot be written', async () => {
    const { source, dependencies, records } = fixture()
    records.write.mockRejectedValueOnce(new Error('disk full'))
    await expect(handOffLinuxUpdatePackage({ path: source, sha512, version }, dependencies)).resolves.toBe('installer')
    expect(dependencies.log).toHaveBeenCalledWith('warn', 'install.handoff.record-failed', expect.any(String), expect.anything())
  })
})
