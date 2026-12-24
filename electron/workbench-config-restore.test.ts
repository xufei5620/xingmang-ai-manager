import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigBackupStore, type ConfigBackupHooks } from './backups'
import type { ActiveProviderId } from './catalog'
import { providerConfigRoot } from './codex-home'
import { providerConfigPaths } from './config-files-context'
import { activeRelocatedFolderPolicy, setRelocatedFolderPolicy } from './relocated-folders'
import {
  captureWorkbenchConfigRestore, parseWorkbenchConfigRestorePoint, restoreWorkbenchConfig,
} from './workbench-config-restore'

const temporaryDirectories: string[] = []
const initialPolicy = activeRelocatedFolderPolicy()

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(initialPolicy)
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture(provider: ActiveProviderId = 'codex') {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-restore-')))
  temporaryDirectories.push(directory)
  const roots = { userHome: path.join(directory, 'home'), codexHome: path.join(directory, 'custom') }
  const root = providerConfigRoot(provider, roots)
  const files = providerConfigPaths(provider, roots)
  const hooks: ConfigBackupHooks = {}
  const backups = new ConfigBackupStore({ providerRoots: roots, userDataDirectory: path.join(directory, 'data'), hooks })
  const env: NodeJS.ProcessEnv = {}
  const state = { roots, current: true }
  const options = {
    provider, backups, providerRoots: () => state.roots, env: () => env,
    assertCurrent() { if (!state.current) throw new Error('账号已切换') },
  }
  function write(content: string) {
    fs.mkdirSync(root, { recursive: true })
    files.forEach((file, index) => fs.writeFileSync(file, content + index))
  }
  function capture(preSaveBackupId: string) {
    return captureWorkbenchConfigRestore({ ...options, preSaveBackupId })
  }
  function connect(empty = false) {
    if (!empty) write('original')
    const { id } = backups.create(provider, 'pre-save')
    write('managed')
    return capture(id)
  }
  function restore(point: unknown, retirePoint?: () => undefined) {
    return restoreWorkbenchConfig({ ...options, point, retirePoint })
  }
  function contents() {
    return files.map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
  }
  return { backups, directory, root, files, state, env, hooks, write, capture, connect, restore, contents }
}

