import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import { canCreateSymbolicLink } from './symlink-capability.test-support'
import { pinVaultReadPath } from './vault-relocated-roots'

const temporaryDirectories: string[] = []

function profile() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-roots-')))
  temporaryDirectories.push(base)
  const home = path.join(base, 'alice')
  const moved = path.join(base, 'moved')
  fs.mkdirSync(home)
  fs.mkdirSync(moved)
  configureRelocatedFolderAccess('same-user', { homeDirectory: home })
  return { base, home, moved }
}

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('pinVaultReadPath', () => {
  it('reads only existing single-link project files and detects changes after selection', () => {
    const { home } = profile()
    const file = path.join(home, '工程.xingcanvas')
    const select = () => pinVaultReadPath(file, 'project', 'same-user')
    expect(select).toThrow()
    fs.writeFileSync(file, 'original')
    const pin = select()
    expect(pin.path).toBe(file)
    expect(pin.assertCurrent).not.toThrow()
    fs.linkSync(file, file + '.link')
    expect(pin.assertCurrent).toThrow()
    expect(select).toThrow()
    fs.unlinkSync(file + '.link')
    const beforeEdit = select()
    fs.writeFileSync(file, 'changed')
    expect(beforeEdit.assertCurrent).toThrow()
    expect(() => pinVaultReadPath(file, 'userData', 'same-user')).toThrow()
    expect(() => pinVaultReadPath(home, 'project', 'same-user')).toThrow()
  })

  it('keeps a missing output root absent and pins the first missing component', () => {
    const { home } = profile()
    const output = path.join(home, 'XingmangAI', 'realms', 'api-account')
    const pin = pinVaultReadPath(output, 'output', 'trusted-only')
    expect(pin.path).toBe(output)
    expect(pin.assertCurrent).not.toThrow()
    expect(fs.readdirSync(home)).toEqual([])
    fs.mkdirSync(path.join(home, 'XingmangAI'))
    expect(pin.assertCurrent).toThrow()
  })

  it('pins each ancestor even when the same final directory is put back', () => {
    const { home, moved } = profile()
    const directory = path.join(home, 'history')
    fs.mkdirSync(directory)
    const pin = pinVaultReadPath(directory, 'userData', 'same-user')
    fs.writeFileSync(path.join(home, 'other'), 'ok')
    expect(pin.assertCurrent).not.toThrow()
    fs.renameSync(home, path.join(moved, 'former'))
    fs.mkdirSync(home)
    fs.renameSync(path.join(moved, 'former', 'history'), directory)
    expect(pin.assertCurrent).toThrow()
  })

  it('rejects traversal in raw paths before normalizing with random inputs', () => {
    const { home } = profile()
    fc.assert(fc.property(fc.uuid(), (name) => {
      const raw = [home, name, '..', 'XingmangAI'].join(path.sep)
      expect(() => pinVaultReadPath(raw, 'output', 'same-user')).toThrow()
    }))
    for (const raw of ['relative', '//server/share', home + '\0other', home + '\nother']) {
      expect(() => pinVaultReadPath(raw, 'userData', 'same-user')).toThrow()
    }
  })

  it.runIf(canCreateSymbolicLink)('refuses a linked project file', () => {
    const { home, moved } = profile()
    const target = path.join(moved, 'real.xingcanvas')
    const file = path.join(home, 'alias.xingcanvas')
    fs.writeFileSync(target, 'original')
    fs.symlinkSync(target, file)
    expect(() => pinVaultReadPath(file, 'project', 'same-user')).toThrow()
  })

  it('never follows junctions without both a live Windows policy and same-user execution', () => {
    const { home, moved } = profile()
    const documents = path.join(home, 'Documents')
    const output = path.join(documents, 'XingmangAI')
    fs.symlinkSync(moved, documents, 'junction')
    expect(() => pinVaultReadPath(output, 'output', 'trusted-only')).toThrow()
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => false })
    expect(() => pinVaultReadPath(output, 'output', 'same-user')).toThrow()
    setRelocatedFolderPolicy(null)
    expect(() => pinVaultReadPath(output, 'output', 'same-user')).toThrow()
  })
})

