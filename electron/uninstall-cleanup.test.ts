import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readMainWiringSource } from './bootstrap/main-source.test-support'
import { accelerationProxyJournalPath } from './acceleration-development-host'
import { windowsAppUserModelId } from './login-launch'
import { createMailStore } from './mail/mail-store'
import { providerBaseUrls } from './catalog'
import { inspectManagedCliHookTargets, inspectProviderConfig, providerConfigPaths, saveProviderConfig } from './config-files'
import { readRemovedCliHooks, removedCliHooksRecordPath } from './removed-cli-hooks'
import { activeRelocatedFolderPolicy, setRelocatedFolderPolicy } from './relocated-folders'
import { resolvePackagedLaunchArguments } from './security'
import { uninstallCleanupArgument, uninstallClearLoginArgument } from './uninstall-cleanup-entry'
import {
  clearLoginAndRemoteRecords,
  clearCodexRemoteRecords,
  clearLoginRecords,
  clearUpdaterCache,
  codexRemoteDirectoryName,
  remoteControlDirectoryName,
  describeCleanupFailure,
  hasProxyRecoveryRecords,
  inspectUninstallAccount,
  loginRecordFiles,
  parseUninstallAccountProbe,
  removeCliHooksFromConfigs,
  removeCliHooksRememberingRestore,
  resolveUpdaterCacheDirectory,
  runUninstallCleanup,
  startUninstallCleanup,
  uninstallCleanupExitCodes as codes,
  uninstallProviderConfigRoots,
  updaterCacheDirectoryName,
} from './uninstall-cleanup'

const temporaryDirectories: string[] = []

// Without this the real probe starts PowerShell on the Windows shard.
async function sameAccount(): Promise<'same'> {
  return 'same'
}

// Keeps the real cleanup away from the tool configs of the machine running the tests.
function noConfigs(): boolean {
  return true
}

// Likewise for the update installers electron-updater keeps on that machine.
async function noUpdaterCache(): Promise<boolean> {
  return true
}

function temporaryDataDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-uninstall-cleanup-'))
  temporaryDirectories.push(directory)
  return directory
}

