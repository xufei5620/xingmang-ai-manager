import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkbenchConfigRestorePoint } from './workbench-config-restore'
import { createWorkbenchRestoreStore, type WorkbenchRestoreOwner } from './workbench-restore-store'

const roots: string[] = []
const owner = { siteId: 'xm', userId: 7 } as const
const otherOwners: WorkbenchRestoreOwner[] = [{ siteId: 'api', userId: 7 }, { siteId: 'xm', userId: 8 }]

function current() {}
function expired() { throw new Error('账号已切换') }

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-restore-store-')))
  roots.push(root)
  const directory = path.join(root, 'records')
  const store = createWorkbenchRestoreStore(directory)
  const point: WorkbenchConfigRestorePoint = {
    version: 1, provider: 'codex', root: path.join(root, 'custom'),
    preSaveBackupId: '20261125123000000-12345678-1234-4234-8234-123456789012',
    fingerprint: 'a'.repeat(64),
  }
  function file() {
    const files = fs.readdirSync(directory)
    expect(files).toHaveLength(1)
    return path.join(directory, files[0])
  }
  return { root, directory, store, point, file }
}

describe('workbench restore store', () => {
  it('survives a restart for the same account without persisting session or credential fields', () => {
    const { store, point, file, directory } = fixture()
    const lease = { ...owner, sessionRevision: 11, apiKey: 'sk-synthetic-secret' }
    expect(store.read(owner, 'codex')).toBeNull()
    expect(fs.existsSync(directory)).toBe(false)
    store.save(lease, point, current)
    expect(fs.readFileSync(file(), 'utf8')).not.toMatch(/apiKey|sk-synthetic-secret|sessionRevision/)
    const reopened = createWorkbenchRestoreStore(directory)
    const renewed = { ...owner, sessionRevision: 12 }
    expect(reopened.read(renewed, 'codex')).toEqual(point)
    reopened.remove(renewed, point, current)
    expect(store.read(owner, 'codex')).toBeNull()
    expect(() => reopened.remove(renewed, point, current)).toThrow()
    expect(fs.existsSync(point.root)).toBe(false)
  })

  it('blocks every other account at the same root until removal, without opening its point', () => {
    const { store, point, file, directory } = fixture()
    fs.mkdirSync(point.root)
    store.assertVacant('codex', point.root)
    store.save(owner, point, current)
    const reopened = createWorkbenchRestoreStore(directory)
    const target = file()
    const reads = vi.spyOn(fs, 'openSync')
    for (const other of otherOwners) {
      expect(reopened.read(other, 'codex')).toBeNull()
      expect(() => reopened.assertVacant('codex', point.root)).toThrow('已有原配置恢复记录')
      expect(() => reopened.save(other, point, current)).toThrow('已有原配置恢复记录')
    }
    expect(reads.mock.calls.some(([name]) => name === target)).toBe(false)
    reads.mockRestore()
    expect(reopened.read(owner, 'codex')).toEqual(point)
    reopened.remove(owner, point, current)
    reopened.assertVacant('codex', point.root)
    reopened.save(otherOwners[0], point, current)
    expect(store.read(otherOwners[0], 'codex')).toEqual(point)
  })

  it('keeps a damaged record occupied without blocking other directories or tools', () => {
    const { store, point, file } = fixture()
    store.save(owner, point, current)
    const damaged = file()
    fs.writeFileSync(damaged, '{')
    expect(() => store.assertVacant('codex', point.root)).toThrow()
    const claude = { ...point, provider: 'claude' } as const
    store.save(owner, claude, current)
    for (const [index, other] of otherOwners.entries()) {
      expect(store.read(other, 'codex')).toBeNull()
      expect(() => store.remove(other, point, current)).toThrow()
      expect(() => store.save(other, point, current)).toThrow()
      const separate = { ...point, root: point.root + '-' + index }
      store.assertVacant('codex', separate.root)
      store.save(other, separate, current)
    }
    expect(store.read(owner, 'claude')).toEqual(claude)
    store.remove(owner, claude, current)
    for (const [index, other] of otherOwners.entries()) {
      const separate = { ...point, root: point.root + '-' + index }
      expect(store.read(other, 'codex')).toEqual(separate)
      store.remove(other, separate, current)
    }
    expect(fs.readFileSync(damaged, 'utf8')).toBe('{')
  })

  it('blocks a moved physical directory and the recreated original path independently', () => {
    const { store, point } = fixture()
    fs.mkdirSync(point.root)
    store.save(owner, point, current)
    const renamed = point.root + '-renamed'
    fs.renameSync(point.root, renamed)
    fs.mkdirSync(point.root)
    expect(() => store.assertVacant('codex', renamed)).toThrow('已有原配置恢复记录')
    expect(() => store.assertVacant('codex', point.root)).toThrow('已有原配置恢复记录')
    expect(() => store.save(otherOwners[0], { ...point, root: renamed }, current)).toThrow()
    store.assertVacant('claude', renamed)
  })

  it.runIf(process.platform === 'win32')('blocks case variants and extended drive aliases on Windows', () => {
    const { store, point } = fixture()
    fs.mkdirSync(point.root)
    store.save(owner, point, current)
    for (const alias of [point.root.toUpperCase(), path.toNamespacedPath(point.root)]) {
      expect(() => store.assertVacant('codex', alias)).toThrow()
      expect(() => store.save(otherOwners[1], { ...point, root: alias }, current)).toThrow()
    }
    fs.rmdirSync(point.root)
    expect(() => store.assertVacant('codex', point.root.toUpperCase())).toThrow('已有原配置恢复记录')
  })

  it('rejects an unrecognizable record name without revealing its contents', () => {
    const { store, point, file, directory } = fixture()
    store.save(owner, point, current)
    fs.renameSync(file(), path.join(directory, 'broken.json'))
    expect(() => store.assertVacant('codex', point.root)).toThrow(/恢复记录/)
    expect(() => store.save(otherOwners[1], point, current)).toThrow()
    expect(fs.readdirSync(directory)).toEqual(['broken.json'])
  })

  it('never treats a truncated directory scan as an empty index', () => {
    const { store, point, directory } = fixture()
    fs.mkdirSync(directory)
    for (let i = 0; i < 513; i++) fs.writeFileSync(path.join(directory, String(i)), '')
    expect(() => store.assertVacant('codex', point.root)).toThrow(/安全上限/)
    expect(() => store.save(owner, point, current)).toThrow(/安全上限/)
  })

  it('aborts when the physical root changes during staging', () => {
    const { store, point, directory } = fixture()
    fs.mkdirSync(point.root)
    let checks = 0
    expect(() => store.save(owner, point, () => {
      if (++checks !== 2) return
      fs.renameSync(point.root, point.root + '-moved')
      fs.mkdirSync(point.root)
    })).toThrow('配置目录已变化')
    expect(fs.readdirSync(directory)).toEqual([])
  })

  it('refuses records transplanted from another account or tool, even with an identical point', () => {
    const { store, point, file } = fixture()
    store.save(owner, point, current)
    const bytes = fs.readFileSync(file())
    store.remove(owner, point, current)
    for (const [account, record] of [
      [otherOwners[0], point], [otherOwners[1], point], [owner, { ...point, provider: 'grok' }],
    ] as const) {
      store.save(account, record, current)
      const target = file()
      const original = fs.readFileSync(target)
      fs.writeFileSync(target, bytes)
      expect(() => store.read(account, record.provider)).toThrow()
      expect(() => store.remove(account, record, current)).toThrow()
      expect(() => store.save(account, record, current)).toThrow()
      expect(fs.readFileSync(target)).toEqual(bytes)
      fs.writeFileSync(target, original)
      store.remove(account, record, current)
    }
  })

  it('never replaces a live point and compares the whole original before deleting', () => {
    const { store, point } = fixture()
    store.save(owner, point, current)
    expect(() => store.save(owner, point, current)).toThrow()
    for (const changed of [
      { ...point, fingerprint: 'b'.repeat(64) },
      { ...point, root: point.root + '-other' },
      { ...point, preSaveBackupId: point.preSaveBackupId.slice(0, -1) + '3' },
    ]) {
      expect(() => store.save(owner, changed, current)).toThrow()
      expect(() => store.remove(owner, changed, current)).toThrow()
      expect(store.read(owner, 'codex')).toEqual(point)
    }
  })

  it('checks the lease before staging and again at replacement and deletion', () => {
    const { store, directory, point } = fixture()
    expect(() => store.save(owner, point, expired)).toThrow('账号已切换')
    expect(fs.existsSync(directory)).toBe(false)
    let checks = 0
    expect(() => store.save(owner, point, () => {
      if (++checks > 1) expired()
    })).toThrow('账号已切换')
    expect(fs.readdirSync(directory)).toEqual([])
    store.save(owner, point, current)
    expect(() => store.remove(owner, point, expired)).toThrow('账号已切换')
    expect(store.read(owner, 'codex')).toEqual(point)
  })

  it('preserves a record that appears during staging or changes just before removal', () => {
    const { store, point, file } = fixture()
    const replacement = { ...point, fingerprint: 'b'.repeat(64) }
    store.save(owner, replacement, current)
    const target = file()
    const bytes = fs.readFileSync(target)
    store.remove(owner, replacement, current)
    let checks = 0
    expect(() => store.save(otherOwners[0], point, () => {
      if (++checks === 2) fs.writeFileSync(target, bytes)
    })).toThrow()
    expect(store.read(otherOwners[0], 'codex')).toBeNull()
    expect(store.read(owner, 'codex')).toEqual(replacement)
    store.remove(owner, replacement, current)
    store.save(owner, point, current)
    expect(() => store.remove(owner, point, () => fs.writeFileSync(target, bytes))).toThrow()
    expect(store.read(owner, 'codex')).toEqual(replacement)
  })

  it('fails closed for corrupt, oversized or altered records without exposing their contents', () => {
    const { store, point, file } = fixture()
    store.save(owner, point, current)
    const target = file()
    const original = fs.readFileSync(target, 'utf8')
    for (const damaged of [
      '', 'sk-synthetic-secret', 'null', '{}', 'x'.repeat(256 * 1024),
      original.replace(point.fingerprint, 'f'.repeat(64)),
      original.replace('{"', '{"apiKey":"sk-synthetic-secret","'),
    ]) {
      fs.writeFileSync(target, damaged)
      expect(() => store.read(owner, 'codex')).toThrow(/恢复记录/)
      expect(() => store.remove(owner, point, current)).toThrow()
      expect(() => store.save(owner, point, current)).toThrow()
      expect(fs.readFileSync(target, 'utf8')).toBe(damaged)
    }
  })

  it.each(['hard link', 'junction'])('rejects a %s on the record path', kind => {
    const { store, point, file, root, directory } = fixture()
    store.save(owner, point, current)
    const target = file()
    const link = path.join(root, 'link')
    let checked = store
    try {
      if (kind === 'hard link') fs.linkSync(target, link)
      else fs.symlinkSync(directory, link, 'junction')
    } catch (error) {
      // AppContainer denies both link types. Simulate only their metadata
      // there; CI must still exercise the real filesystem.
      if (process.platform !== 'win32' || process.env.CI || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      const lstat = fs.lstatSync
      vi.spyOn(fs, 'lstatSync').mockImplementation(((name: fs.PathLike, options?: fs.StatSyncOptions) => {
        const info = lstat(name, options)
        if (info && kind === 'hard link' && name === target) return Object.assign(info, { nlink: options?.bigint ? 2n : 2 })
        if (info && kind === 'junction' && name === directory) return Object.assign(info, { isSymbolicLink: () => true })
        return info
      }) as typeof fs.lstatSync)
    }
    if (kind === 'junction' && fs.existsSync(link)) checked = createWorkbenchRestoreStore(link)
    expect(() => checked.assertVacant('codex', point.root)).toThrow()
    expect(() => checked.read(owner, 'codex')).toThrow()
    expect(() => checked.remove(owner, point, current)).toThrow()
    expect(() => checked.save(kind === 'junction' ? otherOwners[0] : owner, point, current)).toThrow()
    expect(fs.readdirSync(directory)).toEqual([path.basename(target)])
  })

  it('rejects malformed scopes and unexpected fields before creating any files', () => {
    const { store, directory, point } = fixture()
    expect(() => createWorkbenchRestoreStore('../relative')).toThrow()
    expect(() => store.assertVacant('codex', '../relative')).toThrow()
    // @ts-expect-error An unrecognized provider cannot bypass the occupancy check.
    expect(() => store.assertVacant('../codex', point.root)).toThrow()
    for (const userId of [0, -1, 1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { ...owner, userId }
      expect(() => store.read(invalid, 'codex')).toThrow()
      expect(() => store.save(invalid, point, current)).toThrow()
      expect(() => store.remove(invalid, point, current)).toThrow()
    }
    const unexpected = { ...point, apiKey: 'sk-synthetic-secret' }
    expect(() => store.save(owner, unexpected, current)).toThrow()
    expect(() => store.save(owner, { ...point, root: '../relative' }, current)).toThrow()
    // @ts-expect-error A retired provider cannot select a restore record.
    expect(() => store.read(owner, 'gemini')).toThrow()
    fc.assert(fc.property(fc.string().filter(value => value !== 'xm' && value !== 'api'), siteId => {
      // @ts-expect-error An arbitrary site must never be used as a path segment.
      expect(() => store.read({ siteId, userId: 7 }, 'codex')).toThrow()
    }))
    expect(fs.existsSync(directory)).toBe(false)
  })
})
