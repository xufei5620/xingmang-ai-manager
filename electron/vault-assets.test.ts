import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountRealms, type AccountRealmId } from './realm-account'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { createVaultLibrary, inspectVaultAssets, readVaultAsset } from './vault-assets'
import type { VaultContext } from './vault-context'
import { inspectVaultProjects, readVaultProject } from './vault-projects'

const temporary: string[] = []
const image = 'A'.repeat(43)
const second = 'B'.repeat(43)
const timestamp = '2026-12-01T12:30:00.000Z'
const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex')

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  setRelocatedFolderPolicy(null)
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function put(file: string, content: Buffer | object) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(content) ? content : JSON.stringify(content))
}

function media(root: string, id = image, bytes = png, user = '7') {
  put(path.join(root, 'user-' + user, '2026-12-01', 'xingmang-' + id + '.png'), bytes)
}

function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-roots-')))
  temporary.push(home)
  const documents = path.join(home, 'Documents', 'XingmangAI')
  const fallback = path.join(home, 'XingmangAI')
  const userData = path.join(home, 'data')
  function scope(realmId: AccountRealmId = 'xm-account', userId = '7'): VaultContext {
    const { siteId, origin } = accountRealms[realmId]
    const suffix = realmId === 'xm-account' ? '' : 'realms/api-account'
    const primary = path.join(documents, suffix)
    const alternate = path.join(fallback, suffix)
    return {
      identity: { siteId, realmId, accountOrigin: origin, userId, sessionRevision: 1 },
      userData, legacyOutputRoot: primary, legacyOutputRoots: [primary, alternate, alternate + path.sep],
      assertCurrent() {},
    }
  }
  function project(workspaceDirectory?: string) {
    const id = randomUUID()
    put(path.join(userData, 'canvas-projects', 'user-7', id + '.json'), {
      id, version: 3, createdAt: timestamp, updatedAt: timestamp, lastOpenedAt: timestamp, workspaceDirectory,
      workflow: { schemaVersion: 2, name: '作品', edges: [], nodes: [{
        id: 'source', definitionVersion: 1, kind: 'image-input', position: { x: 0, y: 0 },
        data: { model: '', prompt: '', result: { kind: 'image', assetId: image } },
      }] },
    })
    return id
  }
  return { home, documents, fallback, project, scope, context: scope() }
}

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const file = path.join(root, name)
    const stat = fs.lstatSync(file, { bigint: true })
    return [name, stat.mtimeNs, stat.isFile() ? fs.readFileSync(file) : null]
  })
}

