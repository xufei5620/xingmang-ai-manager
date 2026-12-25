import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { aiAssetMetadataShardOf } from './ai-asset-metadata-store'
import * as bounded from './bounded-file'
import { resolveRealmDataRoots } from './realm-data-roots'
import { accountRealms, type AccountRealmId } from './realm-account'
import { setRelocatedFolderPolicy } from './relocated-folders'
import type { VaultContext } from './vault-context'
import { inspectVaultAssets, inspectVaultProjects, readVaultProject } from './vault-projects'
import { readVaultAsset } from './vault-assets'

const roots: string[] = []
const image = 'A'.repeat(43)
const video = 'B'.repeat(43)
const audio = 'C'.repeat(43)
const date = '2026-12-01'
const timestamp = '2026-12-01T12:30:00.000Z'
const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex')
const mp4 = Buffer.from('000000186674797069736f6d00000000', 'hex')
const wav = Buffer.from('RIFF0000WAVE')

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function put(file: string, content: Buffer | string | object): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content))
  return file
}

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const file = path.join(root, name)
    return [name, fs.lstatSync(file).isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null]
  })
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-canvas-'))
  roots.push(root)
  const userData = path.join(root, 'data')
  const workspace = path.join(root, 'canvas')
  function owner(realmId: AccountRealmId = 'xm-account', userId = '7') {
    const { siteId, origin } = accountRealms[realmId]
    const roots = resolveRealmDataRoots(userData, realmId)
    const context: VaultContext = {
      identity: { siteId, realmId, accountOrigin: origin, userId, sessionRevision: 1 },
      userData,
      legacyOutputRoot: roots.assetOutputDirectory(path.join(root, 'XingmangAI')),
      assertCurrent: vi.fn(),
    }
    const account = 'user-' + userId
    const global = path.join(context.legacyOutputRoot, account)
    const local = path.join(roots.assetOutputDirectory(path.join(workspace, 'assets')), account)
    const projects = path.join(roots.canvasProjectsDirectory, account)
    function project(name: string, options: Record<string, unknown> = {}, workflow: Record<string, unknown> = {}) {
      const id = randomUUID()
      const file = put(path.join(projects, id + '.json'), {
        version: 3, id, createdAt: timestamp, updatedAt: timestamp, lastOpenedAt: timestamp,
        workflow: { schemaVersion: 2, name, nodes: [], edges: [], ...workflow },
        ...options,
      })
      return { id, file }
    }
    return { context, local, global, projects, project }
  }
  return { root, workspace, owner, ...owner() }
}

function media(root: string, id: string, extension: string, bytes: Buffer) {
  return put(path.join(root, date, 'xingmang-' + id + '.' + extension), bytes)
}

function node(kind: string, assetId: string, extra: Record<string, unknown> = {}) {
  return {
    id: kind, kind: kind + '-input', definitionVersion: 1, position: { x: 0, y: 0 },
    data: { model: '', prompt: 'Bearer private-note', result: { kind, assetId }, ...extra },
  }
}

