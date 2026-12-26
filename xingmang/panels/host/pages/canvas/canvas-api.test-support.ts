import { vi } from 'vitest'
import type {
  CanvasAssetSummary, CanvasBoardDocument, CanvasDomainEvent, CanvasDomainService, CanvasGenerationOptions, CanvasOutput, CanvasProjectSummary, CanvasTurn, CanvasTurnPlace,
} from '../../../../core/canvas-contract'
import { uiErr, uiOk } from '../../../../core/common'
import type { CanvasApi } from './canvas-mapping'

export const sampleOptions: CanvasGenerationOptions = {
  image: [
    { id: 'openai', name: 'OpenAI', logo: 'openai', models: [{ id: 'gpt-image-2', name: 'GPT Image 2', resolutions: ['1K', '2K'], tasks: ['image', 'edit', 'mask'] }] },
    { id: 'google', name: 'Google', logo: 'google', automaticRatio: true, models: [{ id: 'nano', name: 'Nano', resolutions: [], tasks: ['image', 'edit'] }] },
  ],
  video: [],
}

export function sampleAsset(assetId: string, change: Partial<CanvasAssetSummary> = {}): CanvasAssetSummary {
  return { assetId, kind: 'image', title: `图 ${assetId}`, origin: 'generated', width: 800, height: 400, createdAt: '2026-12-20T02:00:00.000Z', ...change }
}

