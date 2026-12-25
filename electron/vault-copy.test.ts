import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as bounded from './bounded-file'
import { accountRealms } from './realm-account'
import { activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import type { VaultContext } from './vault-context'
import { pinVaultCopy, type VaultCopyRecord, type VaultCopyTarget } from './vault-copy'
import { pinVaultReadPath } from './vault-relocated-roots'

const temporary: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function sample() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-copy-rollback-')))
  temporary.push(root)
  const customRoot = path.join(root, 'media')
  const realmId = 'xm-account'
  const { siteId, origin } = accountRealms[realmId]
  const owner = path.join(customRoot, realmId, 'user-7')
  fs.mkdirSync(owner, { recursive: true })
  const state = { held: true, onCheck() {}, failOnRelease: false, register: (_record: VaultCopyRecord) => true }
  const target: VaultCopyTarget = {
    customRoot, siteId, userId: '7', assertActive() {},
    async withLock(work) {
      const result = await work({
        assertHeld() {
          if (!state.held) throw new Error('lost lock')
          state.onCheck()
        },
        register(record): true {
          // @ts-expect-error Exercise a broken adapter that returns false at runtime.
          return state.register(record)
        },
      })
      if (state.failOnRelease) throw new Error('release')
      return result
    },
  }
  const context: VaultContext = {
    identity: { siteId, realmId, accountOrigin: origin, userId: '7', sessionRevision: 2 },
    userData: path.join(root, 'old'), legacyOutputRoot: path.join(root, 'output'), assertCurrent() {},
  }
  const copy = pinVaultCopy(context, target)
  const files = ['first', 'second'].map((value) => ({ path: 'assets/' + randomUUID() + '.png', bytes: Buffer.from(value) }))
  const content = JSON.stringify({ copyId: copy.copyId })
  const media = files.map((file) => path.join(copy.destination, file.path))
  const body = path.join(copy.destination, 'copy.json')
  const publish = () => copy.publish({ files, content })
  return { root, owner, state, media, body, content, context, target, destination: copy.destination, publish }
}