function writeRecord(root: string, name: string, data = 'fixture'): string {
  const file = path.join(root, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
  return file
}

const encryptedReport = Buffer.from('v10' + 'simulated ciphertext').toString('base64')

function cleanupFixture() {
  const profile = temporaryDataDirectory()
  const home = temporaryDataDirectory()
  const app = {
    isPackaged: true,
    getPath: (name: string) => name === 'home' ? home : profile,
    setAppUserModelId: vi.fn(),
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: vi.fn(),
  }
  const run = (clear: boolean, account: 'same' | 'other' | 'unknown' | 'error' = 'same', details = false) => new Promise<number>((resolve) => {
    const argv = ['app.exe', ...(details ? ['xingmang-record-status-v1'] : []), uninstallCleanupArgument, ...(clear ? [uninstallClearLoginArgument] : [])]
    expect(resolvePackagedLaunchArguments(argv, 'win32').action).toBe('start')
    startUninstallCleanup(app as never, resolve, undefined, argv, async () => {
      if (account === 'error') throw new Error('probe failed')
      return account
    }, noConfigs, noUpdaterCache)
  })
  return { home, profile, run }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('uninstall cleanup', () => {
  it('reads the recovery journal the acceleration worker writes', () => {
    const dataDirectory = temporaryDataDirectory()
    const journalPath = accelerationProxyJournalPath(dataDirectory)
    expect(journalPath).toBe(path.join(dataDirectory, 'acceleration-development', 'proxy-lease.json'))
    expect(hasProxyRecoveryRecords(journalPath)).toBe(false)
    fs.mkdirSync(path.dirname(journalPath))
    expect(hasProxyRecoveryRecords(journalPath)).toBe(false)
    fs.writeFileSync(`${journalPath}.lock`, '{}')
    expect(hasProxyRecoveryRecords(journalPath)).toBe(true)
    fs.rmSync(`${journalPath}.lock`)
    fs.writeFileSync(journalPath, '{}')
    expect(hasProxyRecoveryRecords(journalPath)).toBe(true)
  })

  it('skips proxy recovery on a machine that never handed the system proxy to acceleration', async () => {
    const recoverProxy = vi.fn(async () => undefined)
    const removeLoginItem = vi.fn(() => true)
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), recoverProxy, removeLoginItem,
    })).resolves.toBe(0)
    expect(removeLoginItem).toHaveBeenCalledTimes(1)
    expect(recoverProxy).not.toHaveBeenCalled()
  })

  it('replays the recovery journal left behind by the killed worker', async () => {
    const dataDirectory = temporaryDataDirectory()
    const recoverProxy = vi.fn(async () => undefined)
    await expect(runUninstallCleanup({
      dataDirectory, recoverProxy, removeLoginItem: () => true, proxyRecordsExist: () => true,
    })).resolves.toBe(0)
    expect(recoverProxy).toHaveBeenCalledWith(accelerationProxyJournalPath(dataDirectory))
  })

  it('removes the login item even when proxy recovery fails', async () => {
    const order: string[] = []
    const report = vi.fn()
    const code = await runUninstallCleanup({
      report,
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => { order.push('login'); return true },
      recoverProxy: async () => { order.push('proxy'); throw new Error('系统代理恢复未确认，恢复记录已保留。') },
    })
    expect(code).toBe(codes.proxyNotRestored)
    expect(order).toEqual(['login', 'proxy'])
    expect(report).toHaveBeenCalledWith('proxy: 系统代理恢复未确认，恢复记录已保留。')
  })

  it('reports the cause chain without stacks so a hidden command failure can be told apart', () => {
    const cause = new Error('命令超时')
    expect(describeCleanupFailure(new Error('Windows 系统代理操作未完成，请重试。', { cause })))
      .toBe('Windows 系统代理操作未完成，请重试。 <- 命令超时')
    expect(describeCleanupFailure('boom')).toBe('未知错误')
  })

  it('still attempts proxy recovery when the login item cannot be removed', async () => {
    for (const removeLoginItem of [() => false, () => { throw new Error('registry denied') }]) {
      const recoverProxy = vi.fn(async () => undefined)
      await expect(runUninstallCleanup({
        dataDirectory: temporaryDataDirectory(), proxyRecordsExist: () => true, recoverProxy, removeLoginItem,
      })).resolves.toBe(codes.loginItemRemains)
      expect(recoverProxy).toHaveBeenCalledTimes(1)
    }
  })

  it('treats a synchronous recovery failure like a rejected one', async () => {
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => true,
      recoverProxy: () => { throw new Error('系统代理恢复记录必须使用绝对路径。') },
    })).resolves.toBe(codes.proxyNotRestored)
  })

  it('gives up on a recovery that never settles so the uninstaller cannot hang', async () => {
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => false,
      recoverProxy: () => new Promise<void>(() => undefined),
      timeoutMs: 5,
    })).resolves.toBe(codes.proxyNotRestored | codes.timedOut | codes.loginItemRemains)
  })

  it('does nothing from a development checkout, whose login item name is the installed app\'s', () => {
    const app = {
      isPackaged: false,
      getPath: vi.fn(() => temporaryDataDirectory()),
      setAppUserModelId: vi.fn(),
      getLoginItemSettings: vi.fn(),
      setLoginItemSettings: vi.fn(),
    }
    const exit = vi.fn()
    startUninstallCleanup(app as never, exit)
    expect(exit).toHaveBeenCalledWith(codes.unsupported)
    expect(app.setAppUserModelId).not.toHaveBeenCalled()
    expect(app.setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('follows no relocated folder while it cleans up elevated', async () => {
    // Whatever might have switched it on earlier in the process (I8).
    setRelocatedFolderPolicy({ homeDirectories: [os.homedir()], acceptsTarget: () => true })
    try {
      const app = {
        isPackaged: true,
        getPath: vi.fn(() => temporaryDataDirectory()),
        setAppUserModelId: vi.fn(),
        getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
        setLoginItemSettings: vi.fn(),
      }
      const exited = new Promise<number>((resolve) => startUninstallCleanup(app as never, resolve, undefined, undefined, sameAccount, noConfigs, noUpdaterCache))
      expect(activeRelocatedFolderPolicy()).toBeNull()
      await expect(exited).resolves.toBe(0)
    } finally {
      setRelocatedFolderPolicy(null)
    }
  })

  it('names the login item exactly as the desktop process does before removing it', async () => {
    const calls: string[] = []
    const app = {
      isPackaged: true,
      getPath: vi.fn(() => temporaryDataDirectory()),
      setAppUserModelId: vi.fn((id: string) => { calls.push(`aumid:${id}`) }),
      getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
      setLoginItemSettings: vi.fn((value: { openAtLogin: boolean }) => { calls.push(`login:${value.openAtLogin}`) }),
    }
    const exited = new Promise<number>((resolve) => startUninstallCleanup(app as never, resolve, undefined, undefined, sameAccount, noConfigs, noUpdaterCache))
    await expect(exited).resolves.toBe(0)
    expect(app.getPath).toHaveBeenCalledWith('userData')
    expect(calls).toEqual([`aumid:${windowsAppUserModelId}`, 'login:false'])
  })

  it('lists exactly the files the account stores keep a login in', () => {
    const dataDirectory = temporaryDataDirectory()
    const backup = 'realm-accounts-v2.dat.unreadable-1790000000000-0f2a6c1e-7b1d-4c55-9a51-2f4f3f0b1c2d.bak'
    expect(loginRecordFiles(dataDirectory, [
      backup, 'realm-accounts-v2.dat', 'managed-cli-keys.dat', 'chat-group-keys.dat', 'settings.json', 'realm-accounts-v2.dat.unreadable-x.bak.tmp',
    ])).toEqual([
      path.join(dataDirectory, 'account-session.dat'),
      path.join(dataDirectory, 'saved-accounts.dat'),
      path.join(dataDirectory, 'realm-accounts-v2.dat'),
      path.join(dataDirectory, 'account-credentials.dat'),
      path.join(dataDirectory, backup),
      path.join(dataDirectory, 'realms', 'api-account', 'account-credentials.dat'),
    ])
    // A rename in any store would otherwise leave that login on disk with the box ticked.
    const main = readMainWiringSource()
    expect(main).toContain("new AccountSessionStore(path.join(managerDataDirectory, 'account-session.dat')")
    expect(main).toContain("new SavedAccountsStore(path.join(managerDataDirectory, 'saved-accounts.dat')")
    expect(main).toContain("new AccountCredentialStore(path.join(roots.rootDirectory, 'account-credentials.dat')")
    const vault = fs.readFileSync(path.join(__dirname, 'realm-account-vault-file.ts'), 'utf8')
    expect(vault).toContain("path.join(userDataDirectory, 'realm-accounts-v2.dat')")
    expect(vault).toContain('`realm-accounts-v2.dat.unreadable-${Date.now()}-${randomUUID()}.bak`')
    const roots = fs.readFileSync(path.join(__dirname, 'realm-data-roots.ts'), 'utf8')
    expect(roots).toContain("path.join(managerRoot, 'realms', 'api-account')")
  })

  it('clears the login records and leaves keys, settings and everything else alone', async () => {
    const dataDirectory = temporaryDataDirectory()
    const backup = 'realm-accounts-v2.dat.unreadable-1-a.bak'
    const login = ['account-session.dat', 'saved-accounts.dat', 'realm-accounts-v2.dat', 'account-credentials.dat', backup]
    const kept = ['managed-cli-keys.dat', 'chat-group-keys.dat', 'settings.json']
    for (const name of [...login, ...kept]) fs.writeFileSync(path.join(dataDirectory, name), name)
    fs.mkdirSync(path.join(dataDirectory, 'realms', 'api-account'), { recursive: true })
    fs.writeFileSync(path.join(dataDirectory, 'realms', 'api-account', 'account-credentials.dat'), 'api')
    fs.writeFileSync(path.join(dataDirectory, 'realms', 'api-account', 'managed-cli-keys.dat'), 'api keys')

    await expect(clearLoginRecords(dataDirectory)).resolves.toBe(true)
    expect(fs.readdirSync(dataDirectory).sort()).toEqual([...kept, 'realms'].sort())
    expect(fs.readdirSync(path.join(dataDirectory, 'realms', 'api-account'))).toEqual(['managed-cli-keys.dat'])
  })

  it('treats a machine that never logged in as already clear', async () => {
    await expect(clearLoginRecords(temporaryDataDirectory())).resolves.toBe(true)
    await expect(clearLoginRecords(path.join(temporaryDataDirectory(), 'never-started'))).resolves.toBe(true)
  })

  it('refuses a linked login file but still clears the others', async () => {
    const dataDirectory = temporaryDataDirectory()
    const elsewhere = path.join(temporaryDataDirectory(), 'someone-elses.dat')
    fs.writeFileSync(elsewhere, 'not ours')
    // A hard link needs no privilege on Windows, and the elevated uninstaller
    // must not delete through one (I8).
    fs.linkSync(elsewhere, path.join(dataDirectory, 'account-session.dat'))
    fs.writeFileSync(path.join(dataDirectory, 'saved-accounts.dat'), 'saved')
    const report = vi.fn()

    await expect(clearLoginRecords(dataDirectory, report)).resolves.toBe(false)
    expect(fs.existsSync(path.join(dataDirectory, 'saved-accounts.dat'))).toBe(false)
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('not ours')
    expect(report).toHaveBeenCalledWith('login records: 登录记录必须是单链接普通文件')
  })

  it('leaves both realms, legacy local storage, in-flight work and media recovery records byte-for-byte intact', async () => {
    const root = temporaryDataDirectory()
    const dataDirectory = path.join(root, 'profile')
    const files: Record<string, string> = {
      'profile/chat-history/xm-account%3A7/index.json': '{"cleared":true,"threads":[]}',
      'profile/chat-history/api-account%3A7/thread.json': '{"title":"other site"}',
      'profile/Local Storage/leveldb/000003.log': 'legacy chats and videos',
      'profile/video-projects/0123456789abcdef0123456789abcdef/p-rainy-cat.json': '{"project":"missing"}',
      'profile/managed-cli-keys.dat': 'keep',
      'XingmangAI/asset.png': 'old output',
      '星芒画布/project.xingcanvas': 'old project',
      'custom folder/input.png': 'user asset',
      'media/.xingmang-media-root.json': '{"version":1}',
      'old media/.xingmang-media-root.json': '{"version":1}',
    }
    for (const realm of ['xm-account', 'api-account']) {
      const old = realm === 'xm-account' ? 'profile' : 'profile/realms/api-account'
      const owner = `${realm}/user-7`
      files[`${old}/canvas-projects/user-7/project.json`] = '{"lastOpenedAt":"old"}'
      files[`${old}/ai-unsaved-images/user-7/${'a'.repeat(64)}.png`] = 'pending image'
      files[`${old}/canvas-video-tasks/user-7/video-tasks.json`] = '{broken'
      files[`${old}/chat-video-tasks/user-7/video-tasks.json`] = '{"finished":[]}'
      files[`profile/media-roots/v1/${owner}/roots.json`] = '{"generation":2}'
      files[`profile/media-roots/v1/${owner}/transaction.json`] = 'moving'
      files[`profile/recovery-inbox/v1/${owner}/state.json`] = 'pending'
      files[`profile/recovery-inbox/v1/${owner}/records/ab/ab.json`] = 'receipt'
      files[`profile/budget/v1/${owner}/ledger.json`] = 'budget'
      files[`media/${owner}/copies/v1/copied/asset.png`] = 'confirmed copy'
      files[`media/${owner}/requests/v1/project/ab/ab.json`] = 'pending request'
      files[`media/${owner}/stash/v1/project/ab/file.png`] = 'staged asset'
      files[`old media/${owner}/recovered/v1/id/asset.png`] = 'previous root'
    }
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(root, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, contents, { mode: 0o400 })
    }
    const before = fs.readdirSync(root, { recursive: true }).sort()
    fs.writeFileSync(path.join(dataDirectory, 'account-session.dat'), 'session')
    fs.writeFileSync(path.join(dataDirectory, 'realms', 'api-account', 'account-credentials.dat'), 'api')
    fs.mkdirSync(path.join(dataDirectory, 'codex-remote'))
    fs.writeFileSync(path.join(dataDirectory, 'codex-remote', 'credential-feishu.bin'), 'enc')

    await expect(clearLoginAndRemoteRecords(dataDirectory)).resolves.toBe(true)
    await expect(clearLoginAndRemoteRecords(dataDirectory)).resolves.toBe(true)
    expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(before)
    for (const [name, contents] of Object.entries(files)) {
      expect(fs.readFileSync(path.join(root, name))).toEqual(Buffer.from(contents))
    }
  })

  it('preserves arbitrary old history bytes even under names used for login records', async () => {
    const root = temporaryDataDirectory()
    const names = fc.constantFrom('account-session.dat', 'account-credentials.dat', 'realm-accounts-v2.dat.unreadable-1-a.bak')
    const folders = fc.constantFrom('chat-history', 'video-projects', 'Local Storage', 'canvas-projects')
    await fc.assert(fc.asyncProperty(folders, names, fc.uint8Array(), async (folder, name, bytes) => {
      const history = path.join(root, folder, 'scope')
      fs.mkdirSync(history, { recursive: true })
      fs.writeFileSync(path.join(history, name), bytes)
      fs.writeFileSync(path.join(root, name), 'login')
      await expect(clearLoginAndRemoteRecords(root)).resolves.toBe(true)
      expect(fs.existsSync(path.join(root, name))).toBe(false)
      expect(fs.readFileSync(path.join(history, name))).toEqual(Buffer.from(bytes))
    }), { numRuns: 12 })
  })

  it('does not traverse linked history or legacy local storage while clearing login', async () => {
    const dataDirectory = temporaryDataDirectory()
    const elsewhere = temporaryDataDirectory()
    fs.writeFileSync(path.join(elsewhere, 'someone-elses.json'), 'not ours')
    const history = path.join(dataDirectory, 'chat-history', 'scope')
    fs.mkdirSync(history, { recursive: true })
    fs.linkSync(path.join(elsewhere, 'someone-elses.json'), path.join(history, 'hard-linked.json'))
    fs.writeFileSync(path.join(history, 'ours.json'), 'ours')
    fs.mkdirSync(path.join(dataDirectory, 'Local Storage'))
    fs.symlinkSync(elsewhere, path.join(dataDirectory, 'Local Storage', 'leveldb'), 'junction')
    fs.symlinkSync(elsewhere, path.join(dataDirectory, 'video-projects'), 'junction')
    const report = vi.fn()

    await expect(clearLoginAndRemoteRecords(dataDirectory, report)).resolves.toBe(true)
    expect(fs.readdirSync(history).sort()).toEqual(['hard-linked.json', 'ours.json'])
    expect(fs.lstatSync(path.join(dataDirectory, 'Local Storage', 'leveldb')).isSymbolicLink()).toBe(true)
    expect(fs.lstatSync(path.join(dataDirectory, 'video-projects')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(elsewhere, 'someone-elses.json'), 'utf8')).toBe('not ours')
    expect(report).not.toHaveBeenCalled()
  })

  it('still clears remote credentials after refusing a linked login file without touching history', async () => {
    const dataDirectory = temporaryDataDirectory()
    const history = path.join(dataDirectory, 'chat-history')
    const remote = path.join(dataDirectory, 'codex-remote')
    fs.mkdirSync(history)
    fs.mkdirSync(remote)
    fs.writeFileSync(path.join(history, 'index.json'), 'keep')
    fs.linkSync(path.join(history, 'index.json'), path.join(dataDirectory, 'account-session.dat'))
    fs.writeFileSync(path.join(remote, 'credential-weixin.bin'), 'enc')

    await expect(clearLoginAndRemoteRecords(dataDirectory)).resolves.toEqual({ remaining: ['星芒账号和密码'] })
    expect(fs.existsSync(remote)).toBe(false)
    expect(fs.readFileSync(path.join(history, 'index.json'), 'utf8')).toBe('keep')
  })

  it('names the Codex remote folder bootstrap/codex-remote.ts writes and disposes remote control on Mac uninstall', () => {
    const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap', 'codex-remote.ts'), 'utf8')
    expect(bootstrap).toContain("path.join(options.managerDataDirectory, 'codex-remote')")
    expect(codexRemoteDirectoryName).toBe('codex-remote')
    const current = fs.readFileSync(path.join(__dirname, 'bootstrap', 'ui-domains', 'remote-control.ts'), 'utf8')
    expect(current).toContain("path.join(userDataDirectory, 'remote-control')")
    expect(remoteControlDirectoryName).toBe('remote-control')
    const main = readMainWiringSource()
    expect(main).toContain('codexRemote.dispose()')
    expect(main).toContain('return clearLoginAndRemoteRecords(managerDataDirectory, report)')
  })

  it('clears the Codex remote credentials, pairing settings and staged images while leaving everything else alone', async () => {
    const dataDirectory = temporaryDataDirectory()
    const remoteImages = path.join(dataDirectory, 'codex-remote', 'images')
    fs.mkdirSync(remoteImages, { recursive: true })
    fs.writeFileSync(path.join(dataDirectory, 'codex-remote', 'settings.json'), '{"version":1}')
    fs.writeFileSync(path.join(dataDirectory, 'codex-remote', 'credential-feishu.bin'), 'enc-feishu')
    fs.writeFileSync(path.join(dataDirectory, 'codex-remote', 'credential-weixin.bin'), 'enc-weixin')
    fs.writeFileSync(path.join(remoteImages, '0123456789abcdef0123456789abcdef.png'), 'img')
    fs.mkdirSync(path.join(dataDirectory, 'remote-control'))
    fs.writeFileSync(path.join(dataDirectory, 'remote-control', 'state.json'), '{"version":1}')
    fs.writeFileSync(path.join(dataDirectory, 'managed-cli-keys.dat'), 'keys')
    fs.writeFileSync(path.join(dataDirectory, 'settings.json'), '{}')

    await expect(clearCodexRemoteRecords(dataDirectory)).resolves.toBe(true)
    expect(fs.readdirSync(dataDirectory).sort()).toEqual(['managed-cli-keys.dat', 'settings.json'])
    await expect(clearCodexRemoteRecords(dataDirectory)).resolves.toBe(true)
  })

  it('refuses a linked file or folder inside codex-remote without deleting through the redirect', async () => {
    const dataDirectory = temporaryDataDirectory()
    const elsewhere = temporaryDataDirectory()
    fs.writeFileSync(path.join(elsewhere, 'secret.bin'), 'not ours')
    const remoteDir = path.join(dataDirectory, 'codex-remote')
    fs.mkdirSync(remoteDir, { recursive: true })
    fs.linkSync(path.join(elsewhere, 'secret.bin'), path.join(remoteDir, 'credential-feishu.bin'))
    fs.writeFileSync(path.join(remoteDir, 'settings.json'), '{}')
    fs.symlinkSync(elsewhere, path.join(remoteDir, 'images'), 'junction')
    const report = vi.fn()

    await expect(clearCodexRemoteRecords(dataDirectory, report)).resolves.toBe(false)
    expect(fs.existsSync(path.join(remoteDir, 'settings.json'))).toBe(false)
    expect(fs.readFileSync(path.join(elsewhere, 'secret.bin'), 'utf8')).toBe('not ours')
    expect(report).toHaveBeenCalledWith('codex remote: 手机遥控记录必须是单链接普通文件')
  })

  it('clears login records only when asked, before proxy recovery, and reports what remains', async () => {
    const order: string[] = []
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => { order.push('login item'); return true },
      clearLoginRecords: async () => { order.push('login records'); return true },
      recoverProxy: async () => { order.push('proxy') },
    })).resolves.toBe(0)
    expect(order).toEqual(['login item', 'login records', 'proxy'])

    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(),
      removeLoginItem: () => true,
      recoverProxy: async () => undefined,
      clearLoginRecords: async () => false,
    })).resolves.toBe(codes.loginRecordsRemain)

    const report = vi.fn()
    const recoverProxy = vi.fn(async () => undefined)
    await expect(runUninstallCleanup({
      report,
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => true,
      recoverProxy,
      clearLoginRecords: async () => { throw new Error('登录记录无法验证路径组件') },
    })).resolves.toBe(codes.loginRecordsRemain)
    expect(recoverProxy).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('login records: 登录记录无法验证路径组件')
  })

  it('always keeps chat history and clears login and remote credentials only with the clear-login switch', async () => {
    for (const [argv, remains] of [
      [['C:/App/xingmang.exe', uninstallCleanupArgument], true],
      [['C:/App/xingmang.exe', uninstallCleanupArgument, uninstallClearLoginArgument], false],
    ] as const) {
      const dataDirectory = temporaryDataDirectory()
      fs.writeFileSync(path.join(dataDirectory, 'account-session.dat'), 'session')
      fs.mkdirSync(path.join(dataDirectory, 'chat-history'))
      fs.writeFileSync(path.join(dataDirectory, 'chat-history', 'index.json'), '{}')
      fs.mkdirSync(path.join(dataDirectory, 'codex-remote', 'images'), { recursive: true })
      fs.writeFileSync(path.join(dataDirectory, 'codex-remote', 'settings.json'), '{}')
      fs.writeFileSync(path.join(dataDirectory, 'codex-remote', 'credential-feishu.bin'), 'enc')
      const app = {
        isPackaged: true,
        getPath: vi.fn(() => dataDirectory),
        setAppUserModelId: vi.fn(),
        getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
        setLoginItemSettings: vi.fn(),
      }
      // The installers go either way: they are no sign-in and no data of the customer's.
      const removeUpdaterCache = vi.fn(noUpdaterCache)
      const exited = new Promise<number>((resolve) => startUninstallCleanup(app as never, resolve, undefined, argv, sameAccount, noConfigs, removeUpdaterCache))
      await expect(exited).resolves.toBe(0)
      expect(fs.existsSync(path.join(dataDirectory, 'account-session.dat'))).toBe(remains)
      expect(fs.readFileSync(path.join(dataDirectory, 'chat-history', 'index.json'), 'utf8')).toBe('{}')
      expect(fs.existsSync(path.join(dataDirectory, 'codex-remote'))).toBe(remains)
      expect(removeUpdaterCache).toHaveBeenCalledTimes(1)
    }
  })

  it.each(['unknown', 'error'] as const)('preserves the extra archives when the account probe returns %s', async (account) => {
    const { home, profile, run } = cleanupFixture()
    const saved = writeRecord(profile, 'account-session.dat')
    const remote = writeRecord(profile, 'remote-control/settings.json')
    const archives = [
      writeRecord(profile, `Partitions/xingmang-invoice-${'a'.repeat(32)}/Cookies`),
      writeRecord(profile, 'mail-digest/v1/xm-account/user-7/history.dat'),
      writeRecord(profile, 'harness-accounts/v1/api-account/user-7/account.dat'),
      writeRecord(home, '.codex/skills/星芒AI/config.json', JSON.stringify({ baseUrl: 'https://xm.solov.cc', group: '图片模型', apiKey: 'fixture' })),
    ]
    const before = archives.map((file) => fs.readFileSync(file))
    expect(await run(false, account)).toBe(0)
    expect(await run(true, 'other', true)).toBe(codes.otherAccount)
    expect(fs.existsSync(saved)).toBe(true)
    const status = await run(true, account, true)
    expect(archives.filter((file) => !fs.existsSync(file))).toEqual([])
    expect(archives.map((file) => fs.readFileSync(file))).toEqual(before)
    expect(status).toBe(65536 | 8192 | codes.loginRecordsRemain)
    expect(fs.existsSync(saved)).toBe(false)
    expect(fs.existsSync(remote)).toBe(false)
    expect(await run(true, account)).toBe(codes.loginRecordsRemain)
    expect(archives.map((file) => fs.readFileSync(file))).toEqual(before)
    expect(await run(true, 'same', true)).toBe(65536)
    expect(archives.slice(0, 3).some((file) => fs.existsSync(file))).toBe(false)
    expect(JSON.parse(fs.readFileSync(archives[3], 'utf8'))).toEqual({ baseUrl: 'https://xm.solov.cc', group: '图片模型' })
  })

  it('reports each remaining category and confirms a successful retry only to the requesting installer', async () => {
    const { home, profile, run } = cleanupFixture()
    const blocked = [
      [profile, 'account-session.dat', 128, 'directory'],
      [profile, 'remote-control', 256, 'file'],
      [profile, `Partitions/xingmang-invoice-${'a'.repeat(32)}`, 512, 'file'],
      [profile, 'mail-digest/v1/api-account/user-7/profile.dat', 1024, 'directory'],
      [home, '.codex/skills/星芒AI/config.json', 2048, 'file'],
      [profile, 'harness-accounts/v1/xm-account/user-7/account.dat', 4096, 'directory'],
    ] as const
    let expected = 65536
    for (const [root, name, flag, kind] of blocked) {
      if (kind === 'file') writeRecord(root, name)
      else fs.mkdirSync(path.join(root, name), { recursive: true })
      expected |= codes.loginRecordsRemain | flag
      expect(await run(true, 'same', true)).toBe(expected)
    }
    expect(await run(true)).toBe(codes.loginRecordsRemain)
    for (const [root, name] of blocked) fs.rmSync(path.join(root, name), { recursive: true })
    expect(await run(true, 'same', true)).toBe(65536)
    expect(await run(true)).toBe(0)
  })

  it('clears only the selected account archives and invoice sessions across both sites', async () => {
    const { profile, run } = cleanupFixture()
    const digest = '1234567890abcdef'.repeat(2)
    const erase = [writeRecord(profile, `Partitions/xingmang-invoice-${digest}/Network/Cookies`)]
    for (const realm of ['xm-account', 'api-account']) {
      for (const user of ['user-7', 'user-18']) {
        const mail = `mail-digest/v1/${realm}/${user}`
        for (const file of ['profile.dat', 'history.dat', 'history-recovery.dat', 'history-recovery-7.dat', 'reminders.dat', 'reminder-inbox.dat']) {
          erase.push(writeRecord(profile, `${mail}/${file}`))
        }
        erase.push(writeRecord(profile, `${mail}/reports/report-001.dat`, encryptedReport))
        erase.push(writeRecord(profile, `harness-accounts/v1/${realm}/${user}/account.dat`))
      }
    }
    const keep = [
      `Partitions/work-${digest}/Network/Cookies`, `Partitions/xingmang-invoice-${digest}-copy/Network/Cookies`,
      'mail-digest/v1/xm-account/user-7/notes.txt', 'mail-digest/v1/xm-account/user-7/reports/photo.jpg',
      'mail-digest/v1/xm-account/user-7-copy/profile.dat', 'mail-digest/v2/xm-account/user-7/profile.dat',
      'harness-accounts/v1/xm-account/user-7/other.dat', 'harness-accounts/v1/unknown/user-7/account.dat',
    ].map((name) => writeRecord(profile, name))
    expect(await run(false)).toBe(0)
    expect(await run(true, 'other')).toBe(codes.otherAccount)
    expect(erase.every((file) => fs.existsSync(file))).toBe(true)
    expect(await run(true)).toBe(0)
    expect(erase.filter((file) => fs.existsSync(file)).map((file) => path.relative(profile, file))).toEqual([])
    expect(await run(true)).toBe(0)
    for (const file of keep) expect(fs.readFileSync(file, 'utf8')).toBe('fixture')
  })

  it('signs out managed and legacy drawing skills only when clearing login records', async () => {
    const { home, run } = cleanupFixture()
    const current = '.agents/skills/images'
    const config = JSON.stringify({ baseUrl: 'https://xm.solov.cc', group: '图片模型', codexGroup: '编程', apiKey: 'sk-fixture', codexApiKey: 'sk-fixture' })
    writeRecord(home, `${current}/.xingmang-managed.json`, '{}')
    const skill = writeRecord(home, `${current}/SKILL.md`)
    const files = [current, '.codex/skills/星芒AI', '.claude/skills/星芒AI'].map((dir) => writeRecord(home, dir + '/config.json', config))
    const other = writeRecord(home, '.claude/skills/images/config.json', 'personal')
    expect(await run(false)).toBe(0)
    expect(await run(true, 'other')).toBe(codes.otherAccount)
    for (const file of files) expect(fs.readFileSync(file, 'utf8')).toBe(config)
    expect(await run(true)).toBe(0)
    for (const file of files) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      expect(value).not.toHaveProperty('apiKey')
      expect(value).not.toHaveProperty('codexApiKey')
      expect(value.group).toBe('图片模型')
      expect(value.codexGroup).toBe('编程')
    }
    expect(fs.readFileSync(skill, 'utf8')).toBe('fixture')
    expect(fs.readFileSync(other, 'utf8')).toBe('personal')
  })

  it('clears an old drawing skill without a manifest and keeps the settings a customer added', async () => {
    const { home, run } = cleanupFixture()
    // 0.1.30 真发出去的那份。
    const shipped = fs.readFileSync(path.join(__dirname, 'test-fixtures/xingmang-ai-skill-history/2026-09-03/SKILL.md'), 'utf8')
    writeRecord(home, '.codex/skills/星芒AI/SKILL.md', shipped)
    const login = { keyId: 7, keyName: 'images', apiKey: 'sk-fixture-image', codexKeyId: 8, codexKeyName: 'codex', codexApiKey: 'sk-fixture-codex' }
    const own = { group: 'custom', model: 'gpt-image-2', output: { folder: '我的图', size: 2048 }, note: '自己写的' }
    // 早期配置不写地址，只能靠技能文件认出来；另一份是历史站的线路。
    const early = writeRecord(home, '.codex/skills/星芒AI/config.json', JSON.stringify({ ...login, ...own }))
    const history = writeRecord(home, '.gemini/skills/星芒AI/config.json', JSON.stringify({ baseUrl: 'https://api-direct.solov.cc', ...own, ...login }))
    expect(await run(true)).toBe(0)
    expect(JSON.parse(fs.readFileSync(early, 'utf8'))).toEqual(own)
    expect(JSON.parse(fs.readFileSync(history, 'utf8'))).toEqual({ baseUrl: 'https://api-direct.solov.cc', ...own })
  })

  it('never rewrites personal settings that only share the folder name', async () => {
    const { home, run } = cleanupFixture()
    const kept = [
      writeRecord(home, '.codex/skills/星芒AI/config.json', '{ "theme": "dark",  "size": 3 }'),
      writeRecord(home, '.claude/skills/星芒AI/config.json', JSON.stringify({ baseUrl: 'https://images.example.com', apiKey: 'personal' })),
      writeRecord(home, '.agents/skills/images/config.json', JSON.stringify({ apiKey: 'personal' })),
    ]
    writeRecord(home, '.grok/skills/images/.xingmang-managed.json', '{"version":1,"files":{}}')
    kept.push(writeRecord(home, '.grok/skills/images/config.json', JSON.stringify({ baseUrl: 'https://xm.solov.cc', group: 'custom', model: 'gpt-image-2' })))
    const before = kept.map((file) => fs.readFileSync(file))
    expect(await run(true)).toBe(0)
    expect(kept.map((file) => fs.readFileSync(file))).toEqual(before)
  })

  it.each([
    ['a sign-in without an address or our skill files', '{ "apiKey": "unknown-owner" }'],
    ['a numbered key on an unknown address', JSON.stringify({ baseUrl: 'https://images.example.com', keyId: 7, apiKey: 'unknown-owner' })],
    ['damaged settings', '{ "apiKey": "unknown-owner"'],
    ['settings in another format', '["unknown-owner"]'],
  ])('keeps %s and says the records remain', async (_name, content) => {
    const { profile, home, run } = cleanupFixture()
    const file = writeRecord(home, '.codex/skills/星芒AI/config.json', content)
    const saved = writeRecord(profile, 'account-session.dat')
    expect(await run(true)).toBe(codes.loginRecordsRemain)
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.existsSync(saved)).toBe(false)
  })

  it('removes only the reports the mail digest stored and leaves other files byte-for-byte intact', async () => {
    const { profile, run } = cleanupFixture()
    const storage = {
      isEncryptionAvailable: () => true,
      encryptString: (text: string) => Buffer.concat([Buffer.from('v10'), Buffer.from(text).reverse()]),
      decryptString: (data: Buffer) => Buffer.from(data.subarray(3)).reverse().toString(),
    }
    const store = createMailStore({ userDataDirectory: profile, owner: { realmId: 'xm-account', userId: '7' }, storage, isCurrent: () => true })
    await store.saveReport({
      reportId: 'report-new-1', date: '2026-12-30', createdAt: '2026-12-30T00:00:00.000Z', status: 'ready', mails: [], filtered: [],
      skipped: {}, failedMailboxIds: [], lateGeneratedAt: null, aiFamily: 'deepseek',
    })
    const reports = path.join(profile, 'mail-digest/v1/xm-account/user-7/reports')
    writeRecord(reports, 'report-old-1.dat', encryptedReport)
    expect(fs.readdirSync(reports).sort()).toEqual(['report-new-1.dat', 'report-old-1.dat'])
    // 名字跟汇报编号一个样，里面不是星芒写的。
    const personal = {
      'holiday-photos.dat': 'personal notes', '20261230-backup.dat': Buffer.from('v1 personal backup').toString('base64'),
      'budget-2026.dat': `${encryptedReport}\npersonal line`, 'empty-file.dat': '',
    }
    const files = Object.entries(personal).map(([name, content]) => writeRecord(reports, name, content))
    expect(await run(true)).toBe(0)
    expect(fs.readdirSync(reports).sort()).toEqual(Object.keys(personal).sort())
    expect(files.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(Object.values(personal))
  })

  it('reports a blocked drawing skill without suppressing the other cleanups', async () => {
    const { profile, home, run } = cleanupFixture()
    const outside = writeRecord(temporaryDataDirectory(), 'personal')
    const dir = path.join(home, '.codex/skills/星芒AI')
    fs.mkdirSync(dir, { recursive: true })
    fs.linkSync(outside, path.join(dir, 'config.json'))
    const saved = writeRecord(profile, 'account-session.dat')
    expect(await run(true)).toBe(codes.loginRecordsRemain)
    expect(fs.readFileSync(outside, 'utf8')).toBe('fixture')
    expect(fs.existsSync(saved)).toBe(false)
  })

  it('refuses redirected account archives and still removes independent records', async () => {
    const { profile, run } = cleanupFixture()
    const dir = path.join(profile, 'mail-digest/v1')
    fs.mkdirSync(dir, { recursive: true })
    const outside = temporaryDataDirectory()
    const mail = writeRecord(outside, 'user-7/profile.dat')
    fs.symlinkSync(outside, path.join(dir, 'xm-account'), 'junction')
    const invoice = writeRecord(profile, `Partitions/xingmang-invoice-${'a'.repeat(32)}/Cookies`)
    const harness = writeRecord(profile, 'harness-accounts/v1/api-account/user-7/account.dat')
    expect(await run(true)).toBe(codes.loginRecordsRemain)
    expect(fs.readFileSync(mail, 'utf8')).toBe('fixture')
    expect(fs.existsSync(invoice)).toBe(false)
    expect(fs.existsSync(harness)).toBe(false)
  })

  it('clears open invoice sessions before removing their data without opening other partitions', async () => {
    const dataDirectory = temporaryDataDirectory()
    const sessionData = temporaryDataDirectory()
    const home = temporaryDataDirectory()
    const partition = `xingmang-invoice-${'7'.repeat(32)}`
    const cookies = writeRecord(sessionData, `Partitions/${partition}/Cookies`)
    const work = writeRecord(sessionData, `Partitions/work-${'7'.repeat(32)}/Cookies`)
    const clearInvoiceSession = vi.fn(async (_name: string) => {
      expect(fs.existsSync(cookies)).toBe(true)
    })
    const profile = { home, sessionData, clearInvoiceSession }
    expect(await clearLoginAndRemoteRecords(dataDirectory, undefined, profile)).toBe(true)
    expect(clearInvoiceSession.mock.calls).toEqual([[`persist:${partition}`]])
    expect(fs.existsSync(cookies)).toBe(false)
    expect(fs.readFileSync(work, 'utf8')).toBe('fixture')
  })

  it('reports a live session failure without logging its details or skipping other accounts', async () => {
    const { home, profile } = cleanupFixture()
    const names = ['a', 'b'].map((digit) => `xingmang-invoice-${digit.repeat(32)}`)
    const files = names.map((name) => writeRecord(profile, `Partitions/${name}/Network/Cookies`))
    const report = vi.fn()
    const clearInvoiceSession = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('private detail'))
    expect(await clearLoginAndRemoteRecords(profile, report, { home, sessionData: profile, clearInvoiceSession })).toEqual({ remaining: ['开票登录记录'] })
    expect(clearInvoiceSession).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenCalledWith('login records: 开票登录记录未全部清除')
    expect(JSON.stringify(report.mock.calls)).not.toContain('private detail')
    for (const file of files) expect(fs.existsSync(file)).toBe(false)
  })

  it('keeps arbitrary lookalike partition names outside the invoice account namespace', async () => {
    const { profile, run } = cleanupFixture()
    const suffixes = fc.sample(fc.stringMatching(/^[a-f0-9]{1,31}$/), 16)
    const kept = suffixes.flatMap((suffix) => [
      writeRecord(profile, `Partitions/xingmang-invoice-${suffix}/Cookies`),
      writeRecord(profile, `Partitions/xingmang-invoice-${'1'.repeat(32)}${suffix}/Cookies`),
    ])
    expect(await run(true)).toBe(0)
    for (const file of kept) expect(fs.readFileSync(file, 'utf8')).toBe('fixture')
  })

  it('tells the desktop user apart from an administrator who approved the uninstall', () => {
    const user = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
    const admin = 'S-1-5-21-1111111111-2222222222-3333333333-500'
    expect(parseUninstallAccountProbe(`process=${user}\r\ndesktop=${user}\r\n`)).toBe('same')
    // SIDs compare case-insensitively; work or school accounts are S-1-12-1-….
    expect(parseUninstallAccountProbe(`process=${user}\ndesktop=${user.toLowerCase()}`)).toBe('same')
    expect(parseUninstallAccountProbe('process=S-1-12-1-10-20-30-40\ndesktop=S-1-12-1-10-20-30-40')).toBe('same')
    // A standard account entered another administrator's password (#498).
    expect(parseUninstallAccountProbe(`process=${admin}\ndesktop=${user}`)).toBe('other')
    // Two explorer.exe for one user is ordinary; they collapse to one owner.
    expect(parseUninstallAccountProbe(`process=${admin}\ndesktop=${user}\ndesktop=${user}`)).toBe('other')
  })

  it('answers unknown whenever the probe output does not name exactly one desktop user', () => {
    const user = 'S-1-5-21-1-2-3-1001'
    const other = 'S-1-5-21-1-2-3-1002'
    for (const output of [
      '',
      `process=${user}`,
      `desktop=${user}`,
      `process=${user}\ndesktop=${user}\ndesktop=${other}`,
      `process=${user}\nprocess=${other}\ndesktop=${user}`,
      `process=${user}\ndesktop=not-a-sid`,
      `process=${user}\ndesktop=${other} extra`,
    ]) {
      expect(parseUninstallAccountProbe(output)).toBe('unknown')
    }
  })

  it('does not ask outside Windows', async () => {
    await expect(inspectUninstallAccount('darwin')).resolves.toBe('unknown')
    await expect(inspectUninstallAccount('linux')).resolves.toBe('unknown')
  })

  it('touches nothing when the uninstaller runs as another account than the desktop user', async () => {
    const recoverProxy = vi.fn(async () => undefined)
    const removeLoginItem = vi.fn(() => true)
    const clearLoginRecords = vi.fn(async () => true)
    const removeUpdaterCache = vi.fn(async () => true)
    const report = vi.fn()
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(),
      inspectAccount: async () => 'other',
      proxyRecordsExist: () => true,
      recoverProxy, removeLoginItem, clearLoginRecords, removeUpdaterCache, report,
    })).resolves.toBe(codes.otherAccount)
    expect(removeLoginItem).not.toHaveBeenCalled()
    expect(recoverProxy).not.toHaveBeenCalled()
    expect(clearLoginRecords).not.toHaveBeenCalled()
    // That administrator's cache is not the desktop user's either.
    expect(removeUpdaterCache).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith(expect.stringMatching(/^account: /))
  })

  it('cleans up as before when the account matches or cannot be told', async () => {
    for (const inspectAccount of [
      async () => 'same' as const,
      async () => 'unknown' as const,
      async () => { throw new Error('探测失败') },
    ]) {
      const recoverProxy = vi.fn(async () => undefined)
      const removeLoginItem = vi.fn(() => true)
      const clearLoginRecords = vi.fn(async () => true)
      await expect(runUninstallCleanup({
        dataDirectory: temporaryDataDirectory(),
        inspectAccount,
        proxyRecordsExist: () => true,
        recoverProxy, removeLoginItem, clearLoginRecords,
      })).resolves.toBe(0)
      expect(removeLoginItem).toHaveBeenCalledTimes(1)
      expect(recoverProxy).toHaveBeenCalledTimes(1)
      expect(clearLoginRecords).toHaveBeenCalledTimes(1)
    }
  })

  it('leaves the login item and sign-in alone when started under another account', async () => {
    const dataDirectory = temporaryDataDirectory()
    fs.writeFileSync(path.join(dataDirectory, 'account-session.dat'), 'session')
    const app = {
      isPackaged: true,
      getPath: vi.fn(() => dataDirectory),
      setAppUserModelId: vi.fn(),
      getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
      setLoginItemSettings: vi.fn(),
    }
    const argv = ['C:/App/xingmang.exe', uninstallCleanupArgument, uninstallClearLoginArgument]
    const removeUpdaterCache = vi.fn(noUpdaterCache)
    const exited = new Promise<number>((resolve) => startUninstallCleanup(app as never, resolve, undefined, argv, async () => 'other', noConfigs, removeUpdaterCache))
    await expect(exited).resolves.toBe(codes.otherAccount)
    expect(app.setLoginItemSettings).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(dataDirectory, 'account-session.dat'))).toBe(true)
    expect(removeUpdaterCache).not.toHaveBeenCalled()
  })
})