describe('read-only vault canvas projects', () => {
  it('keeps both realms and other users separate without touching files or lastOpenedAt on a second preview', async () => {
    const { root, context, owner, project, workspace, global, local } = fixture()
    const otherSite = owner('api-account')
    const otherUser = owner('xm-account', '8')
    const old = project('早期项目', { version: 1, lastOpenedAt: undefined }, { nodes: [node('image', image)] })
    const current = project('本地项目', { workspaceDirectory: workspace, archivedAt: timestamp }, { nodes: [node('video', video), node('audio', audio)] })
    otherSite.project('另一个站点', { workspaceDirectory: workspace })
    otherUser.project('另一个人')
    media(global, image, 'png', png)
    media(local, video, 'mp4', mp4)
    media(local, audio, 'wav', wav)
    media(otherSite.local, 'D'.repeat(43), 'png', png)
    media(otherUser.global, 'E'.repeat(43), 'png', png)
    const before = snapshot(root)
    const preview = await inspectVaultProjects(context)
    expect(await inspectVaultProjects(context)).toEqual(preview)
    expect(preview).toHaveLength(2)
    expect(preview).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'canvas', id: old.id, title: '早期项目', state: 'ready' }),
      expect.objectContaining({ kind: 'canvas', id: current.id, title: '本地项目', state: 'ready' }),
    ]))
    expect(JSON.stringify(preview)).not.toContain('private-note')
    expect(JSON.stringify(preview)).not.toContain('canvas-projects')
    expect((await inspectVaultAssets(context)).map((row) => row.id).sort()).toEqual([image, video])
    expect((await inspectVaultAssets(otherSite.context)).map((row) => row.id)).toEqual(['D'.repeat(43)])
    expect((await readVaultProject(context, old.id)).assets).toEqual([{ kind: 'image', id: image, extension: 'png', bytes: png }])
    const copy = await readVaultProject(context, current.id)
    expect(copy.workflow.name).toBe('本地项目')
    expect(copy.assets.map((asset) => asset.id).sort()).toEqual([video, audio])
    await expect(readVaultProject(otherUser.context, current.id)).rejects.toThrow()
    await expect(readVaultAsset(context, 'image', image, current.id)).rejects.toThrow()
    await expect(readVaultAsset(context, 'image', 'D'.repeat(43))).rejects.toThrow()
    expect(snapshot(root)).toEqual(before)
  })

  it('leaves a missing folder, invalid record, mismatched owner and absent project as inert placeholders', async () => {
    const { context, workspace, project, root, projects } = fixture()
    const missing = project('移动过的文件夹', { workspaceDirectory: workspace })
    const absent = project('丢失素材', {}, { nodes: [node('image', image)] })
    const wrong = project('other-owner', { userId: 3 })
    const swapped = project('swapped', { id: randomUUID() })
    const broken = project('bad')
    put(broken.file, 'not JSON')
    const remote = project('remote', { workspaceDirectory: 'https://invalid.test/foreign' })
    const linked = project('bad url', {}, { nodes: [{ ...node('image', image), data: { prompt: '', model: '', result: { kind: 'image', assetId: image, localUrl: 'file:///etc/passwd' } } }] })
    put(path.join(projects, 'random.json'), {})
    const before = snapshot(root)
    const first = await inspectVaultProjects(context)
    expect(first).toHaveLength(7)
    expect(await inspectVaultProjects(context)).toEqual(first)
    for (const item of [missing, absent]) expect(first).toContainEqual(expect.objectContaining({ id: item.id, state: 'missing' }))
    for (const item of [wrong, swapped, broken, remote, linked]) expect(first).toContainEqual(expect.objectContaining({ id: item.id, state: 'damaged' }))
    expect(JSON.stringify(first)).not.toMatch(/other-owner|invalid\.test|passwd|swapped/)
    await expect(readVaultProject(context, missing.id)).rejects.toThrow()
    await expect(readVaultProject(context, absent.id)).rejects.toThrow()
    await expect(readVaultProject(context, randomUUID())).rejects.toThrow()
    await expect(readVaultProject(context, '../' + missing.id)).rejects.toThrow()
    expect(snapshot(root)).toEqual(before)
  })

  it('does not follow a linked workspace or multi-link project, nor expose secrets and paths in names', async () => {
    const { context, workspace, project, root } = fixture()
    fs.mkdirSync(workspace)
    const link = path.join(root, 'alias')
    fs.symlinkSync(workspace, link, process.platform === 'win32' ? 'junction' : 'dir')
    const linked = project('外部', { workspaceDirectory: link })
    const hard = project('不安全')
    fs.linkSync(hard.file, path.join(root, 'second.json'))
    project('C:\\sensitive\\project')
    project('Bearer secret-name-token')
    const entries = await inspectVaultProjects(context)
    expect(JSON.stringify(entries)).not.toMatch(/sensitive|secret-name-token/)
    for (const item of [linked, hard]) {
      expect(entries).toContainEqual(expect.objectContaining({ id: item.id, state: 'damaged' }))
      await expect(readVaultProject(context, item.id)).rejects.toThrow()
    }
  })

  it('only collects typed workflow media, deduplicates candidates and refuses large reference sets before copying', async () => {
    const { context, project, global } = fixture()
    const second = 'D'.repeat(43)
    const candidate = project('候选', {}, { nodes: [node('image', image, { candidateAssetIds: [image, second], settings: { other: 'E'.repeat(43) } })] })
    media(global, image, 'png', png)
    media(global, second, 'png', png)
    const read = await readVaultProject(context, candidate.id)
    expect(read.assets.map((asset) => asset.id)).toEqual([image, second])
    const nodes = Array.from({ length: 65 }, (_, i) => ({ ...node('image', String(i).padStart(43, '0')), id: String(i) }))
    const many = project('超限', {}, { nodes })
    await expect(readVaultProject(context, many.id)).rejects.toThrow(/上限|过多/)
  })

  it('resolves adopted images, masks, mixed galleries and timeline tracks exclusively from the verified project', async () => {
    const { context, project, workspace, local } = fixture()
    const mask = 'D'.repeat(43)
    const adopted = 'E'.repeat(43)
    const output = 'F'.repeat(43)
    for (const id of [image, mask, adopted]) media(local, id, 'png', png)
    for (const id of [video, output]) media(local, id, 'mp4', mp4)
    media(local, audio, 'wav', wav)
    const record = project('时间轴', { workspaceDirectory: workspace }, {
      nodes: [
        node('image', image, { settings: { adoptedAssetId: adopted, imageEditMask: { sourceAssetId: mask } } }),
        { ...node('video', video, { candidateAssetIds: [image, video] }), kind: 'gallery' },
      ],
      sequences: [{
        id: 'seq', name: '成片', aspectRatio: '16:9', fps: 30, exportedAssetId: output,
        clips: [{ id: 'clip', assetId: video, mediaKind: 'video', label: '片段', startSeconds: 0, durationSeconds: 1, trimInSeconds: 0, trimOutSeconds: 0 }],
        audioClips: [{ id: 'audio', track: 'a1-voice', assetId: audio, label: '声音', startSeconds: 0, durationSeconds: 1, gain: 1 }],
      }],
    })
    const selected = await readVaultProject(context, record.id)
    expect(selected.assets.map((row) => row.id).sort()).toEqual([image, video, audio, mask, adopted, output])
  })

  it('never authorizes a preview from a redirected account index, even in same-user mode', async () => {
    const { context, projects, owner, root, global } = fixture()
    const outsider = owner('xm-account', '8')
    const foreign = outsider.project('other-user')
    media(outsider.global, image, 'png', png)
    fs.mkdirSync(path.dirname(projects), { recursive: true })
    fs.symlinkSync(outsider.projects, projects, process.platform === 'win32' ? 'junction' : 'dir')
    fs.symlinkSync(outsider.global, global, process.platform === 'win32' ? 'junction' : 'dir')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    expect(await inspectVaultProjects(context)).toEqual([expect.objectContaining({ state: 'damaged', id: 'index' })])
    expect(await inspectVaultAssets(context)).toEqual([expect.objectContaining({ state: 'damaged', id: 'index' })])
    await expect(readVaultProject(context, foreign.id)).rejects.toThrow()
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
  })
})

