import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as bounded from './bounded-file'
import { runCommand } from './command-runner'
import * as recoveryFiles from './recovery-files'
import { activeRelocatedFolderPolicy, resolveRelocatedPath, setRelocatedFolderPolicy } from './relocated-folders'
import type { RecoveryMediaAsset, RecoveryOwner } from './recovery-inbox-v1'
import {
  assertRecoveryPublishable, assertRecoveryRoot, registerRecoveryAsset, resolveRecoveryAsset, resolveRecoveryRoot,
  admitDataVolume, mapVolumes, parseWindowsVolumes, windowsVolumesScript, type RecoveryRootOptions,
} from './recovery-media-root'

vi.mock('./command-runner', () => ({
  runCommand: vi.fn(),
  trustedCommandEnvironment: () => ({}),
}))
vi.mock('./windows-elevation', () => ({
  resolveWindowsPowerShellExecutable: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  encodeWindowsPowerShellCommand: (script: string) => Buffer.from(script, 'utf16le').toString('base64'),
}))

const owner: RecoveryOwner = { siteId: 'solov', userId: '7' }
const rootId = '433c991a-ffba-410c-87d1-96f9d586a356'
const otherId = 'bb546e4b-407b-411f-85d0-4483494aaa73'
const deliveryId = 'deccf084-dd81-4c60-8389-4821b3c922d5'
const asset: RecoveryMediaAsset = {
  origin: 'media', rootId, relativePath: 'recovered/v1/' + deliveryId + '/asset.png',
  bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
}
const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true })
})

function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function fixture(account = owner) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-roots-'))
  folders.push(base)
  const userData = path.join(base, 'app')
  const scope = path.join(account.siteId === 'solov' ? 'xm-account' : 'api-account', 'user-' + account.userId)
  const registry = path.join(userData, 'media-roots', 'v1', scope)
  const table = path.join(registry, 'roots.json')
  const mount = path.parse(base).root
  const options: RecoveryRootOptions = { localVolumes: async () => [mount] }

  function media(id: string, generation: number, predecessorRootIds: string[]) {
    const custom = path.join(base, '素材 ' + generation)
    const directory = path.join(custom, scope)
    const index = path.join(directory, 'objects', 'v1')
    const file = path.join(directory, asset.relativePath)
    const marker = path.join(custom, '.xingmang-media-root.json')
    const header = path.join(directory, 'manifest.json')
    const item = path.join(index, deliveryId.slice(0, 2), deliveryId + '.json')
    const manifest = { version: 1, ...account, rootId: id, generation, predecessorRootIds }
    save(marker, { version: 1, rootId: id })
    save(header, manifest)
    fs.mkdirSync(index, { recursive: true })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'abc')
    const location = {
      rootId: id, volumeId: String(fs.statSync(custom, { bigint: true }).dev),
      pathHint: path.relative(mount, custom).split(path.sep).join('/'),
    }
    const entry = {
      version: 1, ...account, rootId: id, generation, objectId: deliveryId, revision: 1, relativePath: asset.relativePath,
      bytes: asset.bytes, sha256: asset.sha256, deleted: false,
      source: id === rootId ? null : { rootId, relativePath: asset.relativePath },
    }
    return { custom, directory, file, marker, header, manifest, item, index, location, entry }
  }
  const first = media(rootId, 1, [])
  const roots = { version: 1, ...account, generation: 1, activeRootId: rootId, fallbackRootIds: [], locations: [first.location] }
  save(table, roots)
  function resolve(overrides: RecoveryRootOptions = {}) {
    return resolveRecoveryRoot(userData, account, { ...options, ...overrides })
  }
  function migrate() {
    const next = media(otherId, 2, [rootId])
    save(table, { ...roots, generation: 2, activeRootId: otherId, fallbackRootIds: [rootId], locations: [first.location, next.location] })
    save(next.item, next.entry)
    return next
  }
  return { ...first, resolve, migrate, userData, options, table, roots, transaction: path.join(registry, 'transaction.json') }
}