/** 主进程那一半的样子：存什么记什么，生成的结果由用例自己发事件。 */
export function createFakeCanvas() {
  const listeners = new Set<(event: CanvasDomainEvent) => void>()
  const projects = new Map<string, { name: string; revision: number; updatedAt: string; document: CanvasBoardDocument }>()
  const deleted = new Set<string>()
  const turns: CanvasTurn[] = []
  const assets: CanvasAssetSummary[] = []
  let count = 0
  const nextId = (kind: string) => `${kind}-${count += 1}`

  function summary(projectId: string): CanvasProjectSummary {
    const { name, updatedAt, document } = projects.get(projectId)!
    return { projectId, name, createdAt: updatedAt, updatedAt, nodeCount: document.nodes.length }
  }
  function register(place: CanvasTurnPlace, turnId: string, outputs: number, change: Partial<CanvasTurn>): CanvasTurn {
    const turn: CanvasTurn = {
      turnId, place, createdAt: `2026-12-26T02:00:${String(turns.length).padStart(2, '0')}.000Z`, prompt: '', modelId: 'gpt-image-2', modelName: 'GPT Image 2', referenceAssetIds: [],
      outputs: Array.from({ length: outputs }, () => ({ outputId: nextId('output'), status: 'running' as const })), ...change,
    }
    turns.push(turn)
    return turn
  }
  function addProject(name: string, document: CanvasBoardDocument = { nodes: [], edges: [] }): string {
    const projectId = nextId('project')
    projects.set(projectId, { name, revision: 1, updatedAt: '2026-12-26T02:00:00.000Z', document })
    return projectId
  }

  const service = {
    getOverview: vi.fn<CanvasDomainService['getOverview']>(async () => uiOk({
      features: { image: true, video: false, kit: true, upscale: true, cutout: true, prompts: false, templates: true, assistant: false, classicImport: true }, folderReady: true, maximumNodes: 500,
    })),
    listProjects: vi.fn<CanvasDomainService['listProjects']>(async () => uiOk([...projects.keys()].filter((id) => !deleted.has(id)).map(summary))),
    createProject: vi.fn<CanvasDomainService['createProject']>(async ({ name = '画布 1' }) => {
      const projectId = addProject(name)
      return uiOk({ projectId, name, updatedAt: '2026-12-26T02:00:00.000Z', revision: 1, document: { nodes: [], edges: [] } })
    }),
    openProject: vi.fn<CanvasDomainService['openProject']>(async ({ projectId }) => {
      const project = projects.get(projectId)
      return project ? uiOk({ projectId, ...project }) : uiErr('NOT_FOUND', '没有找到这个画布，可能已经删掉了。')
    }),
    saveProject: vi.fn<CanvasDomainService['saveProject']>(async ({ projectId, baseRevision, document }) => {
      const project = projects.get(projectId)!
      if (project.revision !== baseRevision) return uiErr('CHANGED_ELSEWHERE', '这个画布已经有一份更新的，这次没有存。请重新打开再改。')
      projects.set(projectId, { ...project, revision: baseRevision + 1, document })
      return uiOk({ projectId, revision: baseRevision + 1, updatedAt: project.updatedAt })
    }),
    renameProject: vi.fn<CanvasDomainService['renameProject']>(async ({ projectId, name }) => {
      const project = projects.get(projectId)!
      projects.set(projectId, { ...project, name, revision: project.revision + 1 })
      return uiOk({ projectId, revision: project.revision + 1, updatedAt: project.updatedAt })
    }),
    duplicateProject: vi.fn<CanvasDomainService['duplicateProject']>(async ({ projectId }) => uiOk(summary(addProject(`${projects.get(projectId)!.name} 副本`, projects.get(projectId)!.document)))),
    deleteProject: vi.fn<CanvasDomainService['deleteProject']>(async ({ projectId }) => {
      deleted.add(projectId)
      return uiOk(null)
    }),
    restoreProject: vi.fn<CanvasDomainService['restoreProject']>(async ({ projectId }) => {
      deleted.delete(projectId)
      return uiOk(summary(projectId))
    }),
    listClassicProjects: vi.fn<CanvasDomainService['listClassicProjects']>(async () => uiOk([])),
    importClassicProject: vi.fn<CanvasDomainService['importClassicProject']>(async () => uiOk({ project: summary(addProject('旧海报')), skippedNodes: 2, missingAssets: 0 })),
    listAssets: vi.fn<CanvasDomainService['listAssets']>(async ({ cursor, limit }) => {
      const from = cursor === undefined ? 0 : assets.findIndex(({ assetId }) => assetId === cursor) + 1
      const page = assets.slice(from, from + limit)
      return uiOk({ assets: page, ...(assets.length > from + limit ? { nextCursor: page.at(-1)!.assetId } : {}) })
    }),
    getAssetImage: vi.fn<CanvasDomainService['getAssetImage']>(async ({ assetId, size }) => uiOk({ assetId, dataUrl: `data:image/png;base64,${size}-${assetId}`, width: 800, height: 400 })),
    importPictures: vi.fn<CanvasDomainService['importPictures']>(async () => uiOk([sampleAsset(nextId('asset'))])),
    importPictureBytes: vi.fn<CanvasDomainService['importPictureBytes']>(async ({ name }) => uiOk(sampleAsset(nextId('asset'), { title: name }))),
    exportPictures: vi.fn<CanvasDomainService['exportPictures']>(async ({ assetIds }) => uiOk({ saved: assetIds.length })),
    removeAsset: vi.fn<CanvasDomainService['removeAsset']>(async () => uiOk(null)),
    restoreAsset: vi.fn<CanvasDomainService['restoreAsset']>(async () => uiOk(null)),
    getGenerationOptions: vi.fn<CanvasDomainService['getGenerationOptions']>(async () => uiOk(sampleOptions)),
    listTurns: vi.fn<CanvasDomainService['listTurns']>(async ({ place, projectId }) => uiOk(turns.filter((turn) => turn.place === place && turn.projectId === projectId))),
    generateImages: vi.fn<CanvasDomainService['generateImages']>(async ({ clientRequestId, projectId, prompt, count, ratio, resolution, referenceAssetIds }) => uiOk(
      register(projectId ? 'board' : 'image', clientRequestId, count, { projectId, prompt, ratio, resolution, referenceAssetIds }),
    )),
    editImage: vi.fn<CanvasDomainService['editImage']>(async ({ clientRequestId, assetId, count }) => uiOk(register('edit', clientRequestId, count, { referenceAssetIds: [assetId] }))),
    generateKit: vi.fn<CanvasDomainService['generateKit']>(async ({ clientRequestId, productAssetId, items }) => {
      const turn = register('kit', clientRequestId, 0, { referenceAssetIds: [productAssetId] })
      const made = { ...turn, outputs: items.map((kitItem) => ({ outputId: nextId('output'), status: 'running' as const, kitItem })) }
      turns.splice(turns.indexOf(turn), 1, made)
      return uiOk(made)
    }),
    stopTurn: vi.fn<CanvasDomainService['stopTurn']>(async ({ turnId }) => uiOk(turns.find((turn) => turn.turnId === turnId)!)),
    checkOutput: vi.fn<CanvasDomainService['checkOutput']>(async ({ turnId }) => uiOk(turns.find((turn) => turn.turnId === turnId)!)),
    cropPicture: vi.fn<CanvasDomainService['cropPicture']>(async () => uiOk(sampleAsset(nextId('asset')))),
    cutoutPicture: vi.fn<CanvasDomainService['cutoutPicture']>(async () => uiOk({ workId: nextId('work') })),
    upscalePicture: vi.fn<CanvasDomainService['upscalePicture']>(async () => uiOk({ workId: nextId('work') })),
    listTemplates: vi.fn<CanvasDomainService['listTemplates']>(async () => uiOk([])),
    useTemplate: vi.fn<CanvasDomainService['useTemplate']>(async () => uiOk({ projectId: addProject('模板'), name: '模板', updatedAt: '2026-12-26T02:00:00.000Z', revision: 1, document: { nodes: [], edges: [] } })),
    saveTemplate: vi.fn<CanvasDomainService['saveTemplate']>(async ({ name }) => uiOk({ templateId: nextId('template'), origin: 'mine' as const, title: name })),
    deleteTemplate: vi.fn<CanvasDomainService['deleteTemplate']>(async () => uiOk(null)),
    listPrompts: vi.fn<CanvasDomainService['listPrompts']>(async () => uiOk([])),
    savePrompt: vi.fn<CanvasDomainService['savePrompt']>(async () => uiErr('READ_FAILED', '')),
    setPromptFavorite: vi.fn<CanvasDomainService['setPromptFavorite']>(async () => uiOk(null)),
    deletePrompt: vi.fn<CanvasDomainService['deletePrompt']>(async () => uiOk(null)),
    planPictures: vi.fn<CanvasDomainService['planPictures']>(async () => uiErr('READ_FAILED', '')),
    subscribe(listener: (event: CanvasDomainEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } satisfies CanvasApi

  function emit(event: CanvasDomainEvent): void {
    for (const listener of listeners) listener(event)
  }
  return {
    service, projects, turns, assets, listeners, addProject, emit,
    /** 一轮里的第几张变成什么样，跟主进程一样整轮发一次。 */
    settle(turnId: string, change: Partial<CanvasOutput>, index = 0): CanvasTurn {
      const at = turns.findIndex((turn) => turn.turnId === turnId)
      const turn: CanvasTurn = { ...turns[at], outputs: turns[at].outputs.map((output, position) => position === index ? { ...output, ...change } : output) }
      turns[at] = turn
      emit({ type: 'turn-changed', sessionRevision: 1, turn })
      return turn
    },
  }
}
