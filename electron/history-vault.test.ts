import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatHistoryDirectoryName } from './ai-chat-history-store'
import { createHistoryVault } from './history-vault'
import { accountRealms } from './realm-account'
import { resolveRealmDataRoots } from './realm-data-roots'
import { configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import type { VaultContext, VaultEntry } from './vault-context'
import { pinVaultCopy, type VaultCopyRecord, type VaultCopyTarget } from './vault-copy'
import { pinVaultReadPath } from './vault-relocated-roots'
import { clearLoginAndRemoteRecords } from './uninstall-cleanup'
import { videoStudioProjectsDirectoryName } from './video-studio-project-store'

const temp: string[] = []
const image = 'A'.repeat(43)
const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex')
const date = '2026-12-01T12:30:00.000Z'
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

afterEach(() => {
  setRelocatedFolderPolicy(null)
  vi.restoreAllMocks()
  for (const name of temp.splice(0)) fs.rmSync(name, { recursive: true, force: true })
})

function sample(realm: 'xm-account' | 'api-account' = 'xm-account') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-copy-')))
  temp.push(root)
  const old = path.join(root, 'old')
  const userData = path.join(old, 'data')
  const customRoot = path.join(root, 'media')
  const owner = path.join(customRoot, realm, 'user-7')
  fs.mkdirSync(owner, { recursive: true })
  const { origin, siteId } = accountRealms[realm]
  const paths = resolveRealmDataRoots(userData, realm)
  const state = { revision: 2, active: true, held: true }
  const context: VaultContext = {
    identity: { siteId, realmId: realm, accountOrigin: origin, userId: '7', sessionRevision: 2 },
    userData, legacyOutputRoot: paths.assetOutputDirectory(path.join(old, 'output')),
    assertCurrent() { if (state.revision !== 2) throw new Error('会话变化') },
  }
  const files: string[] = []
  function put(file: string, data: object | string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data))
    files.push(file)
    return file
  }
  const scope = realm + ':7'
  const id = randomUUID()
  const project = put(path.join(paths.canvasProjectsDirectory, 'user-7', id + '.json'), {
    version: 3, id, createdAt: date, updatedAt: date, lastOpenedAt: date,
    workflow: {
      schemaVersion: 2, name: '旧画布', edges: [],
      nodes: [{
        id: 'source', kind: 'image-input', definitionVersion: 1, position: { x: 0, y: 0 },
        data: { model: '', prompt: '', result: { kind: 'image', assetId: image } },
      }],
    },
  })
  const asset = put(path.join(context.legacyOutputRoot, 'user-7', '2026-12-01', 'xingmang-' + image + '.png'), png)
  const chat = path.join(userData, 'chat-history', chatHistoryDirectoryName(scope))
  put(path.join(chat, 'index.json'), { version: 3, owner: scope, conversations: [] })
  put(path.join(chat, 'c-old.json'), { version: 3, owner: scope, conversation: { id: 'lost', title: '不要恢复', messages: [] } })
  put(path.join(userData, 'video-projects', videoStudioProjectsDirectoryName(scope), 'p-a.json'), {
    version: 1, name: '旧剪辑', updatedAt: 1, canvasProjectId: 'missing',
    project: { version: 1, title: '旧剪辑', settings: { idea: '查看' }, shots: [{ caption: '日出', prompt: '', image: { assetId: image } }] },
  })
  put(path.join(paths.chatVideoTasksDirectory, 'user-7', 'video-tasks.json'), '{broken')
  const snapshot = () => fs.readdirSync(old, { recursive: true, encoding: 'utf8' }).sort().map((relative) => {
    const file = path.join(old, relative)
    const stat = fs.lstatSync(file)
    return [relative, stat.mtimeMs, stat.isFile() ? hash(fs.readFileSync(file)) : 'directory']
  })

  const committed: VaultCopyRecord[] = []
  const target: VaultCopyTarget = {
    customRoot, siteId, userId: '7',
    assertActive() { if (!state.active) throw new Error('失去活动根') },
    async withLock(work) {
      return work({
        assertHeld() { if (!state.held) throw new Error('失去写锁') },
        register(record) { committed.push(record); return true },
      })
    },
  }
  const vault = createHistoryVault(context)
  const choose = async (kind: VaultEntry['kind'] = 'canvas') => (await vault.inspect()).find((entry) => entry.kind === kind)!
  return { context, state, target, committed, vault, choose, snapshot, owner, customRoot, files, project, asset }
}

