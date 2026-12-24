import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareHarnessDirectories, resolveHarnessDirectories } from './harness-directories'
import { configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'

const roots: string[] = []
const xm = { realmId: 'xm-account', userId: '7' } as const
const managed = 'xingmang-account'
const own = 'customer-own-credential'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-harness-directories-'))
  roots.push(root)
  const userDataPath = path.join(root, 'user data')
  const homeDirectory = path.join(root, 'home')
  const dshHome = path.join(userDataPath, 'orca', xm.realmId, 'user-7', 'harness', managed)
  const original = path.join(homeDirectory, '.dsh')
  const input = { userDataPath, homeDirectory, env: {}, owner: xm, source: managed, isCurrent: () => true } as const
  return { root, original, dshHome, input }
}

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('Harness directory preparation', () => {
  it.runIf(process.platform === 'win32')('uses the real home for default history after a same-user profile move', async () => {
    const { root, input } = fixture()
    const moved = path.join(fs.realpathSync.native(root), 'moved')
    fs.mkdirSync(moved)
    fs.symlinkSync(moved, input.homeDirectory, 'junction')
    configureRelocatedFolderAccess('same-user', { homeDirectory: input.homeDirectory })
    vi.spyOn(os, 'homedir').mockReturnValue(input.homeDirectory)
    const options = { ...input, homeDirectory: undefined, userDataPath: path.join(input.homeDirectory, 'app') }
    const sessionsDirectory = path.join(moved, '.dsh', 'sessions')
    const userDataPath = path.join(moved, 'app')
    const dshHome = path.join(userDataPath, 'orca', xm.realmId, 'user-7', 'harness', managed)
    expect(resolveHarnessDirectories(options)).toEqual({ dshHome, sessionsDirectory, userDataPath })
    expect(fs.readdirSync(moved)).toEqual([])
    const prepared = await prepareHarnessDirectories(options)
    expect(prepared.sessionsDirectory).toBe(sessionsDirectory)
    expect(fs.readdirSync(sessionsDirectory)).toEqual([])
    expect(JSON.parse(fs.readFileSync(prepared.sessionArgs[1], 'utf8'))[0].config.root).toBe(sessionsDirectory)
  })

  it('follows an accepted ancestor of the default home but checks both trees at their actual locations', async () => {
    const { root, input } = fixture()
    const moved = path.join(fs.realpathSync.native(root), 'moved')
    const homeDirectory = path.join(input.homeDirectory, 'alice')
    fs.mkdirSync(moved)
    fs.symlinkSync(moved, input.homeDirectory, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [homeDirectory], acceptsTarget: (target) => target === moved })
    const history = path.join(moved, 'alice', '.dsh')
    const options = { ...input, homeDirectory }
    for (const userDataPath of [moved, path.join(history, 'app')]) {
      await expect(prepareHarnessDirectories({ ...options, userDataPath })).rejects.toThrow()
    }
    expect(fs.readdirSync(moved)).toEqual([])
    const dirs = await prepareHarnessDirectories(options)
    expect(dirs.sessionsDirectory).toBe(path.join(history, 'sessions'))
  })

  it.runIf(process.platform === 'win32')('keeps a short home path usable and catches overlaps through its native spelling', async () => {
    const { root, input } = fixture()
    fs.mkdirSync(path.join(root, 'LongProfileName'))
    const homeDirectory = path.join(root, 'LONGPR~1')
    // On volumes without short names, the same spelling is a valid literal directory.
    fs.mkdirSync(homeDirectory, { recursive: true })
    const options = { ...input, homeDirectory }
    configureRelocatedFolderAccess('same-user', { homeDirectory })
    const userDataPath = path.join(fs.realpathSync.native(homeDirectory), '.dsh', 'app')
    await expect(prepareHarnessDirectories({ ...options, userDataPath })).rejects.toThrow()
    expect(fs.readdirSync(homeDirectory)).toEqual([])
    const dirs = await prepareHarnessDirectories(options)
    expect(fs.realpathSync.native(dirs.sessionsDirectory)).toBe(path.join(fs.realpathSync.native(homeDirectory), '.dsh', 'sessions'))
  })

  it('rejects unapproved home moves and never applies home relocation to a custom DSH_HOME', async () => {
    const { root, input, original } = fixture()
    const moved = path.join(root, 'moved')
    fs.mkdirSync(moved)
    fs.symlinkSync(moved, input.homeDirectory, 'junction')
    configureRelocatedFolderAccess('trusted-only', { homeDirectory: input.homeDirectory })
    await expect(prepareHarnessDirectories(input)).rejects.toThrow()
    setRelocatedFolderPolicy({ homeDirectories: [input.homeDirectory], acceptsTarget: () => false })
    await expect(prepareHarnessDirectories(input)).rejects.toThrow()
    setRelocatedFolderPolicy({ homeDirectories: [input.homeDirectory], acceptsTarget: () => true })
    for (const DSH_HOME of [input.homeDirectory, original, path.join(input.homeDirectory, 'custom')]) {
      await expect(prepareHarnessDirectories({ ...input, env: { DSH_HOME } })).rejects.toThrow()
    }
    expect(fs.readdirSync(moved)).toEqual([])
    expect(fs.existsSync(input.userDataPath)).toBe(false)
  })

  it.each(['home', 'app'])('aborts a staged write if the accepted %s junction switches targets', async (directory) => {
    const { root, input, dshHome } = fixture()
    const moved = path.join(root, 'moved')
    const other = path.join(root, 'other')
    const link = directory === 'home' ? input.homeDirectory : input.userDataPath
    fs.mkdirSync(moved)
    fs.mkdirSync(other)
    fs.symlinkSync(moved, link, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    let switched = false
    const isCurrent = () => {
      if (!switched && fs.existsSync(dshHome) && fs.readdirSync(dshHome).some((name) => name.endsWith('.tmp'))) {
        fs.unlinkSync(link)
        fs.symlinkSync(other, link, 'junction')
        switched = true
      }
      return true
    }
    await expect(prepareHarnessDirectories({ ...input, isCurrent })).rejects.toThrow()
    expect(switched).toBe(true)
    expect(fs.readdirSync(other)).toEqual([])
    const profile = directory === 'home' ? dshHome : path.join(moved, path.relative(input.userDataPath, dshHome))
    expect(fs.readdirSync(profile)).toEqual([])
  })

  it('shares only the original session directory across owners and sources', async () => {
    const { input, original, dshHome } = fixture()
    const sessionsDirectory = path.join(original, 'sessions')
    for (const [owner, source, expected] of [
      [xm, managed, dshHome],
      [xm, own, path.join(path.dirname(dshHome), own)],
      [{ ...xm, userId: '8' }, managed, path.join(input.userDataPath, 'orca', 'xm-account', 'user-8', 'harness', managed)],
      [{ ...xm, realmId: 'api-account' }, managed, path.join(input.userDataPath, 'orca', 'api-account', 'user-7', 'harness', managed)],
    ] as const) {
      const prepared = await prepareHarnessDirectories({ ...input, owner, source })
      const patch = path.join(expected, 'session-persistence.patch.json')
      expect(prepared).toStrictEqual({ dshHome: expected, sessionsDirectory, sessionArgs: ['--patch', patch] })
      expect(JSON.parse(fs.readFileSync(patch, 'utf8'))).toStrictEqual([
        { id: 'session-persistence-jsonl', config: { root: sessionsDirectory } },
        { id: 'session-query-sqlite', disabled: true },
      ])
    }
    expect(fs.readdirSync(original)).toEqual(['sessions'])
    expect(fs.readdirSync(sessionsDirectory)).toEqual([])
  })

  it('does not open original settings, credentials, dotenv files or history, even when reusing a custom home', async () => {
    const { root, input } = fixture()
    const custom = path.join(root, "客户 #1 & 'two' [--patch]")
    const sessionsDirectory = path.join(custom, 'sessions')
    fs.mkdirSync(sessionsDirectory, { recursive: true })
    const names = ['.env', 'cordis.patch.yml', '.credentials.yaml', 'settings.json', 'sessions/example.jsonl']
    for (const name of names) fs.writeFileSync(path.join(custom, name), 'private-' + name)
    const sync = vi.spyOn(fs, 'openSync')
    const asyncOpen = vi.spyOn(fs.promises, 'open')
    const options = { ...input, env: { DSH_HOME: custom } }
    const first = await prepareHarnessDirectories(options)
    expect(await prepareHarnessDirectories(options)).toEqual(first)
    expect(first.sessionsDirectory).toBe(sessionsDirectory)
    expect(first.sessionArgs).toHaveLength(2)
    for (const [file] of [...sync.mock.calls, ...asyncOpen.mock.calls]) expect(String(file)).not.toContain(custom)
    expect(JSON.parse(fs.readFileSync(first.sessionArgs[1], 'utf8'))[0].config.root).toBe(sessionsDirectory)
    expect(fs.existsSync(input.homeDirectory)).toBe(false)
    for (const name of names) expect(fs.readFileSync(path.join(custom, name), 'utf8')).toBe('private-' + name)
  })

  it('does no I/O for invalid owners, sources or expired leases', async () => {
    const { root, input } = fixture()
    const stat = vi.spyOn(fs, 'lstatSync')
    await expect(prepareHarnessDirectories({ ...input, isCurrent: () => false })).rejects.toThrow('账号')
    // @ts-expect-error Invalid source names must never become path components.
    await expect(prepareHarnessDirectories({ ...input, source: '../other' })).rejects.toThrow()
    // @ts-expect-error A site name cannot stand in for a realm.
    await expect(prepareHarnessDirectories({ ...input, owner: { ...xm, realmId: 'solov' } })).rejects.toThrow()
    for (const userId of ['0', '007', '../1', '9007199254740992']) {
      await expect(prepareHarnessDirectories({ ...input, owner: { ...xm, userId } })).rejects.toThrow()
    }
    expect(stat).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('rejects unsafe paths without leaking them or falling back to a different home', async () => {
    const { root, input } = fixture()
    for (const bad of [
      '--patch', 'relative', '\r\n', '//network/share', '\\\\?\\C:\\device', path.parse(root).root,
      root + '/dir/../other', root + '/./here', root + '/a\0b', root + '/a\u2028---',
      root + '/data\r\n- id: another', root + '/$' + '{env.SECRET}',
    ]) {
      await expect(prepareHarnessDirectories({ ...input, env: { DSH_HOME: bad } })).rejects.toThrow(expect.not.stringContaining(bad))
      await expect(prepareHarnessDirectories({ ...input, userDataPath: bad })).rejects.toThrow()
    }
    await fc.assert(fc.asyncProperty(fc.string(), async (tail) => {
      await expect(prepareHarnessDirectories({ ...input, env: { DSH_HOME: root + '/bad\n' + tail } })).rejects.toThrow()
    }))
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('rejects overlapping roots in either direction, including another account and case aliases', async () => {
    const { root, input, dshHome } = fixture()
    for (const DSH_HOME of [
      input.userDataPath, dshHome, path.join(input.userDataPath, 'orca', 'api-account', 'user-7'),
      path.join(root, 'USER DATA', 'other'), root,
    ]) {
      await expect(prepareHarnessDirectories({ ...input, env: { DSH_HOME } })).rejects.toThrow()
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.runIf(process.platform === 'win32')('recognizes case-insensitive overrides but rejects conflicts, stream and device paths', async () => {
    const { root, input } = fixture()
    const custom = path.join(root, 'custom')
    for (const env of [
      { DSH_HOME: custom, dsh_home: path.join(root, 'other') },
      { DSH_HOME: custom + ':alternate' }, { DSH_HOME: path.join(root, 'con.log') },
      { DSH_HOME: custom + '.' }, { DSH_HOME: custom + ' ' },
    ]) {
      await expect(prepareHarnessDirectories({ ...input, env })).rejects.toThrow()
    }
    expect(fs.readdirSync(root)).toEqual([])
    const prepared = await prepareHarnessDirectories({ ...input, env: { dsh_home: custom } })
    expect(prepared.sessionsDirectory).toBe(path.join(custom, 'sessions'))
  })

  it('refuses a regular file in place of a parent before creating the other tree', async () => {
    const { input, original } = fixture()
    fs.mkdirSync(input.homeDirectory)
    fs.writeFileSync(original, 'private')
    await expect(prepareHarnessDirectories(input)).rejects.toThrow()
    expect(fs.existsSync(input.userDataPath)).toBe(false)
    expect(fs.readFileSync(original, 'utf8')).toBe('private')
  })

  it.each(['plain', 'moved'])('rejects nested redirects in a %s profile before creating the other tree', async (profile) => {
    for (const target of ['.dsh', 'sessions', 'account', 'attachments', 'profiles', 'storages']) {
      const { root, original, input, dshHome } = fixture()
      const outside = path.join(root, 'outside')
      const link = target === '.dsh' ? original : target === 'sessions' ? path.join(original, 'sessions')
        : target === 'account' ? path.join(input.userDataPath, 'orca') : path.join(dshHome, target)
      fs.mkdirSync(outside)
      if (profile === 'moved') {
        const moved = path.join(root, 'moved')
        fs.mkdirSync(moved)
        fs.symlinkSync(moved, input.homeDirectory, 'junction')
      }
      fs.mkdirSync(path.dirname(link), { recursive: true })
      fs.symlinkSync(outside, link, 'junction')
      setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
      await expect(prepareHarnessDirectories(input)).rejects.toThrow()
      expect(fs.readdirSync(outside)).toEqual([])
      if (target === '.dsh' || target === 'sessions') expect(fs.existsSync(input.userDataPath)).toBe(false)
      else expect(fs.existsSync(original)).toBe(false)
    }
  })

  it('refuses a hard-linked patch or an isolated dotenv file without opening either one', async () => {
    const { root, original, input, dshHome } = fixture()
    fs.mkdirSync(dshHome, { recursive: true })
    const sentinel = path.join(root, 'sentinel')
    fs.writeFileSync(sentinel, 'private')
    const patch = path.join(dshHome, 'session-persistence.patch.json')
    fs.linkSync(sentinel, patch)
    await expect(prepareHarnessDirectories(input)).rejects.toThrow()
    fs.unlinkSync(patch)
    fs.writeFileSync(path.join(dshHome, '.env'), 'private')
    const sync = vi.spyOn(fs, 'openSync')
    const asyncOpen = vi.spyOn(fs.promises, 'open')
    await expect(prepareHarnessDirectories(input)).rejects.toThrow()
    expect(sync).not.toHaveBeenCalled()
    expect(asyncOpen).not.toHaveBeenCalled()
    expect(fs.existsSync(original)).toBe(false)
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('private')
  })

  it('rechecks the lease before publishing the patch and after replacement', async () => {
    const { input, dshHome } = fixture()
    const patch = path.join(dshHome, 'session-persistence.patch.json')
    const unstaged = () => !fs.existsSync(dshHome) || !fs.readdirSync(dshHome).some((name) => name.endsWith('.tmp'))
    await expect(prepareHarnessDirectories({ ...input, isCurrent: unstaged })).rejects.toThrow('账号')
    expect(fs.readdirSync(dshHome)).toEqual([])
    await expect(prepareHarnessDirectories({ ...input, isCurrent: () => !fs.existsSync(patch) })).rejects.toThrow('账号')
  })

  it('does not publish a staged patch after a session directory is replaced by another ordinary directory', async () => {
    const { original, input, dshHome } = fixture()
    const sessions = path.join(original, 'sessions')
    const saved = path.join(original, 'previous')
    const isCurrent = () => {
      if (!fs.existsSync(saved) && fs.existsSync(dshHome) && fs.readdirSync(dshHome).some((name) => name.endsWith('.tmp'))) {
        fs.renameSync(sessions, saved)
        fs.mkdirSync(sessions)
      }
      return true
    }
    await expect(prepareHarnessDirectories({ ...input, isCurrent })).rejects.toThrow()
    expect(fs.existsSync(saved)).toBe(true)
    expect(fs.readdirSync(dshHome)).toEqual([])
  })
})
