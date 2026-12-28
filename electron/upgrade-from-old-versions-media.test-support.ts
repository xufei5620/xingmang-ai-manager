import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { AiAssetMetadataStore } from './ai-asset-metadata-store'
import { AiAssetStore } from './ai-asset-store'
import { AiAudioAssetStore } from './ai-audio-asset-store'
import { chooseAiOutputRoot, resolveLegacyAiOutputRoot } from './ai-output-location'
import { AiVideoAssetStore } from './ai-video-asset-store'
import { CanvasProjectAssetManager, createCanvasProjectAssetContext } from './canvas-project-asset-manager'
import { CanvasProjectStore } from './canvas-project-store'
import { createCanvasBoardStore } from './canvas-projects/canvas-board-store'
import { attachClassicPictures, convertClassicCanvas } from './canvas-projects/canvas-classic-import'
import { createCanvasClassicSource } from './canvas-projects/canvas-classic-source'
import { solidPng } from './canvas-projects/canvas-fixture.test-support'
import { createCanvasFolders } from './canvas-projects/canvas-folder'
import { createCanvasLibrary } from './canvas-projects/canvas-library'
import { save, tree } from './media-root-move.test-support'
import { resolveRealmDataRoots } from './realm-data-roots'
import { probeRecoveryOwnership } from './recovery-account'
import { locateDelivered, recoveryRoot } from './recovery-delivery'
import { createRecoveryInbox } from './recovery-inbox'
import { requireSiteRuntimeDefinition } from './site-runtime'
import { createVaultFiles } from './vault-files'

const userId = 17
const workId = 'A'.repeat(43)
const pictureId = 'Q'.repeat(43)

function assetContext(outputRoot: string) {
  return createCanvasProjectAssetContext(
    new AiAssetStore({ outputRoot }), new AiVideoAssetStore({ outputRoot }),
    new AiAudioAssetStore({ outputRoot }), new AiAssetMetadataStore({ outputRoot }),
    async () => { throw new Error('读取旧画布时不应删除文件') },
  )
}