describe('recovery media root', () => {
  it('shares the matching walk after home resolution without reusing observations from before it', async () => {
    const f = fixture()
    const policy = activeRelocatedFolderPolicy()
    const lookups = vi.spyOn(fs, 'lstatSync')
    const plain = () => lookups.mock.calls.filter(([file, options]) => file === f.header && !options?.bigint).length
    try {
      setRelocatedFolderPolicy({ homeDirectories: [f.userData], acceptsTarget: () => true })
      expect(resolveRelocatedPath(f.header)).toBe(f.header)
      const perResolution = plain()
      lookups.mockClear()
      await f.resolve()
      // One resolution at the path boundary and another inside the bounded reader.
      expect(plain()).toBe(2 * perResolution)
    } finally {
      setRelocatedFolderPolicy(policy)
      lookups.mockRestore()
    }
  })

  it('uses one initial file snapshot for the manifest guard and the bounded read, then rechecks it', async () => {
    const f = fixture()
    const lookups = vi.spyOn(fs, 'lstatSync')
    const read = bounded.readBoundedFile
    let initial = 0
    const reading = vi.spyOn(bounded, 'readBoundedFile').mockImplementation((file, ...rest) => {
      if (file === f.header) {
        initial = lookups.mock.calls.filter(([name, options]) => name === file && options?.throwIfNoEntry === false).length
      }
      return read(file, ...rest)
    })
    try {
      const root = await f.resolve()
      expect(initial).toBe(1)
      fs.renameSync(f.header, f.header + '.old')
      save(f.header, f.manifest)
      await expect(assertRecoveryRoot(root)).rejects.toThrow()
    } finally {
      reading.mockRestore()
      lookups.mockRestore()
    }
  })

  it('queries local storage through CIM without requiring FullLanguage or resolving mapped letters', () => {
    expect(windowsVolumesScript.split('\n')[0]).toBe("Import-Module -Name 'Microsoft.PowerShell.Utility', 'CimCmdlets' -ErrorAction SilentlyContinue")
    expect(windowsVolumesScript).not.toMatch(/::|\[pscustomobject\]|\b(?:Add-Type|New-Object|Get-PSDrive|Get-Disk|Get-Volume|Get-PnpDeviceProperty|Win32_LogicalDisk)\b/i)
    expect(windowsVolumesScript).toContain('MSFT_DiskToPartition')
    expect(windowsVolumesScript).toContain('MSFT_PartitionToVolume')
    expect(windowsVolumesScript).toContain('GetDeviceProperties')
    expect(windowsVolumesScript).toContain('DEVPKEY_Device_RemovalPolicy')
    expect(windowsVolumesScript).toContain('BusType -in @(3,8,10,11,17,18)')
    // USB, 1394, SD, iSCSI, Fibre Channel, mounted images and unknown buses stay out, whatever the disk is used for.
    expect(windowsVolumesScript).toContain('BusType -in @(1,3,8,10,11,13,14,16,17,18,19)')
    expect(windowsVolumesScript).toContain('$disk.IsBoot -eq $true')
    expect(windowsVolumesScript).not.toContain('IsSystem')
    expect(windowsVolumesScript).toContain('DriveType -eq 3')
  })

  it('keeps proven drives apart from local drives that may still be removable', () => {
    expect(parseWindowsVolumes('C system\r\nD internal\r\nE fixed\r\n')).toEqual({
      mounts: ['C:\\', 'D:\\'], fixed: ['E:\\'], blocked: [],
    })
    expect(parseWindowsVolumes('')).toEqual({ mounts: [], fixed: [], blocked: [] })
    for (const output of ['C', 'c system', 'C other', '\\\\server\\share system', 'C: system', 'C system extra']) {
      expect(() => parseWindowsVolumes(output)).toThrow('无法核实')
    }
  })

  it('uses a possibly removable local drive only where the app keeps its own data', () => {
    const volumes = parseWindowsVolumes('C system\nD fixed\nE fixed')
    expect(admitDataVolume(volumes, 'C:\\Users\\me\\data').mounts).toEqual(['C:\\'])
    expect(admitDataVolume(volumes, 'd:\\data').mounts).toEqual(['C:\\', 'D:\\'])
    // Neither a share nor a drive that the local storage stack did not list is ever added, so never opened.
    expect(admitDataVolume(volumes, 'Z:\\data').mounts).toEqual(['C:\\'])
    expect(admitDataVolume(volumes, '\\\\server\\d\\data').mounts).toEqual(['C:\\'])
  })

  it.runIf(process.platform === 'win32').each([
    ['nothing', []], ['only another disk', ['Q:\\']],
  ])('says that the disk was not recognised when %s is listed, without opening any drive', (_name, mounts) => {
    const open = vi.spyOn(fs, 'lstatSync')
    try {
      expect(() => mapVolumes({ mounts, blocked: [] }, 'C:\\Users\\me\\data')).toThrow('没有认出这块硬盘')
      expect(open).not.toHaveBeenCalled()
    } finally { open.mockRestore() }
  })

  it.runIf(process.platform === 'win32')('shares only a concurrent bounded local drive query, excluding untrusted paths from the command', async () => {
    const f = fixture()
    const execute = vi.mocked(runCommand).mockClear()
    execute.mockResolvedValueOnce({
      stdout: path.parse(f.userData).root[0].toUpperCase() + ' system\r\n', stderr: '', exitCode: 0,
      executable: '', argv: [], signal: null, outputBytes: 10, durationMs: 0,
    })
    const roots = await Promise.all([resolveRecoveryRoot(f.userData, owner), resolveRecoveryRoot(f.userData, owner)])
    expect(roots[0].directory).toBe(f.directory)
    expect(roots[1].directory).toBe(f.directory)
    expect(execute).toHaveBeenCalledTimes(1)
    const [command, limits] = execute.mock.calls[0]
    expect(limits).toMatchObject({ trustedOnly: true, windowsHide: true, timeoutMs: 10000, maxOutputBytes: 262144 })
    expect(path.isAbsolute(command.executable)).toBe(true)
    const script = Buffer.from(command.argv.at(-1)!, 'base64').toString('utf16le')
    expect(script).toBe(windowsVolumesScript)
    expect(script).not.toContain(f.custom)
    expect(script).not.toContain(f.location.pathHint)
    execute.mockResolvedValueOnce({
      stdout: '', stderr: '', exitCode: 0, executable: '', argv: [], signal: null, outputBytes: 0, durationMs: 0,
    })
    await expect(resolveRecoveryRoot(f.userData, owner)).rejects.toThrow('没有认出这块硬盘')
    execute.mockRejectedValueOnce(new Error('private diagnostic'))
    await expect(resolveRecoveryRoot(f.userData, owner)).rejects.toThrow('无法核实')
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it.each(['solov', 'solov-api'] as const)('repairs a same-root published asset exactly once for %s', async (siteId) => {
    const f = fixture({ siteId, userId: '7' })
    const root = await f.resolve()
    expect(root).toMatchObject({ rootId, generation: 1, directory: f.directory })
    await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
    expect(fs.existsSync(f.item)).toBe(false)
    const guard = vi.fn()
    await registerRecoveryAsset(root, deliveryId, asset, guard)
    expect(guard).toHaveBeenCalled()
    expect(JSON.parse(fs.readFileSync(f.item, 'utf8'))).toEqual(f.entry)
    const before = fs.statSync(f.item, { bigint: true })
    await registerRecoveryAsset(root, deliveryId, asset, guard)
    expect(fs.statSync(f.item, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs })
    expect(await resolveRecoveryAsset(root, deliveryId, asset)).toBe(f.file)
    const mismatch = { siteId: siteId === 'solov' ? 'solov-api' : 'solov', userId: '7' } as const
    await expect(resolveRecoveryRoot(f.userData, mismatch, f.options)).rejects.toThrow()
    await expect(resolveRecoveryRoot(f.userData, { siteId, userId: '8' }, f.options)).rejects.toThrow()
    expect(fs.readdirSync(path.join(f.userData, 'media-roots', 'v1'))).toEqual([siteId === 'solov' ? 'xm-account' : 'api-account'])
  })

  it('never initializes missing metadata or guesses an offline or ambiguous location', async () => {
    const f = fixture()
    await expect(f.resolve({ localVolumes: async () => [] })).rejects.toThrow()
    await expect(f.resolve({ localVolumes: async () => ['//network/share'] })).rejects.toThrow()
    await expect(f.resolve({ excludedRoots: [path.dirname(f.custom)] })).rejects.toThrow()
    await expect(f.resolve({ excludedRoots: [path.join(f.custom, 'legacy')] })).rejects.toThrow()
    for (const edit of [
      { version: 2 }, { userId: 7 }, { siteId: 'solov-api' }, { generation: 0 }, { extra: true }, { activeRootId: otherId },
      { fallbackRootIds: [rootId] }, { fallbackRootIds: [otherId] }, { locations: [f.location, f.location] },
      { locations: [{ ...f.location, volumeId: '9999999999999999999' }] },
      { locations: [{ ...f.location, volumeId: Number(f.location.volumeId) }] },
      { locations: [{ ...f.location, pathHint: f.location.pathHint + '/missing' }] },
    ]) {
      save(f.table, { ...f.roots, ...edit })
      await expect(f.resolve()).rejects.toThrow()
    }
    expect(fs.existsSync(path.join(f.custom, 'missing'))).toBe(false)
    save(f.table, f.roots)
    fs.unlinkSync(f.marker)
    await expect(f.resolve()).rejects.toThrow()
    expect(fs.existsSync(f.marker)).toBe(false)
  })

  it('refuses ambiguous or escaping hints before probing any such directory', async () => {
    const f = fixture()
    const suffixes = ['/../x', '/.', '/', '//asset', '/C:/app', '/a\\b', '/a:b', '/nul.txt', '/x.', '/aux ', '/xm-account/user-8']
    for (const pathHint of ['', '../x', 'C:/x', '/remote', '\\\\network\\share', ...suffixes.map((s) => f.location.pathHint + s)]) {
      save(f.table, { ...f.roots, locations: [{ ...f.location, pathHint }] })
      await expect(f.resolve()).rejects.toThrow()
    }
    save(f.table, { ...f.roots, locations: [{ ...f.location, pathHint: path.relative(path.parse(f.userData).root, f.userData).split(path.sep).join('/') }] })
    await expect(f.resolve()).rejects.toThrow()
  })

  it('requires the exact owner, generation, predecessor list, marker and live index', async () => {
    const f = fixture()
    for (const edit of [
      { userId: '8' }, { siteId: 'solov-api' }, { rootId: otherId }, { generation: 2 }, { version: 2 },
      { predecessorRootIds: [otherId] }, { predecessorRootIds: undefined }, { extra: 1 },
    ]) {
      save(f.header, { ...f.manifest, ...edit })
      await expect(f.resolve()).rejects.toThrow()
    }
    save(f.header, f.manifest)
    save(f.marker, { version: 1, rootId: otherId })
    await expect(f.resolve()).rejects.toThrow()
    fs.writeFileSync(f.marker, '{"version":0,"version":1,"rootId":"' + rootId + '"}')
    await expect(f.resolve()).rejects.toThrow()
    save(f.marker, { version: 1, rootId })
    fs.rmdirSync(f.index)
    await expect(f.resolve()).rejects.toThrow()
    expect(fs.existsSync(f.index)).toBe(false)
  })

  it('stops during a move and rejects a stale root before changing the index', async () => {
    const f = fixture()
    const root = await f.resolve()
    await assertRecoveryRoot(root)
    save(f.transaction, {})
    await expect(f.resolve()).rejects.toThrow()
    await expect(assertRecoveryRoot(root)).rejects.toThrow()
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    fs.unlinkSync(f.transaction)
    f.migrate()
    await expect(assertRecoveryRoot(root)).rejects.toThrow()
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    expect(fs.existsSync(f.item)).toBe(false)
  })

  it('checks for tombstones, foreign claims and interrupted updates before publishing a prepared item', async () => {
    const f = fixture()
    const root = await f.resolve()
    fs.unlinkSync(f.file)
    await assertRecoveryPublishable(root, deliveryId, asset)
    expect(fs.existsSync(f.item)).toBe(false)
    await expect(assertRecoveryPublishable(root, deliveryId, { ...asset, rootId: otherId })).rejects.toThrow()
    const backup = path.join(path.dirname(f.item), '.' + path.basename(f.item) + '.bak')
    save(backup, { ...f.entry, deleted: true })
    await expect(assertRecoveryPublishable(root, deliveryId, asset)).rejects.toThrow()
    fs.unlinkSync(backup)
    save(f.item, { ...f.entry, deleted: true })
    await expect(assertRecoveryPublishable(root, deliveryId, asset)).rejects.toThrow()
    save(f.item, { ...f.entry, sha256: '0'.repeat(64) })
    await expect(assertRecoveryPublishable(root, deliveryId, asset)).rejects.toThrow()
    save(f.item, f.entry)
    await assertRecoveryPublishable(root, deliveryId, asset)
    expect(fs.existsSync(f.file)).toBe(false)
    save(f.header, { ...f.manifest, generation: 2 })
    await expect(assertRecoveryRoot(root)).rejects.toThrow()
  })

  it('only finishes an interrupted object row for an exact prepared item under the writer guard', async () => {
    const f = fixture()
    const root = await f.resolve()
    const stem = path.join(path.dirname(f.item), '.' + path.basename(f.item))
    const staged = stem + '.' + otherId + '.tmp'
    save(f.item, { ...f.entry, deleted: true })
    fs.linkSync(f.item, staged)
    const guard = vi.fn()
    await expect(assertRecoveryPublishable(root, deliveryId, asset, guard)).rejects.toThrow()
    expect(fs.lstatSync(staged).nlink).toBe(2)
    save(f.item, f.entry)
    await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
    await expect(assertRecoveryPublishable(root, deliveryId, asset)).rejects.toThrow()
    await expect(assertRecoveryPublishable(root, deliveryId, asset, () => { throw new Error('切号') })).rejects.toThrow()
    save(stem + '.bak', f.entry)
    await expect(assertRecoveryPublishable(root, deliveryId, asset, guard)).rejects.toThrow()
    expect(fs.lstatSync(staged).nlink).toBe(2)
    fs.unlinkSync(stem + '.bak')

    await assertRecoveryPublishable(root, deliveryId, asset, guard)
    expect(guard).toHaveBeenCalled()
    expect(fs.existsSync(staged)).toBe(false)
    expect(fs.lstatSync(f.item).nlink).toBe(1)
    expect(await resolveRecoveryAsset(root, deliveryId, asset)).toBe(f.file)
  })

  it('binds the returned handle to the original account lease and original index directory', async () => {
    const f = fixture()
    let active = true
    const root = await f.resolve({ assertCurrent: () => { if (!active) throw new Error('账号已切换') } })
    await expect(assertRecoveryRoot({ ...root })).rejects.toThrow()
    active = false
    await expect(assertRecoveryPublishable(root, deliveryId, asset)).rejects.toThrow()
    const reloaded = await f.resolve()
    fs.renameSync(f.index, f.index + '-previous')
    fs.mkdirSync(f.index)
    await expect(registerRecoveryAsset(reloaded, deliveryId, asset, vi.fn())).rejects.toThrow()
    expect(fs.existsSync(f.item)).toBe(false)
  })

  it('rejects stale authorization and missing, hardlinked or misplaced media even for a repair', async () => {
    const f = fixture()
    const root = await f.resolve()
    await expect(registerRecoveryAsset(root, deliveryId, asset, () => { throw new Error('切号') })).rejects.toThrow()
    const link = path.join(f.custom, 'link')
    fs.linkSync(f.file, link)
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    fs.unlinkSync(link)
    fs.unlinkSync(f.file)
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    expect(fs.existsSync(f.item)).toBe(false)
    fs.symlinkSync(f.custom, path.join(f.index, deliveryId.slice(0, 2)), process.platform === 'win32' ? 'junction' : 'dir')
    fs.writeFileSync(f.file, 'abc')
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    expect(fs.existsSync(path.join(f.custom, deliveryId + '.json'))).toBe(false)
  })

  it('never repairs a malformed, mismatched or deleted object in place', async () => {
    const f = fixture()
    const root = await f.resolve()
    for (const edit of [
      { version: 2 }, { userId: '8' }, { siteId: 'solov-api' }, { rootId: otherId }, { generation: 2 }, { objectId: otherId },
      { revision: 2 }, { relativePath: '../file' }, { bytes: 4 }, { sha256: '0'.repeat(64) }, { deleted: true }, { extra: 0 },
      { source: { rootId: otherId, relativePath: asset.relativePath } },
    ]) {
      const bad = { ...f.entry, ...edit }
      save(f.item, bad)
      await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
      await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
      expect(fs.readFileSync(f.item, 'utf8')).toBe(JSON.stringify(bad))
    }
    fs.writeFileSync(f.item, '{"version":')
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    expect(fs.readFileSync(f.item, 'utf8')).toBe('{"version":')
  })

  it('requires migration evidence on the active root and never registers a migrated or deleted object', async () => {
    const f = fixture()
    save(f.item, f.entry)
    const next = f.migrate()
    const root = await f.resolve()
    expect(await resolveRecoveryAsset(root, deliveryId, asset)).toBe(next.file)
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    for (const edit of [
      { source: null }, { source: { rootId: otherId, relativePath: asset.relativePath } },
      { source: { rootId, relativePath: 'wrong' } }, { deleted: true }, { bytes: asset.bytes + 1 },
    ]) {
      save(next.item, { ...next.entry, ...edit })
      await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
    }
    fs.unlinkSync(next.item)
    await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
    await expect(registerRecoveryAsset(root, deliveryId, asset, vi.fn())).rejects.toThrow()
    expect(fs.existsSync(next.item)).toBe(false)
  })

  it('only reads the original copy when both active and fallback manifests prove it', async () => {
    const f = fixture()
    save(f.item, f.entry)
    const next = f.migrate()
    const root = await f.resolve()
    fs.unlinkSync(next.file)
    expect(await resolveRecoveryAsset(root, deliveryId, asset)).toBe(f.file)
    expect(fs.existsSync(path.join(f.directory, '.canvas.lock'))).toBe(false)
    save(f.item, { ...f.entry, deleted: true })
    await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
    expect(fs.existsSync(next.file)).toBe(false)
  })

  it.each([2, 3])('rejects fallback generation %i when the active generation is 2', async (generation) => {
    const f = fixture()
    const next = f.migrate()
    fs.unlinkSync(next.file)
    // Keep the object consistent with its manifest so only the generation ordering is wrong.
    save(f.header, { ...f.manifest, generation })
    save(f.item, { ...f.entry, generation })
    const root = await f.resolve()
    await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow(/清单无法核实/)
    expect(fs.readFileSync(f.file, 'utf8')).toBe('abc')
  })

  it('abandons a fallback read if the active row was deleted during that lookup', async () => {
    const f = fixture()
    save(f.item, f.entry)
    const next = f.migrate()
    const root = await f.resolve()
    fs.unlinkSync(next.file)
    const read = recoveryFiles.readRecoveryFile
    const lookup = vi.spyOn(recoveryFiles, 'readRecoveryFile').mockImplementation(async (file, limit) => {
      const bytes = await read(file, limit)
      if (file === f.item) save(next.item, { ...next.entry, deleted: true })
      return bytes
    })
    try {
      await expect(resolveRecoveryAsset(root, deliveryId, asset)).rejects.toThrow()
      expect(JSON.parse(fs.readFileSync(next.item, 'utf8')).deleted).toBe(true)
    } finally {
      lookup.mockRestore()
    }
  })

  it('rejects arbitrary delivery path mutations without creating entries', async () => {
    const f = fixture()
    const root = await f.resolve()
    await fc.assert(fc.asyncProperty(fc.string({ minLength: 1 }), async (mutation) => {
      await expect(registerRecoveryAsset(root, deliveryId, { ...asset, relativePath: asset.relativePath + mutation }, vi.fn())).rejects.toThrow()
    }), { numRuns: 16 })
    expect(fs.existsSync(f.item)).toBe(false)
  })
})