describe('removing the update installers on uninstall', () => {
  function updaterCache(localAppData: string): string {
    return path.join(localAppData, updaterCacheDirectoryName)
  }

  // An installer copy and a downloaded update, laid out the way the installer and electron-updater leave them.
  function seedUpdaterCache(directory: string): void {
    fs.mkdirSync(path.join(directory, 'pending'), { recursive: true })
    fs.writeFileSync(path.join(directory, 'installer.exe'), 'installer')
    fs.writeFileSync(path.join(directory, 'pending', '星芒AI管理工具-Setup-0.2.16.exe'), 'update')
    fs.writeFileSync(path.join(directory, 'pending', 'update-info.json'), '{"fileName":"星芒AI管理工具-Setup-0.2.16.exe"}')
  }

  it('names the folder the way electron-builder derives it from the package name', () => {
    // app-builder-lib appInfo.updaterCacheDirName: the package name in lower case plus -updater.
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { name: string }
    expect(updaterCacheDirectoryName).toBe(`${manifest.name.toLowerCase()}-updater`)
  })

  it('looks where electron-updater keeps its cache', () => {
    const cache = 'C:\\Users\\张三\\AppData\\Local\\xingmang-ai-manager-updater'
    // electron-updater reads LOCALAPPDATA and falls back to the home folder when it is missing or empty.
    for (const env of [{ LOCALAPPDATA: 'C:\\Users\\张三\\AppData\\Local' }, { LOCALAPPDATA: 'c:\\users\\张三\\appdata\\local\\' }, {}, { LOCALAPPDATA: '' }]) {
      expect(resolveUpdaterCacheDirectory('win32', env, 'C:\\Users\\张三')).toBe(cache)
    }
    expect(resolveUpdaterCacheDirectory('darwin', {}, '/Users/alex')).toBe('/Users/alex/Library/Caches/xingmang-ai-manager-updater')
  })

  it('lets no environment variable choose where the elevated cleanup deletes', () => {
    // LOCALAPPDATA and USERPROFILE can be set without administrator rights; the
    // account's registered profile folder cannot. A mismatch keeps the cache.
    for (const LOCALAPPDATA of ['D:\\Profiles\\me\\Local', 'C:\\Users\\other\\AppData\\Local', 'AppData\\Local', 'C:relative']) {
      expect(resolveUpdaterCacheDirectory('win32', { LOCALAPPDATA }, 'C:\\Users\\me')).toBeNull()
    }
    for (const home of [null, '', 'Users\\me', '\\\\server\\share\\me']) {
      expect(resolveUpdaterCacheDirectory('win32', {}, home)).toBeNull()
    }
    expect(resolveUpdaterCacheDirectory('darwin', {}, 'relative')).toBeNull()
    expect(resolveUpdaterCacheDirectory('linux', {}, '/home/me')).toBeNull()
  })

  it('removes the copied installer and the downloaded update and nothing beside them', async () => {
    const localAppData = temporaryDataDirectory()
    const cache = updaterCache(localAppData)
    seedUpdaterCache(cache)
    fs.mkdirSync(path.join(localAppData, 'Programs'))
    fs.writeFileSync(path.join(localAppData, 'Programs', 'keep.txt'), 'keep')

    await expect(clearUpdaterCache(cache)).resolves.toBe(true)
    expect(fs.existsSync(cache)).toBe(false)
    expect(fs.readdirSync(localAppData)).toEqual(['Programs'])
    expect(fs.readFileSync(path.join(localAppData, 'Programs', 'keep.txt'), 'utf8')).toBe('keep')
    // A machine that never updated, or a second uninstall, is already clear.
    await expect(clearUpdaterCache(cache)).resolves.toBe(true)
  })

  it('refuses a linked file or folder inside the cache but still removes the rest', async () => {
    const cache = updaterCache(temporaryDataDirectory())
    const elsewhere = temporaryDataDirectory()
    fs.writeFileSync(path.join(elsewhere, 'someone-elses.exe'), 'not ours')
    seedUpdaterCache(cache)
    // A hard link needs no privilege on Windows, nor does a junction; the
    // elevated uninstaller must delete through neither (I8).
    fs.linkSync(path.join(elsewhere, 'someone-elses.exe'), path.join(cache, 'pending', 'hard-linked.exe'))
    fs.symlinkSync(elsewhere, path.join(cache, 'linked'), 'junction')
    const report = vi.fn()

    await expect(clearUpdaterCache(cache, report)).resolves.toBe(false)
    expect(fs.readdirSync(cache).sort()).toEqual(['linked', 'pending'])
    expect(fs.readdirSync(path.join(cache, 'pending'))).toEqual(['hard-linked.exe'])
    expect(fs.readdirSync(elsewhere)).toEqual(['someone-elses.exe'])
    expect(fs.readFileSync(path.join(elsewhere, 'someone-elses.exe'), 'utf8')).toBe('not ours')
    expect(report).toHaveBeenCalledWith('update cache: 更新安装包必须是单链接普通文件')
  })

  it('refuses a cache folder that is itself a link', async () => {
    const localAppData = temporaryDataDirectory()
    const elsewhere = temporaryDataDirectory()
    seedUpdaterCache(elsewhere)
    const cache = updaterCache(localAppData)
    fs.symlinkSync(elsewhere, cache, 'junction')
    const report = vi.fn()

    await expect(clearUpdaterCache(cache, report)).resolves.toBe(false)
    expect(fs.readdirSync(elsewhere).sort()).toEqual(['installer.exe', 'pending'])
    expect(report).toHaveBeenCalledWith('update cache: 更新安装包不能经过符号链接或目录联接')
  })

  it('leaves folders deeper than electron-updater ever writes', async () => {
    const cache = updaterCache(temporaryDataDirectory())
    seedUpdaterCache(cache)
    fs.mkdirSync(path.join(cache, 'pending', 'a', 'b'), { recursive: true })
    fs.writeFileSync(path.join(cache, 'pending', 'a', 'b', 'deep.bin'), 'deep')
    const report = vi.fn()

    await expect(clearUpdaterCache(cache, report)).resolves.toBe(false)
    expect(fs.readdirSync(cache)).toEqual(['pending'])
    expect(fs.readdirSync(path.join(cache, 'pending'))).toEqual(['a'])
    expect(fs.readFileSync(path.join(cache, 'pending', 'a', 'b', 'deep.bin'), 'utf8')).toBe('deep')
    expect(report).toHaveBeenCalledWith('update cache: 更新安装包目录层级超出预期')
  })

  it('touches nothing when the location cannot be told', async () => {
    const report = vi.fn()
    await expect(clearUpdaterCache(null, report)).resolves.toBe(false)
    expect(report).toHaveBeenCalledWith('update cache: location unknown; left in place')
  })

  it('removes the installers before proxy recovery and never turns a leftover into an exit code', async () => {
    const order: string[] = []
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => { order.push('login item'); return true },
      clearLoginRecords: async () => { order.push('login records'); return true },
      removeUpdaterCache: async () => { order.push('update cache'); return false },
      recoverProxy: async () => { order.push('proxy') },
    })).resolves.toBe(0)
    expect(order).toEqual(['login item', 'login records', 'update cache', 'proxy'])

    const report = vi.fn()
    const recoverProxy = vi.fn(async () => undefined)
    await expect(runUninstallCleanup({
      report,
      dataDirectory: temporaryDataDirectory(),
      proxyRecordsExist: () => true,
      removeLoginItem: () => true,
      recoverProxy,
      removeUpdaterCache: async () => { throw new Error('更新安装包无法验证路径组件') },
    })).resolves.toBe(0)
    expect(recoverProxy).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('update cache: 更新安装包无法验证路径组件')
  })

  it('removes the installers on a machine that never handed the system proxy to acceleration', async () => {
    const removeUpdaterCache = vi.fn(async () => true)
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), recoverProxy: async () => undefined, removeLoginItem: () => true, removeUpdaterCache,
    })).resolves.toBe(0)
    expect(removeUpdaterCache).toHaveBeenCalledTimes(1)
  })
})

