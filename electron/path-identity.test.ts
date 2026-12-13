import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertSafeConfigPath } from './config-files-context'
import { sameLocalPathIdentity, verifyOrdinaryWindowsChain } from './path-identity'
import { acceptsWindowsRelocationTarget, configureRelocatedFolderAccess, setRelocatedFolderPolicy, verifyPlainProfilePath } from './relocated-folders'
import { canCreateSymbolicLink } from './symlink-capability.test-support'

const temporaryDirectories: string[] = []
const hostPlatform = process.platform

function hasOnlyOrdinaryWindowsPathComponents(value: string): boolean {
  if (process.platform !== 'win32') return false
  const resolved = path.win32.resolve(value)
  const root = path.win32.parse(resolved).root
  const components = [root]
  let current = root
  for (const name of resolved.slice(root.length).split(path.win32.sep)) {
    if (!name) continue
    current = path.win32.join(current, name)
    components.push(current)
  }
  try {
    for (const component of components) {
      const before = fs.lstatSync(component, { bigint: true })
      if (before.isSymbolicLink()) return false
      const dereferenced = fs.statSync(component, { bigint: true })
      const after = fs.lstatSync(component, { bigint: true })
      if (
        after.isSymbolicLink()
        || before.dev !== dereferenced.dev
        || before.ino !== dereferenced.ino
        || before.mode !== dereferenced.mode
        || before.dev !== after.dev
        || before.ino !== after.ino
        || before.mode !== after.mode
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

const windowsTempHasNativeAlias = process.platform === 'win32'
  && hasOnlyOrdinaryWindowsPathComponents(os.tmpdir())
  && path.win32.resolve(os.tmpdir()).toLowerCase() !== fs.realpathSync.native(os.tmpdir()).toLowerCase()

afterEach(() => {
  vi.restoreAllMocks()
  Object.defineProperty(process, 'platform', { value: hostPlatform })
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('sameLocalPathIdentity', () => {
  it.runIf(process.platform === 'darwin')('recognizes only the exact Darwin system aliases', () => {
    expect(sameLocalPathIdentity('/var/app/data.json', '/private/var/app/data.json')).toBe(true)
    expect(sameLocalPathIdentity('/tmp/app/data.json', '/private/tmp/app/data.json')).toBe(true)
    expect(sameLocalPathIdentity('/etc/hosts', '/private/etc/hosts')).toBe(true)
    expect(sameLocalPathIdentity('/variable/app', '/private/variable/app')).toBe(false)
  })

  it.runIf(canCreateSymbolicLink)('does not equate an arbitrary symbolic link with its target', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-path-identity-'))
    temporaryDirectories.push(directory)
    const target = path.join(directory, 'target')
    const link = path.join(directory, 'link')
    fs.mkdirSync(target)
    fs.symlinkSync(target, link)

    expect(sameLocalPathIdentity(link, fs.realpathSync(link))).toBe(false)
  })

  it.runIf(windowsTempHasNativeAlias)(
    'recognizes an ordinary Windows temp child through its native path spelling',
    () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-path-identity-'))
      temporaryDirectories.push(directory)
      const child = path.join(directory, 'child')
      fs.mkdirSync(child)
      const canonicalChild = fs.realpathSync.native(child)

      expect(path.resolve(child).toLowerCase()).not.toBe(canonicalChild.toLowerCase())
      expect(sameLocalPathIdentity(child, canonicalChild)).toBe(true)
    },
  )

  it.runIf(process.platform === 'win32')('does not equate a Windows junction with its target', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-path-identity-'))
    temporaryDirectories.push(directory)
    const target = path.join(directory, 'target')
    const junction = path.join(directory, 'junction')
    fs.mkdirSync(target)
    fs.mkdirSync(path.join(target, 'child'))
    fs.symlinkSync(target, junction, 'junction')
    const childThroughJunction = path.join(junction, 'child')

    expect(
      sameLocalPathIdentity(childThroughJunction, fs.realpathSync.native(childThroughJunction)),
    ).toBe(false)
  })

  it('walks an extended UNC path from the share root', () => {
    const ordinaryPath = '\\\\server\\share\\directory'
    const extendedPath = '\\\\?\\UNC\\server\\share\\directory'
    const expectedComponents = [
      '\\\\server\\share\\',
      ordinaryPath,
      '\\\\?\\UNC\\server\\share\\',
      extendedPath,
    ]
    const visitedComponents: string[] = []
    const stats = fs.statSync(os.tmpdir(), { bigint: true })
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(fs, 'lstatSync').mockImplementation((component) => {
      visitedComponents.push(String(component))
      return stats as never
    })
    vi.spyOn(fs, 'statSync').mockReturnValue(stats as never)
    vi.spyOn(fs.realpathSync, 'native').mockReturnValue(ordinaryPath)

    expect(sameLocalPathIdentity(ordinaryPath, extendedPath)).toBe(true)
    expect([...new Set(visitedComponents)]).toEqual(expectedComponents)
  })

  it('does not treat a user-controlled drive mapping as an ordinary native alias', () => {
    const mappedPath = 'X:\\workspace\\child'
    const targetPath = 'C:\\users\\tester\\workspace\\child'
    const stats = fs.statSync(os.tmpdir(), { bigint: true })
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(fs, 'lstatSync').mockReturnValue(stats as never)
    vi.spyOn(fs, 'statSync').mockReturnValue(stats as never)
    vi.spyOn(fs.realpathSync, 'native').mockReturnValue(targetPath)

    expect(sameLocalPathIdentity(mappedPath, targetPath)).toBe(false)
  })

  it('rejects a mapped drive even when both inputs keep the same non-native spelling', () => {
    const mappedPath = 'X:\\workspace\\child'
    const nativeTarget = 'C:\\users\\tester\\workspace\\child'
    const stats = fs.statSync(os.tmpdir(), { bigint: true })
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(fs, 'lstatSync').mockReturnValue(stats as never)
    vi.spyOn(fs, 'statSync').mockReturnValue(stats as never)
    vi.spyOn(fs.realpathSync, 'native').mockReturnValue(nativeTarget)

    expect(sameLocalPathIdentity(mappedPath, mappedPath)).toBe(false)
  })

  it('distinguishes case-only Windows paths with different file identities', () => {
    const lowerPath = 'C:\\case-sensitive\\file'
    const upperPath = 'C:\\case-sensitive\\FILE'
    const ordinaryStats = {
      dev: 1n,
      ino: 100n,
      mode: 0o100644n,
      isSymbolicLink: () => false,
    }
    const distinctStats = { ...ordinaryStats, ino: 101n }
    const statsFor = (value: fs.PathLike) => (
      String(value) === upperPath ? distinctStats : ordinaryStats
    )
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(fs, 'lstatSync').mockImplementation((value) => statsFor(value) as never)
    vi.spyOn(fs, 'statSync').mockImplementation((value) => statsFor(value) as never)
    vi.spyOn(fs.realpathSync, 'native').mockImplementation((value) => String(value))

    expect(sameLocalPathIdentity(lowerPath, upperPath)).toBe(false)
  })
})

describe('ordinary Windows profile chain', () => {
  const home = 'C:\\Users\\tester'
  const child = home + '\\.codex'
  const leaf = child + '\\auth.json'

  function disk() {
    const template = fs.statSync(os.tmpdir(), { bigint: true })
    const ids = new Map<string, bigint>()
    const calls: string[] = []
    const model = {
      missing: '',
      link: '',
      denied: '',
      change: (_name: string, _op: string, _visit: number) => false,
    }
    function visit(name: string, op: string) {
      const key = op + ':' + name
      calls.push(key)
      if (name === model.denied) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return model.change(name, op, calls.filter(item => item === key).length)
    }
    function stats(name: string, op: string) {
      const changed = visit(name, op)
      if (name === model.missing && !changed) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      if (!ids.has(name)) ids.set(name, BigInt(ids.size + 1) + 2n ** 56n)
      return Object.assign(Object.create(template), {
        ino: changed ? 1n : ids.get(name),
        isSymbolicLink: () => name === model.link,
      })
    }
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => {
      if (!options?.bigint) throw new Error('expected BigInt identity')
      return stats(String(name), 'lstat')
    })
    vi.spyOn(fs, 'statSync').mockImplementation((name, options) => {
      if (!options?.bigint) throw new Error('expected BigInt identity')
      return stats(String(name), 'stat')
    })
    const resolve = vi.spyOn(fs, 'realpathSync').mockImplementation(name => visit(String(name), 'real') ? 'C:\\Alias' : String(name))
    Object.assign(resolve, { native: (name: string) => visit(name, 'native') ? 'D:\\other' : name })
    return { model, calls, ids }
  }

  it('checks both identities at every level with linear cost and no reuse across calls', () => {
    const { calls } = disk()
    const target = home + '\\child'.repeat(11)
    expect(verifyOrdinaryWindowsChain(target)).toBe(true)
    const once = calls.slice()
    for (const name of ['C:\\', 'C:\\Users', home, target]) {
      expect(once.filter(c => c === 'stat:' + name)).toHaveLength(2)
      expect(once.filter(c => c === 'lstat:' + name)).toHaveLength(5)
      expect(once.filter(c => c === 'native:' + name)).toHaveLength(4)
    }
    expect(once).toHaveLength(12 * 14)
    expect(verifyOrdinaryWindowsChain(target)).toBe(true)
    expect(calls).toEqual([...once, ...once])
  })

  it.each([['lstat', 2], ['stat', 1], ['lstat', 3], ['stat', 2], ['native', 2], ['native', 3], ['native', 4]] as const)(
    'fails closed on an intermediate %s change at observation %i', (operation, at) => {
      const { model } = disk()
      model.change = (name, op, visit) => name === home && op === operation && visit === at
      expect(() => verifyOrdinaryWindowsChain(leaf)).toThrow('路径')
    },
  )

  it('rechecks the first missing component and its existing parent without probing descendants', () => {
    const { model, calls } = disk()
    model.missing = child
    expect(verifyOrdinaryWindowsChain(leaf)).toBe(true)
    expect(calls.filter(c => c === 'lstat:' + child)).toHaveLength(2)
    expect(calls.some(c => c.endsWith(leaf))).toBe(false)
    calls.length = 0
    model.change = name => name === child && calls.filter(c => c === 'lstat:' + child).length === 2
    expect(() => verifyOrdinaryWindowsChain(leaf)).toThrow('路径')
    calls.length = 0
    model.change = (name, op, visit) => name === home && op === 'stat' && visit === 2
    expect(() => verifyOrdinaryWindowsChain(leaf)).toThrow('路径')
  })

  it('does not treat denied reads or duplicate component identities as ordinary', () => {
    const { model, ids } = disk()
    model.denied = child
    expect(() => verifyOrdinaryWindowsChain(leaf)).toThrow('路径')
    model.denied = ''
    ids.set(child, ids.get(home)!)
    expect(() => verifyOrdinaryWindowsChain(leaf)).toThrow('路径')
  })

  it('never enters the ordinary walk before policy setup, outside the home or after elevation', () => {
    const { calls } = disk()
    try {
      setRelocatedFolderPolicy(null)
      expect(verifyPlainProfilePath(leaf)).toBe(false)
      setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: acceptsWindowsRelocationTarget })
      expect(verifyPlainProfilePath(home + '-other\\auth.json')).toBe(false)
      expect(calls).toHaveLength(0)
      expect(verifyPlainProfilePath(leaf)).toBe(true)
      calls.length = 0
      configureRelocatedFolderAccess('trusted-only')
      expect(verifyPlainProfilePath(leaf)).toBe(false)
      expect(calls).toHaveLength(0)
    } finally {
      setRelocatedFolderPolicy(null)
    }
  })

  it('uses the general algorithm for stable native aliases but refuses a changing one', () => {
    const { model } = disk()
    model.change = (name, op) => name === home && op === 'native'
    expect(verifyOrdinaryWindowsChain(leaf)).toBe(false)
    model.change = (name, op) => name === home && op === 'real'
    expect(verifyOrdinaryWindowsChain(leaf)).toBe(false)
    model.change = (name, op, visit) => name === child && op === 'real' && visit === 1
    expect(() => verifyOrdinaryWindowsChain(leaf)).toThrow('路径')
  })

  it('leaves junctions, short names, namespace paths and shares to the original walk', () => {
    const { model, calls } = disk()
    for (const name of ['\\\\server\\share\\a', '\\\\?\\C:\\a', 'C:\\USER~1\\a']) {
      expect(verifyOrdinaryWindowsChain(name)).toBe(false)
    }
    expect(calls).toHaveLength(0)
    model.link = child
    expect(verifyOrdinaryWindowsChain(leaf)).toBe(false)
    expect(calls.some(c => c.endsWith(leaf))).toBe(false)
  })
})