describe('workbench external CLI restore', () => {
  it.each(['codex', 'claude', 'grok'] as const)('restores the complete %s snapshot while retaining both backups', provider => {
    const f = fixture(provider)
    const point = f.connect()
    expect(point).toMatchObject({ version: 1, provider, root: fs.realpathSync.native(f.root) })
    expect(JSON.stringify(point)).not.toMatch(/original|managed/)
    const restored = f.restore(JSON.parse(JSON.stringify(point)))
    expect(f.contents()).toEqual(f.files.map((_, index) => 'original' + index))
    expect(restored.restoredBackupId).toBe(point.preSaveBackupId)
    expect(f.backups.list().map(item => item.reason).sort()).toEqual(['pre-restore', 'pre-save'])
  })

  it('removes only allowlisted managed files when the original directory did not exist', () => {
    const f = fixture()
    const point = f.connect(true)
    for (const file of ['AGENTS.md', 'config.toml.bak', 'other']) fs.writeFileSync(path.join(f.root, file), 'keep')
    const restored = f.restore(point)
    expect(restored.removedFiles.map(file => path.basename(file))).toEqual(['config.toml', 'auth.json'])
    expect(fs.readdirSync(f.root).sort()).toEqual(['AGENTS.md', 'config.toml.bak', 'other'])
    expect(f.backups.inspect(point.preSaveBackupId).existingFileCount).toBe(0)
  })

  it('refuses a different live root even when the old backup store and both directories remain available', () => {
    const f = fixture()
    const point = f.connect()
    const other = path.join(f.directory, 'other')
    fs.mkdirSync(other)
    fs.writeFileSync(path.join(other, 'config.toml'), 'unrelated')
    f.state.roots = { ...f.state.roots, codexHome: other }
    expect(() => f.restore(point)).toThrow()
    expect(() => f.capture(point.preSaveBackupId)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'managed1'])
    expect(fs.readFileSync(path.join(other, 'config.toml'), 'utf8')).toBe('unrelated')
    expect(fs.readdirSync(other)).toEqual(['config.toml'])
    expect(f.backups.list()).toHaveLength(1)
  })

  it.each([['claude', 'CLAUDE_CONFIG_DIR'], ['codex', 'CODEX_HOME']] as const)(
    'stops if the %s environment override no longer points at the managed root', (provider, variable) => {
      const f = fixture(provider)
      const point = f.connect()
      const other = path.join(f.directory, 'other')
      f.env[variable] = other
      expect(() => f.restore(point)).toThrow()
      expect(() => f.capture(point.preSaveBackupId)).toThrow()
      expect(fs.existsSync(other)).toBe(false)
      expect(f.contents()[0]).toBe('managed0')
    },
  )

  it('rejects a changed junction under the same logical home even when relocation is allowed', () => {
    const f = fixture()
    const first = path.join(f.directory, 'first')
    const second = path.join(f.directory, 'second')
    for (const target of [first, second]) fs.mkdirSync(target)
    setRelocatedFolderPolicy({ homeDirectories: [f.directory], acceptsTarget: target => [first, second].includes(target) })
    fs.symlinkSync(first, f.root, 'junction')
    const point = f.connect()
    expect(point.root).toBe(fs.realpathSync.native(first))
    fs.unlinkSync(f.root)
    fs.symlinkSync(second, f.root, 'junction')
    f.write('managed')
    expect(() => f.restore(point)).toThrow()
    expect(() => f.capture(point.preSaveBackupId)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'managed1'])
    expect(fs.readFileSync(path.join(first, 'auth.json'), 'utf8')).toBe('managed1')
  })

  it('rolls back at the original physical directory if the home junction changes during commit', () => {
    const f = fixture()
    const first = path.join(f.directory, 'first')
    const second = path.join(f.directory, 'second')
    for (const target of [first, second]) fs.mkdirSync(target)
    setRelocatedFolderPolicy({ homeDirectories: [f.directory], acceptsTarget: target => [first, second].includes(target) })
    fs.symlinkSync(first, f.root, 'junction')
    const point = f.connect()
    f.hooks.beforeRestoreCommit = (_, index) => {
      if (index !== 1) return
      fs.unlinkSync(f.root)
      fs.symlinkSync(second, f.root, 'junction')
    }
    expect(() => f.restore(point)).toThrow()
    expect(fs.readdirSync(second)).toEqual([])
    expect(fs.readdirSync(first).sort()).toEqual(['auth.json', 'config.toml'])
    expect(fs.readFileSync(path.join(first, 'config.toml'), 'utf8')).toBe('managed0')
    expect(fs.readFileSync(path.join(first, 'auth.json'), 'utf8')).toBe('managed1')
  })

  it('detects edited, replaced, missing, and newly introduced files including the secondary Codex file', () => {
    const f = fixture()
    const point = f.connect()
    const [, auth] = f.files
    const before = fs.statSync(auth)
    fs.writeFileSync(auth, 'changed1')
    fs.utimesSync(auth, before.atime, before.mtime)
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'changed1'])
    fs.unlinkSync(auth)
    expect(() => f.restore(point)).toThrow()
    const withoutAuth = f.capture(point.preSaveBackupId)
    fs.writeFileSync(auth, 'managed1')
    expect(() => f.restore(withoutAuth)).toThrow()
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'managed1'])
    expect(f.backups.list()).toHaveLength(1)
  })

  it('refuses a hard link to a configuration or to backup data', () => {
    const f = fixture('grok')
    const point = f.connect()
    const link = path.join(f.directory, 'link')
    fs.linkSync(f.files[0], link)
    expect(() => f.restore(point)).toThrow()
    expect(() => f.capture(point.preSaveBackupId)).toThrow()
    fs.unlinkSync(link)
    const backup = f.backups.inspect(point.preSaveBackupId)
    fs.linkSync(path.join(f.backups.rootDirectory(), backup.id, backup.files[0].backupRelativePath!), link)
    expect(() => f.capture(point.preSaveBackupId)).toThrow()
    expect(f.contents()).toEqual(['managed0'])
  })

  it('rejects a different valid backup ID, a different provider, or a non-pre-save snapshot', () => {
    const f = fixture('claude')
    const point = f.connect()
    const other = f.backups.create('claude', 'pre-save')
    expect(() => f.restore({ ...point, preSaveBackupId: other.id })).toThrow()
    expect(() => f.restore({ ...point, provider: 'codex' })).toThrow()
    expect(() => f.capture(f.backups.create('grok', 'pre-save').id)).toThrow()
    expect(() => f.capture(f.backups.create('claude').id)).toThrow()
    expect(f.contents()).toEqual(['managed0'])
  })

  it('never adopts a customer edit as the expected snapshot during the pre-restore backup', () => {
    const f = fixture()
    const point = f.connect()
    f.hooks.beforeBackupFile = (_, index) => {
      if (index === 1) fs.writeFileSync(f.files[0], 'customer')
    }
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['customer', 'managed1'])
    expect(fs.readdirSync(f.backups.rootDirectory())).toEqual([point.preSaveBackupId])
  })

  it('checks the whole file set before moving the first file when the second changed during backup', () => {
    const f = fixture()
    const point = f.connect()
    let started = false
    f.hooks.beforeRestoreCommit = () => { started = true }
    f.hooks.beforeBackupFile = (_, index) => {
      if (index === 0) fs.writeFileSync(f.files[1], 'customer')
    }
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'customer'])
    expect(started).toBe(false)
    expect(fs.readdirSync(f.backups.rootDirectory())).toEqual([point.preSaveBackupId])
  })

  it('rejects a different credential copied during pre-restore even when the live file stayed unchanged', () => {
    const f = fixture()
    const point = f.connect()
    const copy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
      copy(from, to, flags)
      if (from === f.files[1]) fs.writeFileSync(to, 'customer')
    })
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'managed1'])
    expect(fs.readdirSync(f.backups.rootDirectory())).toEqual([point.preSaveBackupId])
  })

  it.each(['replace', 'edit', 'later failure'])('preserves a concurrent save before the first post-rename snapshot (%s)', change => {
    const f = fixture()
    const point = f.connect()
    const retire = vi.fn(() => undefined)
    const rename = fs.renameSync
    const [config] = f.files
    const saved = change === 'replace' ? 'original0' : 'customer0'
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to)
      if (to !== config || !String(from).includes('.xingmang-restore-')) return
      if (change === 'replace') {
        const external = path.join(f.root, 'external.tmp')
        fs.writeFileSync(external, saved)
        rename(external, config)
      } else fs.writeFileSync(config, saved)
    })
    if (change === 'later failure') {
      f.hooks.beforeRestoreCommit = (_, index) => { if (index === 1) throw new Error('second file failed') }
    }
    expect(() => f.restore(point, retire)).toThrow()
    expect(retire).not.toHaveBeenCalled()
    expect(f.contents()).toEqual([saved, 'managed1'])
    const rollback = fs.readdirSync(f.root).find(name => name.startsWith('config.toml.xingmang-rollback-'))
    expect(rollback && fs.readFileSync(path.join(f.root, rollback), 'utf8')).toBe('managed0')
  })

  it('keeps the original restore point usable after a fully rolled-back attempt', () => {
    const f = fixture('grok')
    const point = f.connect()
    f.hooks.beforeRestoreCommit = () => { throw new Error('interrupted') }
    expect(() => f.restore(point)).toThrow('interrupted')
    expect(f.contents()).toEqual(['managed0'])
    expect(f.capture(point.preSaveBackupId)).toEqual(point)
  })

  it('does not report a mixed restore as successful when a customer edits a committed file', () => {
    const f = fixture()
    const point = f.connect()
    f.hooks.beforeRestoreCommit = (_, index) => {
      if (index === 1) fs.writeFileSync(f.files[0], 'customer')
    }
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['customer', 'managed1'])
    expect(f.backups.inspect(point.preSaveBackupId).valid).toBe(true)
  })

  it('refuses a valid but changed original manifest after the pre-restore backup', () => {
    const f = fixture()
    const point = f.connect()
    const file = path.join(f.backups.rootDirectory(), point.preSaveBackupId, 'manifest.json')
    f.hooks.beforeBackupFile = (_, index) => {
      if (index !== 0) return
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
      manifest.files[1] = { ...manifest.files[1], existed: false, sha256: null, size: 0, backupRelativePath: null }
      fs.writeFileSync(file, JSON.stringify(manifest))
    }
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'managed1'])
  })

  it.each(['account', 'root'])('rolls back both files if the %s changes at the last commit', change => {
    const f = fixture()
    const point = f.connect()
    const other = path.join(f.directory, 'other')
    f.hooks.beforeRestoreCommit = (_, index) => {
      if (index !== 1) return
      if (change === 'account') f.state.current = false
      else f.state.roots = { ...f.state.roots, codexHome: other }
    }
    expect(() => f.restore(point)).toThrow()
    expect(f.contents()).toEqual(['managed0', 'managed1'])
    expect(fs.existsSync(other)).toBe(false)
    expect(fs.readdirSync(f.root).some(name => name.endsWith('.tmp'))).toBe(false)
  })

  it('strictly parses a minimal main-process-only record and rejects arbitrary extra fields', () => {
    const point = fixture('grok').connect()
    expect(parseWorkbenchConfigRestorePoint(point)).toEqual(point)
    for (const value of [
      null, [], {}, Object.create(point), { ...point, version: 2 }, { ...point, provider: 'gemini' },
      { ...point, root: '../custom' }, { ...point, root: point.root + '\0' }, { ...point, preSaveBackupId: '../other' },
      { ...point, fingerprint: 'abc' },
    ]) expect(() => parseWorkbenchConfigRestorePoint(value)).toThrow()
    fc.assert(fc.property(fc.string().filter(key => !Object.hasOwn(point, key)), key => {
      expect(() => parseWorkbenchConfigRestorePoint({ ...point, [key]: 'untrusted' })).toThrow()
    }))
  })
})