describe('read-only vault works', () => {
  it('uses the old date index, respects deletion records and never migrates or repairs metadata', async () => {
    const { context, global, root } = fixture()
    media(global, image, 'png', png)
    media(global, video, 'mp4', mp4)
    media(global, 'Z'.repeat(43), 'png', mp4)
    put(path.join(global, 'unindexed', 'xingmang-' + 'Y'.repeat(43) + '.png'), png)
    put(path.join(global, 'asset-metadata.json'), {
      version: 4, userId: 7, items: [{ assetId: image, updatedAt: timestamp, displayName: '雪景', prompt: 'private-text' }],
    })
    const shard = aiAssetMetadataShardOf(video)
    const meta = put(path.join(global, 'asset-metadata', 'shard-' + shard.toString(16) + '.json'), {
      version: 5, userId: 7, shard, items: [{ assetId: video, updatedAt: timestamp, deletedAt: timestamp }],
    })
    const before = snapshot(root)
    const preview = await inspectVaultAssets(context)
    expect(await inspectVaultAssets(context)).toEqual(preview)
    expect(preview).toHaveLength(2)
    expect(preview).toContainEqual(expect.objectContaining({ kind: 'image', id: image, state: 'ready', title: '雪景' }))
    expect(preview).toContainEqual(expect.objectContaining({ id: 'Z'.repeat(43), state: 'damaged' }))
    expect(JSON.stringify(preview)).not.toContain('private-text')
    expect(await readVaultAsset(context, 'image', image)).toEqual({ id: image, kind: 'image', extension: 'png', bytes: png })
    await expect(readVaultAsset(context, 'video', video)).rejects.toThrow()
    await expect(readVaultAsset(context, 'image', 'Z'.repeat(43))).rejects.toThrow()
    expect(snapshot(root)).toEqual(before)
    put(meta, '{')
    const after = snapshot(root)
    expect(await inspectVaultAssets(context)).toContainEqual(expect.objectContaining({ id: video, state: 'damaged' }))
    await expect(readVaultAsset(context, 'video', video)).rejects.toThrow()
    expect(snapshot(root)).toEqual(after)
  })

  it('rechecks the real asset on export and refuses hard links, wrong kinds, invalid IDs and changed scopes', async () => {
    const { context, root, global } = fixture()
    const original = media(global, image, 'png', png)
    expect(await inspectVaultAssets(context)).toContainEqual(expect.objectContaining({ id: image, state: 'ready' }))
    fs.linkSync(original, path.join(root, 'other.png'))
    await expect(readVaultAsset(context, 'image', image)).rejects.toThrow()
    expect(await inspectVaultAssets(context)).toContainEqual(expect.objectContaining({ id: image, state: 'damaged' }))
    await expect(readVaultAsset(context, 'video', image)).rejects.toThrow()
    await expect(readVaultAsset(context, 'image', '../' + image)).rejects.toThrow()
    for (const identity of [{ ...context.identity, userId: '../7' }, { ...context.identity, realmId: 'api-account' }]) {
      await expect(inspectVaultAssets({ ...context, identity })).rejects.toThrow()
      await expect(inspectVaultProjects({ ...context, identity })).rejects.toThrow()
    }
  })

  it('passes the remaining copy budget into the bounded reader before allocating either global or project bytes', async () => {
    const { context, project, workspace, local, global } = fixture()
    const bound = project('预算', { workspaceDirectory: workspace })
    media(global, image, 'png', png)
    media(local, image, 'png', png)
    const reader = vi.spyOn(bounded, 'readBoundedFile')
    for (const owner of [undefined, bound.id]) {
      await expect(readVaultAsset(context, 'image', image, owner, png.length - 1)).rejects.toThrow()
      expect(reader).toHaveBeenLastCalledWith(expect.any(String), png.length - 1, expect.any(String),
        { originalPath: true, assertCurrent: expect.any(Function) })
      const exact = await readVaultAsset(context, 'image', image, owner, png.length)
      expect(exact.bytes).toEqual(png)
    }
    reader.mockClear()
    for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
      await expect(readVaultAsset(context, 'image', image, undefined, invalid)).rejects.toThrow()
    }
    expect(reader).not.toHaveBeenCalled()
  })

  it('refuses a project larger than the copy budget using only the asset headers for preview', async () => {
    const { context, project, global } = fixture()
    const other = 'G'.repeat(43)
    const row = project('超大成片', {}, { nodes: [node('video', video, { candidateAssetIds: [other] })] })
    media(global, video, 'mp4', mp4)
    media(global, other, 'mp4', mp4)
    const reader = vi.spyOn(bounded, 'readBoundedFile')
    vi.spyOn(bounded, 'readBoundedFilePrefix').mockResolvedValue({ bytes: mp4, complete: false, size: 300 * 1024 * 1024 })
    expect(await inspectVaultProjects(context)).toEqual([expect.objectContaining({ id: row.id, state: 'damaged' })])
    expect(reader).not.toHaveBeenCalled()
  })

  it('stops on a stale lease between a bounded read and its return, even on a failed read', async () => {
    const { context, project, global } = fixture()
    project('旧记录')
    media(global, image, 'png', png)
    let stale = false
    const checked = { ...context, assertCurrent() { if (stale) throw new Error('账号已更换') } }
    const read = bounded.readBoundedFilePrefix
    vi.spyOn(bounded, 'readBoundedFilePrefix').mockImplementationOnce(async (...args) => {
      const result = await read(...args)
      stale = true
      return result
    })
    await expect(inspectVaultAssets(checked)).rejects.toThrow('账号已更换')
    stale = false
    vi.spyOn(bounded, 'readBoundedUtf8File').mockImplementationOnce(async () => {
      stale = true
      throw new Error('bad file')
    })
    await expect(inspectVaultProjects(checked)).rejects.toThrow('账号已更换')
  })
})