describe('taking our CLI hooks back on uninstall', () => {
  const cliHook = {
    nodeExecutable: '/managed/node/bin/node',
    scriptPath: '/opt/app/resources/bundled-catalog/cli-hooks/xingmang-hook.cjs',
    eventsDirectory: '/home/me/.config/xingmang-ai-manager/cli-events',
    platform: 'linux' as const,
  }

  it('removes our hooks from every tool config and keeps the keys', () => {
    const roots = uninstallProviderConfigRoots(temporaryDataDirectory())
    saveProviderConfig('claude', 'sk-relay', 'claude-opus-4-6', 'reset', roots, {}, providerBaseUrls,
      '"/managed/node/bin/node" "/opt/app/resources/bundled-catalog/cli-status-line/xingmang-statusline.cjs"', undefined, cliHook)
    saveProviderConfig('gemini', 'sk-relay', 'gemini-3.5-flash', 'reset', roots, {}, providerBaseUrls, undefined, undefined, cliHook)
    expect(inspectManagedCliHookTargets('claude', roots)).not.toEqual([])
    expect(removeCliHooksFromConfigs(roots)).toBe(true)
    for (const provider of ['claude', 'gemini', 'codex', 'grok'] as const) expect(inspectManagedCliHookTargets(provider, roots)).toEqual([])
    expect(inspectProviderConfig('claude', roots).apiKey).toBe('sk-relay')
    expect(inspectProviderConfig('gemini', roots).apiKey).toBe('sk-relay')
  })

  it('ignores CODEX_HOME, which a process without administrator rights can set', () => {
    const home = temporaryDataDirectory()
    expect(uninstallProviderConfigRoots(home)).toEqual({ userHome: path.resolve(home), codexHome: path.join(path.resolve(home), '.codex') })
  })

  it('keeps going after one tool fails and reports it', () => {
    const report = vi.fn()
    const tried: string[] = []
    const removed = removeCliHooksFromConfigs(uninstallProviderConfigRoots(temporaryDataDirectory()), report, (provider) => {
      tried.push(provider)
      if (provider === 'gemini') throw new Error('配置路径越过 Provider 根目录')
    })
    expect(removed).toBe(false)
    expect([...tried].sort()).toEqual(['claude', 'codex', 'gemini', 'grok'])
    expect(report).toHaveBeenCalledWith(expect.stringContaining('cli hooks (gemini)'))
  })

  it('records a failed hook removal without stopping the rest of the cleanup', async () => {
    const removeLoginItem = vi.fn(() => true)
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), recoverProxy: async () => undefined, removeLoginItem, removeCliHooks: () => false,
    })).resolves.toBe(codes.cliHooksRemain)
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), recoverProxy: async () => undefined, removeLoginItem, removeCliHooks: () => { throw new Error('x') },
    })).resolves.toBe(codes.cliHooksRemain)
    expect(removeLoginItem).toHaveBeenCalledTimes(2)
  })

  it('remembers which tools it took back so a reinstall can put them back', async () => {
    const dataDirectory = temporaryDataDirectory()
    const roots = uninstallProviderConfigRoots(temporaryDataDirectory())
    saveProviderConfig('claude', 'sk-relay', 'claude-opus-4-6', 'reset', roots, {}, providerBaseUrls,
      '"/managed/node/bin/node" "/opt/app/resources/bundled-catalog/cli-status-line/xingmang-statusline.cjs"', undefined, cliHook)
    saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', 'reset', roots, {}, providerBaseUrls, undefined, undefined, cliHook)
    saveProviderConfig('gemini', 'sk-relay', 'gemini-3.5-flash', 'reset', roots, {}, providerBaseUrls, undefined, undefined, cliHook)
    // Grok was saved without hooks here: nothing of ours to take back, nothing to remember.
    saveProviderConfig('grok', 'sk-relay', 'grok-4', 'reset', roots, {}, providerBaseUrls)

    await expect(removeCliHooksRememberingRestore(dataDirectory, roots)).resolves.toBe(true)
    for (const provider of ['claude', 'gemini', 'codex', 'grok'] as const) expect(inspectManagedCliHookTargets(provider, roots)).toEqual([])
    // The retired Gemini CLI is cleaned up but never written to again, so it is not remembered.
    await expect(readRemovedCliHooks(dataDirectory)).resolves.toEqual([
      { provider: 'claude', parts: ['hooks', 'statusLine'], configPath: providerConfigPaths('claude', roots)[0] },
      { provider: 'codex', parts: ['hooks'], configPath: providerConfigPaths('codex', roots)[0] },
    ])
  })

  it('remembers nothing for a tool whose hooks could not be taken back', async () => {
    const dataDirectory = temporaryDataDirectory()
    const roots = uninstallProviderConfigRoots(temporaryDataDirectory())
    saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', 'reset', roots, {}, providerBaseUrls, undefined, undefined, cliHook)
    const report = vi.fn()
    await expect(removeCliHooksRememberingRestore(dataDirectory, roots, report, () => { throw new Error('配置路径越过 Provider 根目录') })).resolves.toBe(false)
    expect(fs.existsSync(removedCliHooksRecordPath(dataDirectory))).toBe(false)
    expect(report).toHaveBeenCalledWith(expect.stringContaining('cli hooks (codex)'))
  })

  it('still counts the hooks as taken back when the record cannot be written', async () => {
    const roots = uninstallProviderConfigRoots(temporaryDataDirectory())
    saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', 'reset', roots, {}, providerBaseUrls, undefined, undefined, cliHook)
    const report = vi.fn()
    const missingDataDirectory = path.join(temporaryDataDirectory(), 'never-started')
    await expect(removeCliHooksRememberingRestore(missingDataDirectory, roots, report)).resolves.toBe(true)
    expect(inspectManagedCliHookTargets('codex', roots)).toEqual([])
    expect(report).toHaveBeenCalledWith(expect.stringContaining('cli hooks record: '))
    expect(fs.existsSync(missingDataDirectory)).toBe(false)
  })

  it('is wired into the Mac uninstall and the desktop startup that puts the hooks back', () => {
    const main = readMainWiringSource()
    expect(main).toContain('removeCliHooks: () => removeCliHooksRememberingRestore(managerDataDirectory, rootedOptions.system.providerRoots, report)')
    expect(main).toContain('systemService.restoreCliHooksRemovedByUninstall?.()')
  })

  it('hands the data directory to the hook removal so the record lands next to the login', async () => {
    const dataDirectory = temporaryDataDirectory()
    const app = {
      isPackaged: true,
      getPath: vi.fn(() => dataDirectory),
      setAppUserModelId: vi.fn(),
      getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
      setLoginItemSettings: vi.fn(),
    }
    const removeCliHooks = vi.fn(async (_dataDirectory: string) => true)
    const exited = new Promise<number>((resolve) => startUninstallCleanup(app as never, resolve, undefined, undefined, sameAccount, removeCliHooks, noUpdaterCache))
    await expect(exited).resolves.toBe(0)
    expect(removeCliHooks).toHaveBeenCalledWith(dataDirectory)
  })

  it('waits for a hook removal that settles later and still reports a failure', async () => {
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), recoverProxy: async () => undefined, removeLoginItem: () => true, removeCliHooks: async () => false,
    })).resolves.toBe(codes.cliHooksRemain)
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), recoverProxy: async () => undefined, removeLoginItem: () => true, removeCliHooks: async () => true,
    })).resolves.toBe(0)
  })

  it('touches no tool config when another account runs the uninstaller', async () => {
    const removeCliHooks = vi.fn(() => true)
    await expect(runUninstallCleanup({
      dataDirectory: temporaryDataDirectory(), inspectAccount: async () => 'other', recoverProxy: async () => undefined,
      removeLoginItem: () => true, removeCliHooks,
    })).resolves.toBe(codes.otherAccount)
    expect(removeCliHooks).not.toHaveBeenCalled()
  })
})
