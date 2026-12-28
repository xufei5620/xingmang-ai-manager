import { randomUUID } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, vi } from 'vitest'
import { createAcceptedVideos } from './canvas-projects/canvas-accepted-videos'
import { removeCanvasFixtures, solidPng } from './canvas-projects/canvas-fixture.test-support'
import { canvasServiceFixture, dataOf } from './canvas-projects/canvas-service.test-support'
import { canvasPlaces, turnsFormat, type StoredTurn } from './canvas-projects/canvas-turns'
import { writeKeptJson } from './canvas-projects/kept-json-file'
import { damageFile, damageSuite, knownOverwrite } from './stored-files-damage-fixtures.test-support'
import type { CanvasDomainService } from './ui-bridge/core/canvas-contract'

const newer = { ok: false, error: { code: 'NEWER_VERSION', customerMessage: expect.stringContaining('请先更新星芒') } }
const damaged = { ok: false, error: { code: 'DAMAGED', customerMessage: expect.stringContaining('原文件还留着') } }

// The existing service fixture owns its temporary media root, mock relay and user profile.
async function openCanvas() {
  const fixture = await canvasServiceFixture({ video: true })
  const { service } = fixture.open()
  return { fixture, service, projects: path.join(fixture.account(), 'projects') }
}

function storedTurn(place: StoredTurn['place'], projectId: string | null, pending = false): StoredTurn {
  return {
    turnId: randomUUID(), place, deskProjectId: projectId ?? randomUUID(), projectId,
    createdAt: '2026-12-26T00:00:00.000Z', prompt: '海边日出', modelId: 'model', modelName: '示例模型',
    ratio: null, resolution: null, referenceAssetIds: [],
    ...(place === 'video' ? { video: { seconds: 5, group: '视频' } } : {}),
    outputs: [{
      outputId: randomUUID(), operationId: randomUUID(), kitItem: place === 'kit' ? 'main' : null,
      settled: !pending, ending: pending ? null : 'not-sent', message: null,
    }],
  }
}

function startTurn(service: CanvasDomainService, place: StoredTurn['place'], projectId: string) {
  const input = { clientRequestId: randomUUID(), modelId: 'gpt-image-2', prompt: '晚霞', count: 1 }
  switch (place) {
    case 'edit': return service.editImage({ ...input, assetId: randomUUID(), recipe: { tool: 'background', prompt: input.prompt } })
    case 'kit': return service.generateKit({ ...input, productAssetId: randomUUID(), items: ['main'] })
    case 'video': return service.generateVideo({ ...input, modelId: 'minimax-h3-base', ratio: '16:9', seconds: 5 })
    case 'image': return service.generateImages({ ...input, referenceAssetIds: [] })
    case 'board': return service.generateImages({ ...input, projectId, referenceAssetIds: [] })
  }
}