describe('read-only vault output roots', () => {
  it('finds works in a second root without probing, creating or updating either root', async () => {
    const { context, home, fallback, project } = fixture()
    const id = project()
    media(fallback)
    const before = snapshot(home)
    const writers = [
      vi.spyOn(fs, 'mkdirSync'), vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs, 'renameSync'),
      vi.spyOn(fs.promises, 'mkdir'), vi.spyOn(fs.promises, 'writeFile'), vi.spyOn(fs.promises, 'rename'),
    ]
    const open = vi.spyOn(fs.promises, 'open')
    const directories = vi.spyOn(fs.promises, 'opendir')
    for (let pass = 0; pass < 2; pass++) {
      directories.mockClear()
      expect(await inspectVaultAssets(context)).toEqual([expect.objectContaining({ id: image, state: 'ready' })])
      expect(directories.mock.calls.filter(([directory]) => directory === path.join(fallback, 'user-7'))).toHaveLength(1)
      expect(await inspectVaultProjects(context)).toEqual([expect.objectContaining({ id, state: 'ready' })])
    }
    expect((await readVaultAsset(context, 'image', image)).bytes).toEqual(png)
    expect((await readVaultProject(context, id)).assets).toEqual([{ id: image, kind: 'image', extension: 'png', bytes: png }])
    for (const writer of writers) expect(writer).not.toHaveBeenCalled()
    for (const [, flags] of open.mock.calls) expect(flags).toBe(fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    expect(snapshot(home)).toEqual(before)
  })

  it('resolves equal names only within their own site and user in every root', async () => {
    const { context, scope, documents, fallback } = fixture()
    media(documents)
    media(fallback, second)
    const foreign = Buffer.concat([png, Buffer.from('foreign')])
    media(path.join(fallback, 'realms', 'api-account'), image, foreign)
    media(fallback, image, foreign, '8')
    expect((await inspectVaultAssets(context)).map((row) => row.id).sort()).toEqual([image, second])
    expect((await readVaultAsset(context, 'image', image)).bytes).toEqual(png)
    for (const other of [scope('api-account'), scope('xm-account', '8')]) {
      expect((await readVaultAsset(other, 'image', image)).bytes).toEqual(foreign)
      await expect(readVaultAsset(other, 'image', second)).rejects.toThrow()
    }
    await expect(inspectVaultAssets({ ...context, legacyOutputRoots: [path.join(fallback, 'realms', 'api-account')] })).rejects.toThrow()
    await expect(inspectVaultAssets({ ...scope('api-account'), legacyOutputRoots: [fallback] })).rejects.toThrow()
  })

  it('refuses an ambiguous id in both previews and direct or project exports even after a successful preview', async () => {
    const { context, documents, fallback, project, home } = fixture()
    const id = project()
    media(documents)
    expect(await inspectVaultAssets(context)).toEqual([expect.objectContaining({ id: image, state: 'ready' })])
    media(fallback, image, Buffer.concat([png, Buffer.from('changed')]))
    media(fallback, second)
    const before = snapshot(home)
    for (const roots of [[documents, fallback], [fallback, documents]]) {
      const options = { ...context, legacyOutputRoot: roots[0], legacyOutputRoots: roots }
      const preview = await inspectVaultAssets(options)
      expect(preview).toHaveLength(2)
      expect(preview).toContainEqual(expect.objectContaining({ id: image, state: 'damaged' }))
      expect(preview).toContainEqual(expect.objectContaining({ id: second, state: 'ready' }))
      expect(await inspectVaultProjects(options)).toEqual([expect.objectContaining({ id, state: 'damaged' })])
      await expect(readVaultAsset(options, 'image', image)).rejects.toThrow()
      await expect(readVaultProject(options, id)).rejects.toThrow()
    }
    expect(snapshot(home)).toEqual(before)
  })

  it('lists a library copied as a whole once, and opens it only while every copy holds the same bytes', async () => {
    const { context, documents, fallback, project, home } = fixture()
    const id = project()
    for (const root of [documents, fallback]) media(root)
    const before = snapshot(home)
    for (const roots of [[documents, fallback], [fallback, documents]]) {
      const options = { ...context, legacyOutputRoot: roots[0], legacyOutputRoots: roots }
      expect(await inspectVaultAssets(options)).toEqual([expect.objectContaining({ id: image, state: 'ready' })])
      expect(await inspectVaultProjects(options)).toEqual([expect.objectContaining({ id, state: 'ready' })])
      expect((await readVaultAsset(options, 'image', image)).bytes).toEqual(png)
    }
    expect(snapshot(home)).toEqual(before)
    // Same size and same first bytes, so only the full comparison can tell.
    const padding = Buffer.alloc(100)
    media(documents, image, Buffer.concat([png, padding, Buffer.from('a')]))
    media(fallback, image, Buffer.concat([png, padding, Buffer.from('b')]))
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
    await expect(readVaultProject(context, id)).rejects.toThrow()
    // A deletion recorded beside either copy still covers both.
    media(fallback, image, Buffer.concat([png, padding, Buffer.from('a')]))
    put(path.join(fallback, 'user-7', 'asset-metadata.json'), {
      version: 4, userId: 7, items: [{ assetId: image, updatedAt: timestamp, deletedAt: timestamp }],
    })
    expect(await inspectVaultAssets(context)).toEqual([])
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
    put(path.join(fallback, 'user-7', 'asset-metadata.json'), { version: 4, userId: 9, items: [] })
    expect(await inspectVaultAssets(context)).toEqual([expect.objectContaining({ id: image, state: 'damaged' })])
  })

  it('does not resurrect a deleted id when its metadata and its only remaining file are in different roots', async () => {
    const { context, fallback, documents } = fixture()
    media(documents)
    put(path.join(fallback, 'user-7', 'asset-metadata.json'), {
      version: 4, userId: 7, items: [{ assetId: image, updatedAt: timestamp, deletedAt: timestamp }],
    })
    expect(await inspectVaultAssets(context)).toEqual([])
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
    put(path.join(documents, 'user-7', 'asset-metadata.json'), {
      version: 4, userId: 7, items: [{ assetId: image, updatedAt: timestamp }],
    })
    const reversed = { ...context, legacyOutputRoot: fallback, legacyOutputRoots: [documents] }
    expect(await inspectVaultAssets(reversed)).toEqual([])
    await expect(readVaultAsset(reversed, 'image', image)).rejects.toThrow()
  })

  it('validates all roots before normalization with random invalid paths', () => {
    const { context, home } = fixture()
    fc.assert(fc.property(fc.uuid(), fc.constantFrom('..', 'name\n', 'name\0'), (name, segment) => {
      const raw = [home, segment, name].join(path.sep)
      expect(() => createVaultLibrary({ ...context, legacyOutputRoots: [raw] })).toThrow()
    }))
  })

  it('isolates an unreadable metadata file without damaging unrelated works in another root', async () => {
    const { context, documents, fallback } = fixture()
    media(documents)
    media(fallback, second)
    put(path.join(documents, 'user-7', 'asset-metadata.json'), Buffer.from('{'))
    const rows = await inspectVaultAssets(context)
    expect(rows).toContainEqual(expect.objectContaining({ id: image, state: 'damaged' }))
    expect(rows).toContainEqual(expect.objectContaining({ id: second, state: 'ready' }))
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
    expect((await readVaultAsset(context, 'image', second)).bytes).toEqual(png)
  })

  it('never follows an account junction inside a fallback root or uses a global asset for a bound project', async () => {
    const { context, fallback, home, project } = fixture()
    media(fallback, image, png, '8')
    fs.symlinkSync(path.join(fallback, 'user-8'), path.join(fallback, 'user-7'), process.platform === 'win32' ? 'junction' : 'dir')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    expect(await inspectVaultAssets(context)).toEqual([expect.objectContaining({ id: 'index', state: 'damaged' })])
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
    const id = project(home)
    media(context.legacyOutputRoot)
    const reversed = { ...context, legacyOutputRoot: fallback, legacyOutputRoots: [context.legacyOutputRoot] }
    for (const options of [context, reversed]) {
      const preview = await inspectVaultAssets(options)
      expect(preview).toContainEqual(expect.objectContaining({ id: 'index', state: 'damaged' }))
      expect(preview).toContainEqual(expect.objectContaining({ id: image, state: 'ready' }))
      expect((await readVaultAsset(options, 'image', image)).bytes).toEqual(png)
    }
    await expect(readVaultProject(context, id)).rejects.toThrow()
  })

  it('never opens synchronized media or project workspaces when enumerating local roots', async () => {
    const { context, fallback, home, project } = fixture()
    const cloud = path.join(home, 'OneDrive - Team', 'Documents', 'XingmangAI')
    const workspace = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents')
    const id = project(workspace)
    media(path.join(workspace, 'assets'))
    media(cloud)
    media(fallback, second)
    const options = { ...context, legacyOutputRoots: [cloud, fallback] }
    const directories = vi.spyOn(fs.promises, 'opendir')
    const open = vi.spyOn(fs.promises, 'open')
    expect(await inspectVaultAssets(options)).toEqual([expect.objectContaining({ id: second, state: 'ready' })])
    await expect(readVaultAsset(options, 'image', image)).rejects.toThrow()
    await expect(readVaultProject(options, id)).rejects.toThrow()
    for (const [file] of [...directories.mock.calls, ...open.mock.calls]) {
      expect(String(file)).not.toMatch(/OneDrive|CloudDocs/)
    }
  })

  it.runIf(process.platform === 'win32')('refuses a renamed OneDrive root even in an old project binding', async () => {
    const { context, fallback, home, project } = fixture()
    const sync = path.join(home, 'TeamDrive')
    vi.stubEnv('OneDriveCommercial', sync)
    const workspace = path.join(sync, 'work')
    const id = project(workspace)
    media(path.join(workspace, 'assets'))
    media(sync)
    media(fallback, second)
    const options = { ...context, legacyOutputRoots: [sync, fallback] }
    const directories = vi.spyOn(fs.promises, 'opendir')
    expect(await inspectVaultAssets(options)).toEqual([expect.objectContaining({ id: second, state: 'ready' })])
    await expect(readVaultProject(options, id)).rejects.toThrow()
    expect(directories.mock.calls.some(([directory]) => String(directory).startsWith(sync))).toBe(false)
  })
})