describe.runIf(process.platform === 'win32')('Windows relocated vault roots', () => {
  it('pins a link above the home directory and the physical directories it leads to', () => {
    const { base, moved } = profile()
    const profiles = path.join(base, 'profiles')
    const home = path.join(profiles, 'user')
    fs.symlinkSync(moved, profiles, 'junction')
    const output = path.join(moved, 'user', 'XingmangAI')
    fs.mkdirSync(output, { recursive: true })
    configureRelocatedFolderAccess('same-user', { homeDirectory: home })
    const pin = pinVaultReadPath(path.join(home, 'XingmangAI'), 'output', 'same-user')
    expect(pin.path).toBe(output)
    expect(pin.assertCurrent).not.toThrow()
    fs.renameSync(output, output + '-original')
    fs.mkdirSync(output)
    expect(pin.assertCurrent).toThrow()
  })

  it('allows a moved profile, including home fallback output and arbitrary plain project parents', () => {
    const { home, moved } = profile()
    fs.rmdirSync(home)
    fs.symlinkSync(moved, home, 'junction')
    const project = path.join('work', 'example.xingcanvas')
    fs.mkdirSync(path.join(moved, 'work'))
    fs.writeFileSync(path.join(moved, project), 'original')
    for (const [kind, tail] of [
      ['output', 'XingmangAI'], ['userData', path.join('AppData', 'Roaming', 'manager')], ['project', project],
    ] as const) {
      const pin = pinVaultReadPath(path.join(home, tail), kind, 'same-user')
      expect(pin.path).toBe(path.join(moved, tail))
      expect(pin.assertCurrent).not.toThrow()
    }
  })

  it('allows relocated AppData but refuses junctions at application and output boundaries', () => {
    const { base, home, moved } = profile()
    const directory = path.join(home, 'AppData', 'Roaming', 'manager')
    fs.symlinkSync(moved, path.join(home, 'AppData'), 'junction')
    fs.mkdirSync(path.join(moved, 'Roaming'))
    const target = path.join(base, 'outside')
    fs.mkdirSync(target)
    const pin = pinVaultReadPath(directory, 'userData', 'same-user')
    expect(pin.path).toBe(path.join(moved, 'Roaming', 'manager'))
    fs.symlinkSync(target, directory, 'junction')
    expect(pin.assertCurrent).toThrow()
    expect(() => pinVaultReadPath(directory, 'userData', 'same-user')).toThrow()
    fs.symlinkSync(target, path.join(home, 'XingmangAI'), 'junction')
    const scoped = path.join(home, 'XingmangAI', 'realms', 'api-account')
    expect(() => pinVaultReadPath(scoped, 'output', 'same-user')).toThrow()
    fs.unlinkSync(path.join(home, 'XingmangAI'))
    fs.mkdirSync(path.dirname(scoped), { recursive: true })
    fs.symlinkSync(target, scoped, 'junction')
    expect(() => pinVaultReadPath(scoped, 'output', 'same-user')).toThrow()
  })

  it('2635-8: follows relocated Xingmang userData folder junctions only in same-user mode', () => {
    const { home, moved } = profile()
    const cases = [
      ['AppData', 'Roaming', '星芒AI管理工具'],
      ['AppData', 'Roaming', 'xingmang-ai-manager'],
      ['AppData', 'Local', '星芒AI管理工具'],
      ['AppData', 'Local', 'xingmang-ai-manager'],
      ['AppData', '星芒AI管理工具'],
      ['AppData', 'xingmang-ai-manager'],
      ['星芒AI管理工具'],
      ['xingmang-ai-manager'],
    ] as const
    for (const [index, segments] of cases.entries()) {
      const logical = path.join(home, ...segments)
      const target = path.join(moved, `target-${index}`)
      fs.mkdirSync(path.dirname(logical), { recursive: true })
      fs.mkdirSync(target, { recursive: true })
      fs.symlinkSync(target, logical, 'junction')
      const pin = pinVaultReadPath(logical, 'userData', 'same-user')
      expect(pin.path).toBe(target)
      expect(pin.assertCurrent).not.toThrow()
      expect(() => pinVaultReadPath(logical, 'userData', 'trusted-only')).toThrow()
    }
    const primary = path.join(home, 'AppData', 'Roaming', '星芒AI管理工具')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => false })
    expect(() => pinVaultReadPath(primary, 'userData', 'same-user')).toThrow()
    setRelocatedFolderPolicy(null)
    expect(() => pinVaultReadPath(primary, 'userData', 'same-user')).toThrow()
  })

  it('2635-8: rejects junctions or symlinks inside children of a relocated userData directory', () => {
    const { base, home, moved } = profile()
    const movedUserData = path.join(moved, 'xingmang-data')
    const decoy = path.join(base, 'decoy')
    fs.mkdirSync(movedUserData, { recursive: true })
    fs.mkdirSync(decoy, { recursive: true })
    const roamingUserData = path.join(home, 'AppData', 'Roaming', '星芒AI管理工具')
    fs.mkdirSync(path.dirname(roamingUserData), { recursive: true })
    fs.symlinkSync(movedUserData, roamingUserData, 'junction')

    for (const child of ['realms', 'ai-chat', 'canvas', 'recovery-inbox', 'chat-history', 'canvas-projects']) {
      const childPath = path.join(movedUserData, child)
      fs.symlinkSync(decoy, childPath, 'junction')
      try {
        expect(() => pinVaultReadPath(path.join(roamingUserData, child), 'userData', 'same-user')).toThrow()
        expect(() => pinVaultReadPath(path.join(roamingUserData, child, 'nested'), 'userData', 'same-user')).toThrow()
      } finally {
        fs.unlinkSync(childPath)
      }
    }

    const nestedRealm = path.join(movedUserData, 'realms', 'api-account')
    fs.mkdirSync(path.dirname(nestedRealm), { recursive: true })
    fs.symlinkSync(decoy, nestedRealm, 'junction')
    expect(() => pinVaultReadPath(path.join(roamingUserData, 'realms', 'api-account'), 'userData', 'same-user')).toThrow()

    const devRoamingUserData = path.join(home, 'AppData', 'Roaming', 'xingmang-ai-manager')
    fs.symlinkSync(movedUserData, devRoamingUserData, 'junction')
    expect(() => pinVaultReadPath(path.join(devRoamingUserData, 'realms', 'api-account'), 'userData', 'same-user')).toThrow()

    const homeDirectUserData = path.join(home, '星芒AI管理工具')
    fs.symlinkSync(movedUserData, homeDirectUserData, 'junction')
    expect(() => pinVaultReadPath(path.join(homeDirectUserData, 'realms', 'api-account'), 'userData', 'same-user')).toThrow()

    if (canCreateSymbolicLink) {
      const symChild = path.join(movedUserData, 'sym-child')
      fs.symlinkSync(decoy, symChild, 'dir')
      expect(() => pinVaultReadPath(path.join(roamingUserData, 'sym-child'), 'userData', 'same-user')).toThrow()
    }
  })

  it('2635-8: rejects relocated unrelated paths, second-hop links, missing or non-local or relative targets, and runtime TOCTOU swaps', () => {
    const { base, home, moved } = profile()

    // 1. Outside home directory (ProgramData)
    const outsideParent = path.join(base, 'ProgramData')
    const outsideLink = path.join(outsideParent, '星芒AI管理工具')
    fs.mkdirSync(outsideParent, { recursive: true })
    fs.symlinkSync(moved, outsideLink, 'junction')
    expect(() => pinVaultReadPath(outsideLink, 'userData', 'same-user')).toThrow()

    // 2. Unrelated paths directly under home / AppData, nested paths, and AppData\LocalLow
    for (const unrelatedSegments of [
      ['unrelated'],
      ['DirectUserDataLink'],
      ['AppData', 'Roaming', 'unrelated'],
      ['AppData', 'Local', 'unrelated'],
      ['AppData', 'unrelated'],
      ['AppData', 'LocalLow', '星芒AI管理工具'],
    ] as const) {
      const unrelatedPath = path.join(home, ...unrelatedSegments)
      fs.mkdirSync(path.dirname(unrelatedPath), { recursive: true })
      fs.symlinkSync(moved, unrelatedPath, 'junction')
      expect(() => pinVaultReadPath(unrelatedPath, 'userData', 'same-user')).toThrow()
      expect(() => pinVaultReadPath(path.join(unrelatedPath, 'nested'), 'userData', 'same-user')).toThrow()
    }

    // 3. Second-hop link inside relocation target
    const roaming = path.join(home, 'AppData', 'Roaming')
    fs.mkdirSync(roaming, { recursive: true })
    const intermediate = path.join(base, 'intermediate-userdata')
    fs.symlinkSync(moved, intermediate, 'junction')
    const devUserDataLink = path.join(roaming, 'xingmang-ai-manager')
    fs.symlinkSync(intermediate, devUserDataLink, 'junction')
    expect(() => pinVaultReadPath(devUserDataLink, 'userData', 'same-user')).toThrow()

    // 4. Missing target for a valid Xingmang userData junction must hit missing-target check
    fs.unlinkSync(devUserDataLink)
    fs.symlinkSync(path.join(base, 'does-not-exist'), devUserDataLink, 'junction')
    expect(() => pinVaultReadPath(devUserDataLink, 'userData', 'same-user')).toThrow('历史记录位置不存在')
    fs.unlinkSync(devUserDataLink)

    // 5. Non-local UNC target and relative link target rejected
    const target = path.join(moved, 'real-userdata')
    fs.mkdirSync(target, { recursive: true })
    const userDataLink = path.join(roaming, '星芒AI管理工具')
    fs.symlinkSync(target, userDataLink, 'junction')
    const readlinkOriginal = fs.readlinkSync.bind(fs)
    const uncSpy = vi.spyOn(fs, 'readlinkSync').mockImplementation((file, ...rest) => {
      if (path.resolve(String(file)) === path.resolve(userDataLink)) return '\\\\server\\share\\xingmang'
      return readlinkOriginal(file, ...(rest as []))
    })
    expect(() => pinVaultReadPath(userDataLink, 'userData', 'same-user')).toThrow('历史记录路径无效')
    uncSpy.mockRestore()

    const relativeSpy = vi.spyOn(fs, 'readlinkSync').mockImplementation((file, ...rest) => {
      if (path.resolve(String(file)) === path.resolve(userDataLink)) return '..\\real-userdata'
      return readlinkOriginal(file, ...(rest as []))
    })
    expect(() => pinVaultReadPath(userDataLink, 'userData', 'same-user')).toThrow('历史记录路径无效')
    relativeSpy.mockRestore()

    if (canCreateSymbolicLink) {
      const relativeTarget = path.relative(path.dirname(devUserDataLink), target)
      fs.symlinkSync(relativeTarget, devUserDataLink, 'dir')
      expect(() => pinVaultReadPath(devUserDataLink, 'userData', 'same-user')).toThrow('历史记录路径无效')
      fs.unlinkSync(devUserDataLink)
    }

    // 6. Runtime TOCTOU swaps invalidate pinned userData handle
    const another = path.join(base, 'another-userdata')
    fs.mkdirSync(another, { recursive: true })
    const pinSwapTarget = pinVaultReadPath(userDataLink, 'userData', 'same-user')
    expect(pinSwapTarget.path).toBe(target)
    expect(pinSwapTarget.assertCurrent).not.toThrow()
    fs.unlinkSync(userDataLink)
    fs.symlinkSync(another, userDataLink, 'junction')
    expect(() => pinSwapTarget.assertCurrent()).toThrow()

    const pinReplaceDir = pinVaultReadPath(userDataLink, 'userData', 'same-user')
    fs.unlinkSync(userDataLink)
    fs.mkdirSync(userDataLink)
    expect(() => pinReplaceDir.assertCurrent()).toThrow()

    fs.rmdirSync(userDataLink)
    fs.symlinkSync(target, userDataLink, 'junction')
    const pinRenameDest = pinVaultReadPath(userDataLink, 'userData', 'same-user')
    fs.renameSync(target, target + '-moved')
    fs.mkdirSync(target)
    expect(() => pinRenameDest.assertCurrent()).toThrow()

    const pinPolicyChange = pinVaultReadPath(userDataLink, 'userData', 'same-user')
    setRelocatedFolderPolicy(null)
    expect(() => pinPolicyChange.assertCurrent()).toThrow()
  })

  it('pins a relocated Documents folder without creating output and rejects retargeting or policy changes', () => {
    const { base, home, moved } = profile()
    const documents = path.join(home, 'Documents')
    fs.symlinkSync(moved, documents, 'junction')
    const tail = path.join('XingmangAI', 'realms', 'api-account')
    const select = () => pinVaultReadPath(path.join(documents, tail), 'output', 'same-user')
    const pin = select()
    expect(pin.path).toBe(path.join(moved, tail))
    expect(pin.assertCurrent).not.toThrow()
    expect(fs.readdirSync(moved)).toEqual([])
    fs.unlinkSync(documents)
    const another = path.join(base, 'another')
    fs.mkdirSync(another)
    fs.symlinkSync(another, documents, 'junction')
    expect(pin.assertCurrent).toThrow()
    const second = select()
    setRelocatedFolderPolicy(null)
    expect(second.assertCurrent).toThrow()
  })

  it('resolves the Desktop prefix alone, even though the normal home policy accepts nested links', () => {
    const { base, home, moved } = profile()
    const desktop = path.join(home, 'Desktop')
    fs.symlinkSync(moved, desktop, 'junction')
    const name = 'sample.xingcanvas'
    fs.writeFileSync(path.join(moved, name), 'original')
    const pin = pinVaultReadPath(path.join(desktop, name), 'project', 'same-user')
    expect(pin.path).toBe(path.join(moved, name))
    expect(pin.assertCurrent).not.toThrow()
    const redirect = path.join(base, 'redirect')
    fs.mkdirSync(redirect)
    fs.writeFileSync(path.join(redirect, name), 'redirected')
    for (const folder of [path.join(desktop, 'nested'), path.join(home, 'custom'), path.join(base, 'Desktop')]) {
      fs.symlinkSync(redirect, folder, 'junction')
      expect(() => pinVaultReadPath(path.join(folder, name), 'project', 'same-user')).toThrow()
    }
  })

  it('does not allow a second junction in a relocation target', () => {
    const { base, home, moved } = profile()
    const intermediate = path.join(base, 'intermediate')
    fs.symlinkSync(moved, intermediate, 'junction')
    fs.symlinkSync(intermediate, path.join(home, 'Documents'), 'junction')
    expect(() => pinVaultReadPath(path.join(home, 'Documents', 'XingmangAI'), 'output', 'same-user')).toThrow()
  })

  it('rejects device paths, drive-relative paths, UNC paths and alternate streams', () => {
    for (const raw of ['\\\\?\\C:\\x', '\\\\.\\C:\\x', 'C:x', '\\x', '\\\\host\\share\\x', 'C:\\x:stream']) {
      expect(() => pinVaultReadPath(raw, 'output', 'same-user')).toThrow()
    }
  })
})