export async function seedMedia(root: string, version: '0.2.9' | '0.2.19' | '0.2.27') {
  const base = path.dirname(root)
  const home = path.join(base, 'home')
  const execPath = path.join(base, 'app', 'manager.exe')
  const documentsDirectory = path.join(home, 'Documents')
  const output = version === '0.2.9' ? path.join(base, 'app', 'output') : path.join(documentsDirectory, 'XingmangAI')
  const date = { '0.2.9': '2026-09-22', '0.2.19': '2026-10-16', '0.2.27': '2026-12-17' }[version]
  const time = date + 'T04:00:00.000Z'
  const work = await solidPng(3, 4)
  const picture = await solidPng(5, 6)
  const title = '秋日 ' + version
  const account = path.join(output, 'user-17')
  save(path.join(account, date, 'xingmang-' + workId + '.png'), work)
  const items = [{ assetId: workId, displayName: title, source: 'generated', favorite: true, updatedAt: time }]
  // 73bfeffdb、679fdcb56 是单文件。8c0e8e8f9 是 16 片，43 个 A 在第 10 片，固定写入以免读写一起漂移。
  if (version === '0.2.27') save(path.join(account, 'asset-metadata', 'shard-a.json'), { version: 5, userId, shard: 10, items })
  else save(path.join(account, 'asset-metadata.json'), { version: 4, userId, items })

  // 三版的画布工程都是 v3，工作流都是 v2，图在客户自己选的工作目录里。
  const id = randomUUID()
  const workspaceDirectory = path.join(base, '画布 原件')
  const projects = path.join(root, 'canvas-projects')
  const workflow = {
    schemaVersion: 2, name: '海报 ' + version, viewport: { x: 1, y: 2, zoom: 1 }, edges: [],
    nodes: [{
      id: 'photo', kind: 'image-input', definitionVersion: 1, position: { x: 12, y: 24 },
      data: { model: '', prompt: '落叶', result: { kind: 'image', assetId: pictureId, width: 5, height: 6, mimeType: 'image/png' } },
    }],
  }
  save(path.join(projects, 'user-17', id + '.json'), {
    version: 3, id, createdAt: time, updatedAt: time, lastOpenedAt: time, workspaceDirectory, workflow,
  })
  save(path.join(workspaceDirectory, 'assets', 'user-17', date, 'xingmang-' + pictureId + '.png'), picture)
  const stash = path.join(root, 'ai-unsaved-images')
  const pending = await solidPng(7, 8)
  const digest = createHash('sha256').update(pending).digest('hex')
  if (version === '0.2.27') save(path.join(stash, 'user-17', digest + '.png'), pending)
  const originals = [output, projects, workspaceDirectory, stash]
  const before = originals.map(tree)
  const moved = path.join(base, '素材 乙')
  const pictureGroup = randomUUID()
  let importedId = ''
  let deliveryId = ''

  return async (phase: 'upgrade' | 'classic' | 'reopen') => {
    const client = { getSessionRevision: () => 1, getSessionState: () => ({ authenticated: true, account: { userId } }) }
    const roots = resolveRealmDataRoots(root, 'xm-account')
    const { root: current } = chooseAiOutputRoot({
      isPackaged: true, documentsDirectory, location: { platform: process.platform, home, env: {} },
      scope: roots.assetOutputDirectory, probe: () => undefined,
    })
    if (phase !== 'classic') {
      const history = createVaultFiles({ getSiteId: () => 'solov', client, assertReady() {} }, {
        confirm: async () => false, preview: async () => {}, onError(error) { throw error },
      }, { userData: root, installation: { home, execPath }, legacyOutputRoot: () => current })
      expect(await history.openHistory().inspect()).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'image', id: workId, title, state: 'ready' }),
        expect.objectContaining({ kind: 'canvas', id, title: workflow.name, state: 'ready' }),
      ]))
    } else {
      expect(probeRecoveryOwnership(root, path.join('v1', 'xm-account'))).toBe('inbox')
    }
    // 0.2.9 原件仍在安装目录。这里只验共享读取器能读，经典版接管后不会启动自动搬移。
    const outputRoot = version === '0.2.9' ? resolveLegacyAiOutputRoot({ isPackaged: true, execPath })! : current
    const works = new AiAssetStore({ outputRoot })
    expect(await works.listOwnedIndex(userId)).toMatchObject([{ assetId: workId }])
    expect((await works.readOwned(userId, workId)).bytes).toEqual(work)
    const store = new CanvasProjectStore(roots.canvasProjectsDirectory)
    const [original] = await store.listTransferable(userId)
    expect(original).toMatchObject({ id, workflow, workspaceStatus: 'ready' })
    expect(await store.getWorkspaceDirectory(userId, id)).toBe(workspaceDirectory)
    const assets = new CanvasProjectAssetManager({ projects: store, global: assetContext(current), create: assetContext })
    const classic = createCanvasClassicSource(store, assets)
    const [project] = await classic.list(userId)
    expect(project).toMatchObject({ id, workflow })
    const source = await classic.readPicture(userId, id, pictureId)
    expect(source).toEqual(picture)

    // 选位置和搬家是 1.0 才有的。a850198ed 只读交付记录，不传接管策略。
    const inbox = createRecoveryInbox({
      userData: root, identities: createActiveIdentityReader(requireSiteRuntimeDefinition('solov'), client), assertReady() {},
      media: { localVolumes: async () => [path.parse(root).root], excludedRoots: [current] },
      async resolveLegacyVideo() { throw new Error('样本没有视频') },
      takeover: phase === 'classic' ? undefined : {
        hasClassicWork: () => false, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false,
      },
    })
    const folder = createCanvasFolders(inbox.capture)(userId)
    const library = createCanvasLibrary()
    const boards = createCanvasBoardStore({ shelf: 'projects/v1' })
    if (phase === 'upgrade') {
      expect(await inbox.takeOver(userId)).toMatchObject({ created: true, mediaRoot: 'missing', waiting: version === '0.2.27' ? 1 : 0 })
      await inbox.chooseFirstRoot(userId, path.join(base, '素材 甲'))
      expect(await inbox.images.flush(userId)).toBe('complete')
      const converted = convertClassicCanvas(project)
      if (!converted) throw new Error('旧画布转换失败')
      expect([...converted.pictures.values()]).toEqual([pictureId])
      const copied = await library.add(folder, pictureGroup, source, { title: '落叶', origin: 'imported' })
      const document = attachClassicPictures(converted.document, new Map([[converted.document.nodes[0].id, copied.assetId]]))
      importedId = (await boards.create(folder, converted.name, document, id)).projectId
      expect(await inbox.mediaRoots.move(userId, moved)).toMatchObject({ missing: 0, differing: 0, changed: 0 })
    } else if (phase === 'reopen') {
      expect(await inbox.takeOver(userId)).toMatchObject({ created: false, mediaRoot: 'ready', waiting: 0, needsReview: 0 })
    }
    const session = inbox.capture(userId)
    const active = await recoveryRoot(session)
    expect(active).toMatchObject({ generation: 2, directory: path.join(moved, 'xm-account', 'user-17') })
    if (version === '0.2.27') {
      expect(await inbox.images.flush(userId)).toBe('complete')
      const snapshot = await inbox.snapshot(session)
      expect(snapshot?.index.byId.size).toBe(1)
      const record = snapshot?.index.byImage.get(digest)
      if (record?.phase !== 'delivered' || record.asset.origin !== 'media') throw new Error('暂存图尚未交付')
      if (phase === 'upgrade') deliveryId = record.deliveryId
      expect(record.deliveryId).toBe(deliveryId)
      const file = await locateDelivered(session, record, active)
      expect(file).toBe(path.join(active.directory, record.asset.relativePath))
      expect(await readFile(file)).toEqual(pending)
    }
    if (phase !== 'classic') {
      const { project } = await boards.open(folder, importedId)
      expect(project).toMatchObject({ classicId: id, name: workflow.name, document: { nodes: [{ kind: 'image', x: 12, y: 24 }] } })
      const [asset] = (await library.list(folder, undefined, 10)).assets
      expect(project.document.nodes[0].assetId).toBe(asset.assetId)
      expect((await library.read(folder, asset.assetId)).bytes).toEqual(picture)
      // 素材库也能回原目录找图，单凭它能打开，不能证明图搬过来了。
      expect(await readFile(path.join(active.directory, 'assets', 'v1', pictureGroup, asset.assetId + '.png'))).toEqual(picture)
    }
    expect(originals.map(tree)).toEqual(before)
  }
}