export function registerCanvasTests(): void {
  describe('canvas storage', () => {
    afterEach(removeCanvasFixtures)

    async function saveTwoRevisions() {
      const { projects, service } = await openCanvas()
      const { projectId } = dataOf(await service.createProject({ name: '第一版' }))
      const file = path.join(projects, 'v1', projectId, 'project.json')
      const initial = await readFile(file)
      dataOf(await service.renameProject({ projectId, name: '第二版' }))
      expect(await readFile(file + '.bak')).toEqual(initial)
      return { service, projectId, file }
    }

    damageSuite('canvas project backup', async (_root, kind) => {
      const { service, projectId, file } = await saveTwoRevisions()
      const bytes = await damageFile(file + '.bak', kind)
      expect(dataOf(await service.openProject({ projectId })).name).toBe('第二版')
      await damageFile(file, 'truncated')
      expect(await service.openProject({ projectId })).toMatchObject(damaged)
      expect(await readFile(file + '.bak')).toEqual(bytes)
    })

    knownOverwrite('canvas backup rotation on rename', async () => {
      const { service, projectId, file } = await saveTwoRevisions()
      const bytes = await damageFile(file + '.bak', 'future')
      dataOf(await service.renameProject({ projectId, name: '第三版' }))
      return (await readFile(file + '.bak')).equals(bytes)
    })

    damageSuite('canvas projects', async (_root, kind) => {
      const { projects, service } = await openCanvas()
      const board = dataOf(await service.createProject({ name: '海报' }))
      const other = dataOf(await service.createProject({ name: '封面' }))
      const { projectId } = board
      const file = path.join(projects, 'v1', projectId, 'project.json')
      expect(dataOf(await service.openProject({ projectId }))).toEqual(board)
      const healthy = await readFile(file)
      const bytes = await damageFile(file, kind)
      const failure = kind === 'future' ? newer : damaged
      const rows = dataOf(await service.listProjects())
      expect(rows.find((row) => row.projectId === projectId)).toMatchObject({
        problem: kind === 'future' ? 'newer-version' : 'damaged',
        name: kind === 'future' ? '更新版本存的画布' : '打不开的画布',
      })
      expect(dataOf(await service.openProject({ projectId: other.projectId }))).toEqual(other)
      expect(await service.openProject({ projectId })).toMatchObject(failure)
      expect(await service.renameProject({ projectId, name: '新名字' })).toMatchObject(failure)
      expect(await readFile(file)).toEqual(bytes)

      // A valid previous copy can rescue a broken board, but must never hide a future version.
      await writeFile(file + '.bak', healthy)
      const reopened = await service.openProject({ projectId })
      if (kind === 'future') {
        expect(reopened).toMatchObject(newer)
        expect(await service.renameProject({ projectId, name: '覆盖' })).toMatchObject(newer)
      } else expect(dataOf(reopened)).toEqual({ ...board, restoredFromBackup: true })
      expect(await readFile(file)).toEqual(bytes)
      expect(await readFile(file + '.bak')).toEqual(healthy)
    })

    damageSuite('personal canvas templates', async (_root, kind) => {
      const { projects, service } = await openCanvas()
      const { projectId } = dataOf(await service.createProject({}))
      const first = dataOf(await service.saveTemplate({ projectId, name: '海报' }))
      const other = dataOf(await service.saveTemplate({ projectId, name: '封面' }))
      expect(dataOf(await service.listTemplates())).toContainEqual(first)
      const { templateId } = first
      const file = path.join(projects, 'templates-v1', templateId, 'project.json')
      const bytes = await damageFile(file, kind)
      expect(dataOf(await service.listTemplates())).toEqual([other])
      expect(await service.useTemplate({ templateId })).toMatchObject(kind === 'future' ? newer : damaged)
      expect(await service.deleteTemplate({ templateId })).toMatchObject(kind === 'future' ? newer : damaged)
      expect(dataOf(await service.listProjects()).map((board) => board.projectId)).toEqual([projectId])
      expect(await readFile(file)).toEqual(bytes)
    })

    damageSuite('canvas asset library', async (_root, kind) => {
      const { projects, service } = await openCanvas()
      const png = await solidPng(8, 4)
      const asset = dataOf(await service.importPictureBytes({ name: '海报.png', bytes: png }))
      const list = () => service.listAssets({ limit: 10 })
      expect(dataOf(await list()).assets).toEqual([asset])
      const file = path.join(projects, 'v1', 'library.json')
      const bytes = await damageFile(file, kind)
      if (kind === 'future') {
        expect(await list()).toMatchObject(newer)
        expect(await service.removeAsset({ assetId: asset.assetId })).toMatchObject(newer)
      } else expect(dataOf(await list()).assets).toEqual([])
      const image = dataOf(await service.getAssetImage({ assetId: asset.assetId, size: 'preview' }))
      expect(image.dataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`)
      expect(await readFile(file)).toEqual(bytes)
    })

    damageSuite('canvas prompt favorites', async (_root, kind) => {
      const { projects, service } = await openCanvas()
      const official = dataOf(await service.listPrompts())
      expect(official.length).toBeGreaterThan(0)
      const input = { title: '日出', text: '海边日出', category: '风景' }
      const saved = dataOf(await service.savePrompt(input))
      expect(dataOf(await service.listPrompts())).toEqual([saved, ...official])
      const file = path.join(projects, 'v1', 'prompts.json')
      const bytes = await damageFile(file, kind)
      if (kind === 'future') {
        expect(await service.listPrompts()).toMatchObject(newer)
        expect(await service.savePrompt({ ...input, text: '落日' })).toMatchObject(newer)
        expect(await readFile(file)).toEqual(bytes)
      } else {
        expect(dataOf(await service.listPrompts())).toEqual(official)
        expect(await readFile(file)).toEqual(bytes)
        const next = dataOf(await service.savePrompt({ ...input, text: '落日' }))
        expect(dataOf(await service.listPrompts())).toEqual([next, ...official])
        const kept = (await readdir(path.dirname(file))).filter((name) => name.startsWith('prompts.damaged-'))
        expect(kept).toHaveLength(1)
        expect(await readFile(path.join(path.dirname(file), kept[0]))).toEqual(bytes)
      }
    })

    for (const place of canvasPlaces) {
      damageSuite(`canvas ${place} turns`, async (_root, kind) => {
        const { projects, service, fixture } = await openCanvas()
        const board = dataOf(await service.createProject({}))
        const projectId = place === 'board' ? board.projectId : undefined
        const file = path.join(projects, 'v1', projectId ? path.join(projectId, 'turns.json') : `turns-${place}.json`)
        const turn = storedTurn(place, projectId ?? null)
        const folder = fixture.folder()
        // Write one settled round, without a second save that would create a fallback copy.
        await folder.change(() => writeKeptJson(file, { version: 1, turns: [turn] }, turnsFormat, folder.assertCurrent))
        const list = () => service.listTurns({ place, projectId })
        expect(dataOf(await list())).toMatchObject([{ turnId: turn.turnId, prompt: turn.prompt, place }])
        const bytes = await damageFile(file, kind)
        if (kind === 'future') {
          expect(await list()).toMatchObject(newer)
          expect(await startTurn(service, place, board.projectId)).toMatchObject(newer)
        } else expect(dataOf(await list())).toEqual([])
        expect(dataOf(await service.openProject({ projectId: board.projectId }))).toEqual(board)
        expect(fixture.relay).not.toHaveBeenCalled()
        expect(await readFile(file)).toEqual(bytes)
      })
    }

    damageSuite('accepted canvas video tasks', async (root, kind) => {
      const place = { owner: { siteId: 'solov' as const, userId: '7' }, userData: root }
      const store = createAcceptedVideos()
      const first = { turn: storedTurn('video', null, true), taskId: 'task-a', gatewayRequestId: null }
      const other = { turn: storedTurn('video', null, true), taskId: 'task-b', gatewayRequestId: null }
      await store.keep(place, first)
      await store.keep(place, other)
      expect((await store.list(place)).map(({ taskId }) => taskId).sort()).toEqual(['task-a', 'task-b'])
      const file = path.join(root, 'canvas-videos', 'v1', 'xm-account', 'user-7', first.turn.outputs[0].outputId + '.json')
      const bytes = await damageFile(file, kind)
      const log = vi.fn()
      const reopened = createAcceptedVideos(log)
      for (let read = 0; read < 2; read++) {
        expect(await reopened.list(place)).toEqual([{ ...other, turn: { ...other.turn, prompt: '' } }])
      }
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('canvas.video.spare-unreadable', expect.any(Error))
      expect(await readFile(file)).toEqual(bytes)
    })
  })
}