describe('direct Windows config child', () => {
  const home = 'C:\\Users\\tester'
  const root = home + '\\.codex'
  const file = root + '\\auth.json'
  const prefixes = ['C:\\', 'C:\\Users', home, root, file]

  // Model stable identities above Number.MAX_SAFE_INTEGER. An entire second
  // walk can be internally consistent and still be looking at a different tree.
  function profile(
    change: (name: string, visit: number) => string = () => '',
    alias: (name: string, visit: number) => boolean = () => false,
  ) {
    const directory = fs.statSync(os.tmpdir(), { bigint: true })
    const regular = fs.statSync(__filename, { bigint: true })
    const reads = new Map<string, number>()
    const calls: string[] = []
    const native: string[] = []
    function stats(name: string, bigint: boolean) {
      const visit = (reads.get(name) ?? 0) + 1
      reads.set(name, visit)
      const fault = change(name, visit)
      if (fault === 'missing' || fault === 'denied') {
        throw Object.assign(new Error(fault), { code: fault === 'missing' ? 'ENOENT' : 'EACCES' })
      }
      const base = name === file ? regular : directory
      return Object.assign(Object.create(base), {
        dev: fault === 'volume' ? 2n : 1n,
        ino: 2n ** 56n + BigInt(2 * prefixes.indexOf(name)) + (fault === 'replace' ? 1n : 0n),
        nlink: bigint ? (fault === 'hardlink' ? 2n : 1n) : 1,
        isSymbolicLink: () => fault === 'link',
      })
    }
    Object.defineProperty(process, 'platform', { value: 'win32' })
    if (hostPlatform !== 'win32') {
      vi.spyOn(path, 'resolve').mockImplementation(path.win32.resolve)
      vi.spyOn(path, 'relative').mockImplementation(path.win32.relative)
      vi.spyOn(path, 'dirname').mockImplementation(path.win32.dirname)
      vi.spyOn(path, 'join').mockImplementation(path.win32.join)
    }
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: acceptsWindowsRelocationTarget })
    vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => stats(String(name), Boolean(options?.bigint)))
    vi.spyOn(fs, 'statSync').mockImplementation((name, options) => {
      calls.push(String(name))
      if (!options?.bigint) throw new Error('expected BigInt')
      return stats(String(name), true)
    })
    const real = vi.spyOn(fs, 'realpathSync').mockImplementation(name => String(name))
    Object.assign(real, { native: (name: string) => {
      native.push(name)
      return alias(name, native.filter(item => item === name).length) ? name.toUpperCase() : name
    } })
    return { calls, native, reads }
  }

  afterEach(() => setRelocatedFolderPolicy(null))

  it.each(['file', 'parent'] as const)('performs exactly two complete bidirectional walks per %s assertion', target => {
    const { calls, native } = profile()
    const walk = [...prefixes, ...prefixes.slice().reverse()]
    for (let i = 0; i < 2; i++) {
      assertSafeConfigPath(file, root, target)
      expect(calls.splice(0)).toEqual([...walk, ...walk])
      for (const name of prefixes) {
        const canonical = name === root || (name === file && target === 'file')
        expect(native.filter(item => item === name)).toHaveLength(canonical ? 9 : 8)
      }
      native.length = 0
    }
  })

  it.each(prefixes)('rejects replacement of %s between otherwise stable walks', prefix => {
    profile((name, visit) => name === prefix && visit > 7 ? 'replace' : '')
    expect(() => assertSafeConfigPath(file, root, 'file')).toThrow()
  })

  it.each(['missing', 'link', 'denied', 'volume', 'hardlink'])('never retries a second walk after a %s change', fault => {
    const prefix = fault === 'hardlink' ? file : root
    profile((name, visit) => name === prefix && visit === 8 ? fault : '')
    expect(() => assertSafeConfigPath(file, root, 'parent')).toThrow()
  })

  it('reproves a missing leaf and the entire parent chain for a new file', () => {
    const { calls, reads } = profile(name => name === file ? 'missing' : '')
    assertSafeConfigPath(file, root, 'file')
    const parents = prefixes.slice(0, -1)
    const walk = [...parents, ...parents.slice().reverse()]
    expect(calls).toEqual([...walk, ...walk])
    expect(reads.get(file)).toBeGreaterThanOrEqual(7)
  })

  it('rejects a previously absent temporary child appearing between walks', () => {
    profile((name, visit) => name === file && visit <= 2 ? 'missing' : '')
    expect(() => assertSafeConfigPath(file, root, 'parent')).toThrow()
  })

  it.each([home, root, file])('refuses a stable native alias first seen on the second walk of %s', prefix => {
    profile(undefined, (name, visit) => name === prefix && visit > 4)
    expect(() => assertSafeConfigPath(file, root, 'file')).toThrow('配置路径已改变')
  })

  it.each([root, file])('checks the final native spelling again for %s', prefix => {
    profile(undefined, (name, visit) => name === prefix && visit === 9)
    expect(() => assertSafeConfigPath(file, root, 'file')).toThrow('位置已改变')
  })

  it('does not ignore a denied leaf lookup between walks', () => {
    profile((name, visit) => name === file && visit === 8 ? 'denied' : '')
    expect(() => assertSafeConfigPath(file, root, 'file')).toThrow('denied')
  })

  it('detects a different ordinary file at the last lookup', () => {
    profile((name, visit) => name === file && visit === 17 ? 'replace' : '')
    expect(() => assertSafeConfigPath(file, root, 'file')).toThrow('配置路径身份已改变')
  })
})