describe('exporting independent vault copies', () => {
  it.each(['xm-account', 'api-account'] as const)('previews %s twice without writing and registers one confirmed copy', async (realm) => {
    const { vault, files, committed, target, snapshot, owner, context } = sample(realm)
    for (const file of files) fs.chmodSync(file, 0o444)
    try {
      const before = snapshot()
      const items = await vault.inspect()
      expect(await vault.inspect()).toEqual(items)
      expect(items).toContainEqual(expect.objectContaining({ kind: 'task', state: 'damaged' }))
      expect(items).toContainEqual(expect.objectContaining({ kind: 'studio', state: 'ready' }))
      expect(items.some((entry) => entry.kind === 'conversation')).toBe(false)
      const canvas = items.find((entry) => entry.kind === 'canvas')!
      expect(canvas.state).toBe('ready')
      expect(await vault.exportCopy(canvas, target, async () => false)).toBeNull()
      expect(fs.readdirSync(owner)).toEqual([])
      const record = await vault.exportCopy(canvas, target, async ({ title, identity, destination }) => {
        expect(title).toBe('旧画布')
        expect(identity).toBe(context.identity)
        expect(path.dirname(destination)).toBe(path.join(owner, 'copies', 'v1'))
        expect(fs.readdirSync(owner)).toEqual([])
        return true
      })
      expect(committed).toEqual([record])
      expect(fs.readdirSync(path.join(owner, 'copies', 'v1'))).toEqual([record!.copyId])
      const file = path.join(owner, record!.relativePath)
      const bytes = fs.readFileSync(file)
      expect(hash(bytes)).toBe(record!.sha256)
      const json = JSON.parse(bytes.toString())
      expect(json.data.nodes[0].data.result.assetId).toBe(json.assets[0].id)
      expect(json.assets[0].id).not.toBe(image)
      expect(json.assets[0].path).toBe('assets/' + json.assets[0].id + '.png')
      const media = path.join(path.dirname(file), json.assets[0].path)
      expect(fs.readFileSync(media)).toEqual(png)
      expect(fs.statSync(media).nlink).toBe(1)
      expect(record!.assets[0].sha256).toBe(hash(png))
      expect(snapshot()).toEqual(before)
      const session = path.join(context.userData, 'account-session.dat')
      fs.writeFileSync(session, 'mock')
      await expect(clearLoginAndRemoteRecords(context.userData)).resolves.toBe(true)
      expect(fs.existsSync(session)).toBe(false)
      // A new reader for the same user must see the originals, including
      // their damaged placeholders, without consulting the old process.
      expect(await createHistoryVault({ ...context, identity: { ...context.identity, sessionRevision: 4 } }).inspect()).toEqual(items)
      expect(snapshot().filter(([, , digest]) => digest !== 'directory'))
        .toEqual(before.filter(([, , digest]) => digest !== 'directory'))
      expect(fs.readFileSync(file)).toEqual(bytes)
      expect(fs.readFileSync(media)).toEqual(png)
    } finally {
      for (const file of files) fs.chmodSync(file, 0o600)
    }
  })

  it.each(['studio', 'image'] as const)('does not follow a missing project when exporting a %s', async (kind) => {
    const { target, owner, choose, vault, snapshot } = sample()
    const before = snapshot()
    const record = await vault.exportCopy(await choose(kind), target, async () => true)
    const json = JSON.parse(fs.readFileSync(path.join(owner, record!.relativePath), 'utf8'))
    expect(json.kind).toBe(kind)
    expect(json.assets).toHaveLength(1)
    expect(json.data.canvasProjectId).toBeUndefined()
    expect(snapshot()).toEqual(before)
  })

  it('rejects cloned entries, pending tasks, other sites and overlapping destinations', async () => {
    const { committed, context, target, owner, choose, vault } = sample()
    const item = await choose()
    const confirm = vi.fn(async () => true)
    await expect(vault.exportCopy({ ...item }, target, confirm)).rejects.toThrow()
    await expect(vault.exportCopy(await choose('task'), target, confirm)).rejects.toThrow()
    for (const changes of [{ siteId: 'solov-api' }, { userId: '8' }, { customRoot: context.userData }]) {
      await expect(vault.exportCopy(item, { ...target, ...changes }, confirm)).rejects.toThrow()
    }
    expect(confirm).not.toHaveBeenCalled()
    expect(committed).toEqual([])
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it.each(['account', 'generation', 'lock', 'media'] as const)('stops when %s changes during confirmation', async (failure) => {
    const { committed, state, target, owner, choose, vault, asset } = sample()
    const entry = await choose()
    await expect(vault.exportCopy(entry, target, async () => {
      if (failure === 'account') state.revision += 2
      if (failure === 'generation') state.active = false
      if (failure === 'lock') state.held = false
      if (failure === 'media') fs.truncateSync(asset)
      return true
    })).rejects.toThrow()
    expect(committed).toEqual([])
    expect(fs.readdirSync(owner)).toEqual([])
  })

  it('accepts one concurrent click and never replaces an existing destination', async () => {
    const { committed, vault, choose, target, owner } = sample()
    const item = await choose()
    await expect(vault.exportCopy(item, target, async ({ destination }) => {
      await expect(vault.exportCopy(item, target, async () => true)).rejects.toThrow()
      fs.mkdirSync(destination, { recursive: true })
      fs.writeFileSync(path.join(destination, 'keep'), 'original')
      return true
    })).rejects.toThrow()
    const base = path.join(owner, 'copies', 'v1')
    expect(fs.readFileSync(path.join(base, fs.readdirSync(base)[0], 'keep'), 'utf8')).toBe('original')
    expect(committed).toEqual([])
  })

  it('rejects a changed file between staging and final verification', async () => {
    const { committed, vault, choose, target } = sample()
    const item = await choose('image')
    const link = fs.linkSync.bind(fs)
    const unlink = fs.unlinkSync.bind(fs)
    let published = ''
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to)
      published = String(to)
    })
    vi.spyOn(fs, 'unlinkSync').mockImplementation((from) => {
      unlink(from)
      if (published.endsWith('.png') && String(from).endsWith('.part')) {
        fs.writeFileSync(published, Buffer.alloc(png.length))
      }
    })
    await expect(vault.exportCopy(item, target, async () => true)).rejects.toThrow('校验')
    expect(published).toMatch(/\.png$/)
    expect(committed).toEqual([])
  })

  it('refuses a junction in the original path or a swapped parent after confirmation', async () => {
    const { context, target, owner, customRoot, choose, vault, committed } = sample()
    const link = customRoot + '-link'
    fs.symlinkSync(customRoot, link, 'junction')
    expect(() => pinVaultCopy(context, { ...target, customRoot: link })).toThrow()
    await expect(vault.exportCopy(await choose(), target, async () => {
      fs.symlinkSync(context.userData, path.join(owner, 'copies'), 'junction')
      return true
    })).rejects.toThrow()
    expect(fs.existsSync(path.join(context.userData, 'v1'))).toBe(false)
    expect(committed).toEqual([])
  })

  it.runIf(process.platform === 'win32')('2635-8: inspects and exports legacy works from a relocated userData junction only in same-user mode', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-relocated-history-')))
    temp.push(root)
    const home = path.join(root, 'Users', 'alice')
    const movedDrive = path.join(root, 'D-Drive')
    const movedUserData = path.join(movedDrive, '星芒AI管理工具')
    const logicalUserData = path.join(home, 'AppData', 'Roaming', '星芒AI管理工具')
    const customRoot = path.join(root, 'export-media')
    const outputRoot = path.join(home, 'Documents', 'XingmangAI')
    fs.mkdirSync(path.dirname(logicalUserData), { recursive: true })
    fs.mkdirSync(movedUserData, { recursive: true })
    fs.mkdirSync(path.join(customRoot, 'xm-account', 'user-7'), { recursive: true })
    fs.symlinkSync(movedUserData, logicalUserData, 'junction')

    configureRelocatedFolderAccess('same-user', { homeDirectory: home })
    expect(() => pinVaultReadPath(logicalUserData, 'userData', 'trusted-only')).toThrow()
    const pinnedUserData = pinVaultReadPath(logicalUserData, 'userData', 'same-user')
    expect(pinnedUserData.path).toBe(fs.realpathSync.native(movedUserData))

    const { origin, siteId } = accountRealms['xm-account']
    const paths = resolveRealmDataRoots(pinnedUserData.path, 'xm-account')
    const id = randomUUID()
    const projectFile = path.join(paths.canvasProjectsDirectory, 'user-7', `${id}.json`)
    fs.mkdirSync(path.dirname(projectFile), { recursive: true })
    fs.writeFileSync(projectFile, JSON.stringify({
      version: 3, id, createdAt: date, updatedAt: date, lastOpenedAt: date,
      workflow: {
        schemaVersion: 2, name: '搬家画布原件', edges: [],
        nodes: [{
          id: 'source', kind: 'image-input', definitionVersion: 1, position: { x: 0, y: 0 },
          data: { model: '', prompt: '', result: { kind: 'image', assetId: image } },
        }],
      },
    }))
    const assetFile = path.join(outputRoot, 'user-7', '2026-12-01', `xingmang-${image}.png`)
    fs.mkdirSync(path.dirname(assetFile), { recursive: true })
    fs.writeFileSync(assetFile, png)

    const committed: VaultCopyRecord[] = []
    const vault = createHistoryVault({
      identity: { siteId, realmId: 'xm-account', accountOrigin: origin, userId: '7', sessionRevision: 1 },
      userData: pinnedUserData.path,
      legacyOutputRoot: outputRoot,
      assertCurrent: pinnedUserData.assertCurrent,
    })
    const items = await vault.inspect()
    const canvas = items.find((entry) => entry.kind === 'canvas')!
    expect(canvas).toMatchObject({ kind: 'canvas', title: '搬家画布原件', state: 'ready' })

    const record = await vault.exportCopy(canvas, {
      customRoot, siteId, userId: '7',
      assertActive() {},
      async withLock(work) {
        return work({
          assertHeld() {},
          register(entry) { committed.push(entry); return true },
        })
      },
    }, async () => true)
    expect(committed).toEqual([record])

    // Swapping the relocated userData junction mid-confirmation must abort export
    await expect(vault.exportCopy(canvas, {
      customRoot, siteId, userId: '7',
      assertActive() {},
      async withLock(work) {
        return work({ assertHeld() {}, register: () => true })
      },
    }, async () => {
      fs.unlinkSync(logicalUserData)
      fs.mkdirSync(logicalUserData)
      return true
    })).rejects.toThrow('历史记录位置已变化')
  })
})