describe('vault copy rollback', () => {
  it('expands an existing short prefix before comparing a missing legacy path', () => {
    const { root, owner, context, target } = sample()
    // Model the runner's short TEMP spelling on any platform. The non-existent
    // suffix has no native realpath of its own.
    const expanded = path.join(path.dirname(root), 'long spelling of ' + path.basename(root))
    const native = fs.realpathSync.native
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(value => {
      const actual = native(value)
      return path.join(expanded, path.relative(native(root), actual))
    })
    const original = path.join(owner, 'missing', 'nested')
    expect(() => pinVaultCopy({ ...context, legacyOutputRoots: [original] }, target)).toThrow('重叠')
    const sibling = path.join(root, 'media-old', 'missing')
    expect(() => pinVaultCopy({ ...context, legacyOutputRoots: [sibling] }, target)).not.toThrow()
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it.runIf(process.platform === 'win32')('checks missing output below relocated Documents without rejecting a sibling', () => {
    const { root, owner, context, target } = sample()
    const home = path.join(root, 'home')
    const documents = path.join(home, 'Documents')
    const sibling = path.join(root, 'media-old')
    fs.mkdirSync(home)
    fs.mkdirSync(sibling)
    const previous = activeRelocatedFolderPolicy()
    try {
      configureRelocatedFolderAccess('same-user', { homeDirectory: home })
      for (const location of [owner, sibling]) {
        fs.symlinkSync(location, documents, 'junction')
        try {
          const output = pinVaultReadPath(path.join(documents, 'XingmangAI'), 'output', 'same-user')
          expect(output.path).toBe(path.join(fs.realpathSync.native(location), 'XingmangAI'))
          expect(fs.existsSync(output.path)).toBe(false)
          const select = () => pinVaultCopy({
            ...context, legacyOutputRoots: [output.path], assertCurrent: output.assertCurrent,
          }, target)
          if (location === owner) expect(select).toThrow('副本位置与原数据重叠')
          else expect(select).not.toThrow()
          expect(fs.readdirSync(location)).toEqual([])
        } finally { fs.unlinkSync(documents) }
      }
    } finally { setRelocatedFolderPolicy(previous) }
  })

  it.runIf(process.platform === 'win32')('2635-8: validates overlap and TOCTOU swaps for relocated userData without relaxing assertOriginal', async () => {
    const { root, owner, context, target } = sample()
    const home = path.join(root, 'home-userdata')
    const movedUserData = path.join(root, 'moved-drive', '星芒AI管理工具')
    const logicalUserData = path.join(home, 'AppData', 'Roaming', '星芒AI管理工具')
    fs.mkdirSync(path.dirname(logicalUserData), { recursive: true })
    fs.mkdirSync(movedUserData, { recursive: true })
    fs.symlinkSync(movedUserData, logicalUserData, 'junction')
    const previous = activeRelocatedFolderPolicy()
    try {
      configureRelocatedFolderAccess('same-user', { homeDirectory: home })
      const pinned = pinVaultReadPath(logicalUserData, 'userData', 'same-user')
      expect(pinned.path).toBe(fs.realpathSync.native(movedUserData))

      // Overlapping destination inside relocated physical userData must be rejected
      expect(() => pinVaultCopy({
        ...context, userData: pinned.path, assertCurrent: pinned.assertCurrent,
      }, { ...target, customRoot: movedUserData })).toThrow('副本位置与原数据重叠')

      // Unverified logical junction passed directly without pinVaultReadPath is still rejected
      expect(() => pinVaultCopy({
        ...context, userData: logicalUserData,
      }, target)).toThrow('副本位置无效')

      // Non-overlapping destination succeeds, and TOCTOU swap of relocated userData junction aborts publish
      const copy = pinVaultCopy({
        ...context, userData: pinned.path, assertCurrent: pinned.assertCurrent,
      }, target)
      expect(() => copy.check()).not.toThrow()
      fs.unlinkSync(logicalUserData)
      fs.mkdirSync(logicalUserData)
      expect(() => copy.check()).toThrow('历史记录位置已变化')
      await expect(copy.publish({
        files: [{ path: 'assets/' + randomUUID() + '.png', bytes: Buffer.from('img') }],
        content: JSON.stringify({ copyId: copy.copyId }),
      })).rejects.toThrow('历史记录位置已变化')
      expect(fs.readdirSync(owner)).toEqual([])
    } finally { setRelocatedFolderPolicy(previous) }
  })

  it('refuses an unverified legacy junction even when the last folder is absent', () => {
    const { root, owner, context, target } = sample()
    const alias = path.join(root, 'alias')
    fs.symlinkSync(owner, alias, 'junction')
    const original = path.join(alias, 'missing', 'nested')
    expect(() => pinVaultCopy({ ...context, legacyOutputRoots: [original] }, target)).toThrow()
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it('rejects overlap with any legacy output root before writing', () => {
    const { root, owner, context, target } = sample()
    for (const overlap of [root, owner, path.join(owner, 'missing')]) {
      const scope = { ...context, legacyOutputRoots: [context.legacyOutputRoot, overlap] }
      expect(() => pinVaultCopy(scope, target)).toThrow('重叠')
    }
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it('removes the first asset, the staged second asset and newly created empty directories on a link failure', async () => {
    const { owner, media, publish } = sample()
    const link = fs.linkSync.bind(fs)
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === media[1]) throw new Error('link failed')
      link(from, to)
    })
    await expect(publish()).rejects.toThrow('link failed')
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it.each(['fi', 'xx'])('only removes a partial write if the bytes match the expected prefix: %s', async (prefix) => {
    const { owner, publish } = sample()
    let part = ''
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (String(args[0]).endsWith('.part')) {
        part = String(args[0])
        const write = handle.write.bind(handle)
        vi.spyOn(handle, 'write').mockImplementationOnce(() => write(prefix)).mockRejectedValueOnce(new Error('disk full'))
      }
      return handle
    })
    await expect(publish()).rejects.toThrow('disk full')
    if (prefix === 'fi') expect(fs.readdirSync(owner)).toEqual([])
    else expect(fs.readFileSync(part, 'utf8')).toBe('xx')
  })

  it('rolls back a linked file when its first digest read fails, preserving existing directories', async () => {
    const { destination, media, publish } = sample()
    const existing = path.dirname(destination)
    fs.mkdirSync(existing, { recursive: true })
    const digest = bounded.readBoundedFileDigest
    let failed = false
    vi.spyOn(bounded, 'readBoundedFileDigest').mockImplementation(async (file, ...args) => {
      if (file === media[1] && !failed) {
        failed = true
        throw new Error('digest failed')
      }
      return digest(file, ...args)
    })
    await expect(publish()).rejects.toThrow('digest failed')
    expect(fs.readdirSync(existing)).toEqual([])
  })

  it.each(['false', 'throw'])('cleans up every file when registration fails with %s', async (failure) => {
    const { state, owner, publish } = sample()
    state.register = () => {
      if (failure === 'throw') throw new Error('registration failed')
      return false
    }
    await expect(publish()).rejects.toThrow(failure === 'throw' ? 'registration failed' : '登记')
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it('never rolls back a committed record when releasing the lock fails', async () => {
    const { state, media, body, content, publish } = sample()
    state.failOnRelease = true
    await expect(publish()).rejects.toThrow('release')
    expect(fs.readFileSync(body, 'utf8')).toBe(content)
    expect(fs.readFileSync(media[0], 'utf8')).toBe('first')
  })

  it('preserves an unexpected file in the destination without keeping the unregistered copy', async () => {
    const { state, destination, publish } = sample()
    state.register = () => {
      fs.writeFileSync(path.join(destination, 'other'), 'keep')
      return false
    }
    await expect(publish()).rejects.toThrow('登记')
    expect(fs.readdirSync(destination)).toEqual(['other'])
  })

  it('never deletes files without the original lock', async () => {
    const { state, media, body, content, publish } = sample()
    state.register = () => {
      state.held = false
      return false
    }
    await expect(publish()).rejects.toThrow('登记')
    expect(fs.readFileSync(body, 'utf8')).toBe(content)
    expect(fs.readFileSync(media[0], 'utf8')).toBe('first')
  })

  it('does not yield between the last proof and unlink during rollback', async () => {
    const { root, state, body, publish } = sample()
    const digest = bounded.readBoundedFileDigest
    let rollback = false
    let replaced = false
    state.register = () => {
      rollback = true
      return false
    }
    vi.spyOn(bounded, 'readBoundedFileDigest').mockImplementation(async (file, ...args) => {
      const result = await digest(file, ...args)
      if (rollback && file === body) {
        state.onCheck = () => {
          state.onCheck = () => {}
          queueMicrotask(() => {
            if (!fs.existsSync(body)) return
            fs.renameSync(body, path.join(root, 'moved'))
            fs.writeFileSync(body, 'other')
            replaced = true
          })
        }
      }
      return result
    })
    await expect(publish()).rejects.toThrow('登记')
    if (replaced) expect(fs.readFileSync(body, 'utf8')).toBe('other')
    else expect(fs.existsSync(body)).toBe(false)
  })

  it.each(['replace', 'rewrite', 'hardlink'])('preserves a changed asset after %s', async (change) => {
    const { root, state, media, publish } = sample()
    const asset = media[0]
    const other = path.join(root, 'other')
    state.register = () => {
      if (change === 'replace') {
        fs.renameSync(asset, other)
        fs.writeFileSync(asset, 'first')
      } else if (change === 'rewrite') fs.writeFileSync(asset, 'other')
      else fs.linkSync(asset, other)
      return false
    }
    await expect(publish()).rejects.toThrow('登记')
    expect(fs.readFileSync(asset, 'utf8')).toBe(change === 'rewrite' ? 'other' : 'first')
    if (change === 'hardlink') expect(fs.statSync(other).nlink).toBe(2)
  })

  it('does not unlink a same-content replacement of the staged file', async () => {
    const { root, publish } = sample()
    let replacement = ''
    vi.spyOn(fs, 'linkSync').mockImplementation((part) => {
      replacement = String(part)
      fs.renameSync(part, path.join(root, 'moved'))
      fs.writeFileSync(part, 'first')
      throw new Error('replaced')
    })
    await expect(publish()).rejects.toThrow('replaced')
    expect(fs.readFileSync(replacement, 'utf8')).toBe('first')
  })

  it.each(['replace', 'extra link'])('checks both names after publishing a link before dropping the staged name: %s', async (change) => {
    const { root, publish } = sample()
    const link = fs.linkSync.bind(fs)
    let staged = ''
    vi.spyOn(fs, 'linkSync').mockImplementation((part, final) => {
      link(part, final)
      staged = String(part)
      const outside = path.join(root, 'outside')
      if (change === 'replace') {
        fs.renameSync(part, outside)
        fs.writeFileSync(part, 'other')
      } else link(part, outside)
    })
    await expect(publish()).rejects.toThrow()
    expect(fs.readFileSync(staged, 'utf8')).toBe(change === 'replace' ? 'other' : 'first')
  })

  it('unwinds both owned names if the initial removal of the staged link fails once', async () => {
    const { owner, publish } = sample()
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('unlink failed') })
    await expect(publish()).rejects.toThrow('unlink failed')
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it.each(['junction', 'directory'])('stops if the destination becomes a different %s', async (change) => {
    const { root, destination, state, publish } = sample()
    const moved = path.join(root, 'moved')
    state.register = () => {
      fs.renameSync(destination, moved)
      if (change === 'junction') fs.symlinkSync(moved, destination, 'junction')
      else fs.mkdirSync(destination)
      return false
    }
    await expect(publish()).rejects.toThrow('登记')
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(change === 'junction')
    expect(fs.readdirSync(moved).sort()).toEqual(['assets', 'copy.json'])
  })

  it('does not clean through a replaced realm directory even if the owner directory was moved back intact', async () => {
    const { root, owner, state, body, content, publish } = sample()
    state.register = () => {
      const realm = path.dirname(owner)
      const moved = path.join(root, 'moved')
      fs.renameSync(realm, moved)
      fs.mkdirSync(realm)
      fs.renameSync(path.join(moved, path.basename(owner)), owner)
      return false
    }
    await expect(publish()).rejects.toThrow('登记')
    expect(fs.readFileSync(body, 'utf8')).toBe(content)
  })
})
