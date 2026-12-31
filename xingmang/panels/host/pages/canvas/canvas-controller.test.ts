import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CanvasAssetSummary, CanvasBoardDocument, CanvasDomainEvent, CanvasDomainService, CanvasErrorCode, CanvasGenerationOptions, CanvasOutput, CanvasProjectSnapshot, CanvasProjectSummary, CanvasTurn, CanvasTurnPlace,
} from '../../../../core/canvas-contract'
import { uiErr, uiOk, type UiResult } from '../../../../core/common'
import { record, redo, restoreRemoved, undo } from '../../../pages/canvas/board/board-history'
import { addNodes, createNode, removeNodes, savedDocument } from '../../../pages/canvas/board/board-model'
import type { BoardGenerateRequest } from '../../../pages/canvas/board/CanvasBoard'
import type { ToastMessage } from '../../../ui/Toast'
import { createCanvasController, needsFolder, type CanvasControllerOptions } from './canvas-controller'
import type { CanvasApi } from './canvas-mapping'
import { canvasOf, showCanvas } from './kept-canvas'

const sampleOptions: CanvasGenerationOptions = {
  image: [
    { id: 'openai', name: 'OpenAI', logo: 'openai', models: [{ id: 'gpt-image-2', name: 'GPT Image 2', resolutions: ['1K', '2K'], tasks: ['image', 'edit', 'mask'] }] },
    { id: 'google', name: 'Google', logo: 'google', automaticRatio: true, models: [{ id: 'nano', name: 'Nano', resolutions: [], tasks: ['image', 'edit'] }] },
  ],
  video: [],
}

function sampleAsset(assetId: string, change: Partial<CanvasAssetSummary> = {}): CanvasAssetSummary {
  return { assetId, kind: 'image', title: `图 ${assetId}`, origin: 'generated', width: 800, height: 400, createdAt: '2026-12-20T02:00:00.000Z', ...change }
}

/** 主进程那一半的样子：存什么记什么，生成的结果由用例自己发事件。 */
function createFakeCanvas() {
  const listeners = new Set<(event: CanvasDomainEvent) => void>()
  const projects = new Map<string, { name: string; updatedAt: string; document: CanvasBoardDocument }>()
  const deleted = new Set<string>()
  const turns: CanvasTurn[] = []
  const assets: CanvasAssetSummary[] = []
  /** 跟主进程一样按内容给：内容一样就是同一个数，跟改过几次没关系。 */
  const contents: string[] = []
  function revisionOf(document: CanvasBoardDocument): number {
    const text = JSON.stringify(document)
    if (!contents.includes(text)) contents.push(text)
    return contents.indexOf(text) + 1
  }
  let count = 0
  const nextId = (kind: string) => `${kind}-${count += 1}`

  function summary(projectId: string): CanvasProjectSummary {
    const { name, updatedAt, document } = projects.get(projectId)!
    return { projectId, name, createdAt: updatedAt, updatedAt, nodeCount: document.nodes.length }
  }
  function snapshot(projectId: string): CanvasProjectSnapshot {
    const project = projects.get(projectId)!
    return { projectId, ...project, revision: revisionOf(project.document) }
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
    projects.set(projectId, { name, updatedAt: '2026-12-26T02:00:00.000Z', document })
    return projectId
  }

  const service = {
    getOverview: vi.fn<CanvasDomainService['getOverview']>(async () => uiOk({
      features: { image: true, video: false, kit: true, upscale: true, cutout: true, prompts: false, templates: true, assistant: false, classicImport: true }, folderReady: true, maximumNodes: 500,
    })),
    listProjects: vi.fn<CanvasDomainService['listProjects']>(async () => uiOk([...projects.keys()].filter((id) => !deleted.has(id)).map(summary))),
    createProject: vi.fn<CanvasDomainService['createProject']>(async ({ name = '画布 1', turnsFrom }) => {
      const projectId = addProject(name)
      if (turnsFrom) turns.push(...turns.filter((turn) => turn.projectId === turnsFrom).map((turn) => ({ ...turn, projectId })))
      return uiOk(snapshot(projectId))
    }),
    openProject: vi.fn<CanvasDomainService['openProject']>(async ({ projectId }) => {
      return projects.has(projectId) ? uiOk(snapshot(projectId)) : uiErr('NOT_FOUND', '没有找到这个画布，可能已经删掉了。')
    }),
    saveProject: vi.fn<CanvasDomainService['saveProject']>(async ({ projectId, baseRevision, document }) => {
      const project = projects.get(projectId)!
      if (revisionOf(project.document) !== baseRevision) return uiErr('CHANGED_ELSEWHERE', '文件夹里已经有另一份，这次没有存。')
      projects.set(projectId, { ...project, document })
      return uiOk({ projectId, revision: revisionOf(document), updatedAt: project.updatedAt })
    }),
    renameProject: vi.fn<CanvasDomainService['renameProject']>(async ({ projectId, name }) => {
      const project = projects.get(projectId)!
      projects.set(projectId, { ...project, name })
      return uiOk({ projectId, revision: revisionOf(project.document), updatedAt: project.updatedAt })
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
    importPictures: vi.fn<CanvasDomainService['importPictures']>(async () => uiOk({ assets: [sampleAsset(nextId('asset'))], skipped: 0 })),
    importPictureBytes: vi.fn<CanvasDomainService['importPictureBytes']>(async ({ name }) => uiOk(sampleAsset(nextId('asset'), { title: name }))),
    exportPictures: vi.fn<CanvasDomainService['exportPictures']>(async ({ assetIds }) => uiOk({ saved: assetIds.length, failed: 0 })),
    removeAsset: vi.fn<CanvasDomainService['removeAsset']>(async () => uiOk(null)),
    restoreAsset: vi.fn<CanvasDomainService['restoreAsset']>(async () => uiOk(null)),
    getGenerationOptions: vi.fn<CanvasDomainService['getGenerationOptions']>(async () => uiOk(sampleOptions)),
    listTurns: vi.fn<CanvasDomainService['listTurns']>(async ({ place, projectId }) => uiOk(turns.filter((turn) => turn.place === place && turn.projectId === projectId))),
    generateImages: vi.fn<CanvasApi['generateImages']>(async ({ clientRequestId, projectId, prompt, count, ratio, resolution, referenceAssetIds }) => uiOk(
      register(projectId ? 'board' : 'image', clientRequestId, count, { projectId, prompt, ratio, resolution, referenceAssetIds }),
    )),
    editImage: vi.fn<CanvasDomainService['editImage']>(async ({ clientRequestId, assetId, count }) => uiOk(register('edit', clientRequestId, count, { referenceAssetIds: [assetId] }))),
    generateKit: vi.fn<CanvasDomainService['generateKit']>(async ({ clientRequestId, productAssetId, items }) => {
      const turn = register('kit', clientRequestId, 0, { referenceAssetIds: [productAssetId] })
      const made = { ...turn, outputs: items.map((kitItem) => ({ outputId: nextId('output'), status: 'running' as const, kitItem })) }
      turns.splice(turns.indexOf(turn), 1, made)
      return uiOk(made)
    }),
    generateVideo: vi.fn<CanvasDomainService['generateVideo']>(async ({ clientRequestId, prompt, modelId, ratio, resolution, seconds, firstFrameAssetId, lastFrameAssetId }) => uiOk(
      register('video', clientRequestId, 1, {
        prompt, modelId, ratio, ...(resolution ? { resolution } : {}),
        video: { seconds, ...(firstFrameAssetId ? { firstFrameAssetId } : {}), ...(lastFrameAssetId ? { lastFrameAssetId } : {}) },
      }),
    )),
    stopTurn: vi.fn<CanvasDomainService['stopTurn']>(async ({ turnId }) => uiOk(turns.find((turn) => turn.turnId === turnId)!)),
    checkOutput: vi.fn<CanvasDomainService['checkOutput']>(async ({ turnId }) => uiOk(turns.find((turn) => turn.turnId === turnId)!)),
    cropPicture: vi.fn<CanvasDomainService['cropPicture']>(async () => uiOk(sampleAsset(nextId('asset')))),
    cutoutPicture: vi.fn<CanvasDomainService['cutoutPicture']>(async () => uiOk({ workId: nextId('work') })),
    upscalePicture: vi.fn<CanvasDomainService['upscalePicture']>(async () => uiOk({ workId: nextId('work') })),
    listTemplates: vi.fn<CanvasDomainService['listTemplates']>(async () => uiOk([])),
    useTemplate: vi.fn<CanvasDomainService['useTemplate']>(async () => uiOk(snapshot(addProject('模板')))),
    saveTemplate: vi.fn<CanvasDomainService['saveTemplate']>(async ({ name }) => uiOk({ templateId: nextId('template'), origin: 'mine' as const, title: name })),
    deleteTemplate: vi.fn<CanvasDomainService['deleteTemplate']>(async () => uiOk(null)),
    listPrompts: vi.fn<CanvasDomainService['listPrompts']>(async () => uiOk({ prompts: [] })),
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
    service, projects, deleted, turns, assets, listeners, addProject, snapshot, emit,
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

beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-26T10:00:00') }) })
afterEach(() => { vi.useRealTimers() })

async function settleWork(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1_000)
}

async function open(prepare?: (fake: ReturnType<typeof createFakeCanvas>) => void, capture?: CanvasControllerOptions['capture']) {
  const fake = createFakeCanvas()
  prepare?.(fake)
  const toasts: ToastMessage[] = []
  const controller = createCanvasController({ notify: (message) => toasts.push(message), capture })
  const disconnect = controller.connect(fake.service)
  await settleWork()
  const nodes = () => controller.getState().board!.history.present.nodes
  return { fake, toasts, controller, disconnect, nodes, texts: () => toasts.map(({ text }) => text) }
}

function shown(controller: Awaited<ReturnType<typeof open>>['controller']): (string | undefined)[] {
  const { section, board } = controller.getState()
  return [section, board?.projectId]
}

const draw: BoardGenerateRequest = { prompt: '一杯咖啡', linkedTexts: [], task: 'image', fromIds: [], referenceAssetIds: [], center: { x: 0, y: 0 } }

describe('canvas controller, recovering the model list', () => {
  const missed = uiErr('READ_FAILED', '没有读到能用的模型，请检查网络后再试。')

  it('keeps the chosen model and the draft while retrying an incomplete image list without paying', async () => {
    const { controller, fake } = await open()
    controller.open('image')
    controller.image.setPrompt('下一张的草稿')
    controller.select('image', { ...controller.getState().selections.image, providerId: 'google', amount: 4 })
    const { selections } = controller.getState()
    fake.service.getGenerationOptions.mockResolvedValueOnce(uiOk({ image: [], video: [], imageGroupsIncomplete: true }))
    await controller.checkFolder()
    expect(controller.getState()).toMatchObject({ optionsFailure: 'all', selections })
    await controller.image.submit()
    controller.retryOptions()
    controller.retryOptions()
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(3)
    expect(controller.getState()).toMatchObject({ options: sampleOptions, selections, prompt: '下一张的草稿' })
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.generateImages).not.toHaveBeenCalled()
  })

  it('offers a read-only retry if the group disappears between listing and submitting', async () => {
    const { controller, fake } = await open()
    controller.open('image')
    controller.image.setPrompt('留着我')
    fake.service.generateImages.mockResolvedValueOnce(uiErr('IMAGE_GROUP_UNREAD', '有一组没读到，点一下重试。'))
    await controller.image.submit()
    expect(controller.getState()).toMatchObject({ optionsFailure: 'all', options: { imageGroupsIncomplete: true, image: [] }, prompt: '留着我' })
    controller.retryOptions()
    await settleWork()
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(2)
  })

  it.each([{ amount: 1 }, { amount: 4 }, { ratio: '1:1' }, { ratio: '9:16' }])('keeps the chosen Google model across a missing group, size click %j and reload', async (change) => {
    const options: CanvasGenerationOptions = {
      image: [sampleOptions.image[0], {
        ...sampleOptions.image[1], automaticRatio: false,
        models: [...sampleOptions.image[1].models, { id: 'nano-pro', name: 'Nano Pro', resolutions: ['1K', '2K'], tasks: ['image'] }],
      }],
      video: [],
    }
    const { controller, fake } = await open(({ service }) => service.getGenerationOptions.mockResolvedValue(uiOk(options)))
    controller.open('image')
    controller.image.setPrompt('江边的晚霞')
    const { image } = controller.getState().selections
    controller.select('image', { ...image, providerId: 'google', modelIds: { ...image.modelIds, google: 'nano-pro' }, resolution: '2K' })
    const { selections } = controller.getState()
    fake.service.generateImages.mockResolvedValueOnce(uiErr('IMAGE_GROUP_UNREAD', '有一组没读到，点一下重试。'))
    await controller.image.submit()
    controller.select('image', { ...controller.getState().selections.image, ...change })
    const expected = { ...selections.image, ...change }
    expect(controller.getState().selections).toEqual({ ...selections, image: expected })
    controller.retryOptions()
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[], []])
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(fake.turns).toHaveLength(0)
    expect(controller.getState()).toMatchObject({ prompt: '江边的晚霞', selections: { image: expected } })
    await controller.image.submit()
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(fake.service.generateImages.mock.calls[1][0]).toMatchObject({
      prompt: '江边的晚霞', modelId: 'nano-pro', resolution: '2K', ratio: expected.ratio, count: expected.amount,
    })
  })

  it('can use a verified model on the first partial read and retry without resubmitting', async () => {
    const { controller, fake } = await open(({ service }) => service.getGenerationOptions.mockResolvedValueOnce(uiOk({
      image: [sampleOptions.image[1]], imageGroupsIncomplete: true, video: [],
    })))
    controller.open('image')
    controller.image.setPrompt('一杯茶')
    expect(controller.getState()).toMatchObject({ optionsFailure: 'all', selections: { image: { providerId: 'google', modelIds: { google: 'nano' } } } })
    await controller.image.submit()
    expect(fake.service.generateImages.mock.calls[0][0]).toMatchObject({ modelId: 'nano', prompt: '一杯茶' })
    controller.retryOptions()
    await settleWork()
    expect(controller.getState().selections.image.providerId).toBe('google')
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('never substitutes a different model from the same provider on a partial read, but accepts an explicit switch', async () => {
    const { controller, fake } = await open()
    controller.open('image')
    controller.image.setPrompt('一杯咖啡')
    const { image } = controller.getState().selections
    const provider = sampleOptions.image[0]
    fake.service.getGenerationOptions.mockResolvedValueOnce(uiOk({
      image: [{ ...provider, models: [{ ...provider.models[0], id: 'other' }] }], imageGroupsIncomplete: true, video: [],
    }))
    await controller.checkFolder()
    await controller.image.submit()
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    controller.select('image', { ...controller.getState().selections.image, amount: 2 })
    expect(controller.getState().selections.image).toEqual({ ...image, amount: 2 })
    controller.select('image', { ...controller.getState().selections.image, modelIds: { openai: 'other' } })
    await controller.image.submit()
    expect(fake.service.generateImages.mock.calls[0][0]).toMatchObject({ modelId: 'other', count: 2, prompt: '一杯咖啡' })
  })

  it('prepares legacy models only on Generate, never on reconnect or manual reload, and keeps the draft', async () => {
    const fake = createFakeCanvas()
    const controller = createCanvasController({ notify: vi.fn() })
    const prepare = uiErr('MODEL_UNAVAILABLE', '点「生成」准备模型。')
    const read = fake.service.getGenerationOptions
    read.mockResolvedValueOnce(missed).mockResolvedValueOnce(prepare).mockResolvedValueOnce(prepare)
    controller.setOnline(false)
    controller.connect(fake.service)
    await settleWork()
    controller.open('image')
    controller.image.setPrompt('海上大雾')
    await controller.image.addReference()
    const { references } = controller.getState()
    controller.setOnline(true)
    await settleWork()
    expect(controller.getState().optionsFailure).toBe('prepare')
    controller.retryOptions()
    await settleWork()
    expect(read.mock.calls).toEqual([[], [], []])
    controller.prepareOptions()
    controller.prepareOptions()
    await settleWork()
    expect(read.mock.calls).toEqual([[], [], [], [{ prepareForGeneration: true }]])
    expect(controller.getState()).toMatchObject({ prompt: '海上大雾', references, options: sampleOptions })
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.generateImages).not.toHaveBeenCalled()
  })

  it('never replays a failed explicit preparation if connectivity returns before it settles', async () => {
    const fake = createFakeCanvas()
    const controller = createCanvasController({ notify: vi.fn() })
    const read = fake.service.getGenerationOptions
    read.mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '点「生成」准备模型。'))
    controller.connect(fake.service)
    await settleWork()
    read.mockResolvedValueOnce(missed)
    controller.prepareOptions()
    controller.setOnline(false)
    controller.setOnline(true)
    await settleWork()
    expect(read.mock.calls).toEqual([[], [{ prepareForGeneration: true }], []])
    expect(fake.service.generateImages).not.toHaveBeenCalled()
  })

  it('rereads only the models once when back online and keeps the draft, reference and choices made before the first list arrived', async () => {
    const fake = createFakeCanvas()
    const notify = vi.fn()
    const controller = createCanvasController({ notify })
    controller.setOnline(false)
    fake.service.getGenerationOptions.mockResolvedValueOnce(missed)
    controller.connect(fake.service)
    await settleWork()
    controller.open('image')
    controller.image.setPrompt('雨后山林')
    await controller.image.addReference()
    controller.select('image', { ...controller.getState().selections.image, ratio: '9:16', amount: 2 })
    const { references } = controller.getState()
    expect(references).toHaveLength(1)
    expect(controller.getState().optionsFailure).toBe('all')
    expect(notify).not.toHaveBeenCalled()
    controller.setOnline(true)
    controller.setOnline(true)
    await settleWork()
    controller.setOnline(false)
    controller.setOnline(true)
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(2)
    expect(fake.service.getOverview).toHaveBeenCalledTimes(1)
    expect(fake.service.listTurns).toHaveBeenCalledTimes(1)
    expect(controller.getState()).toMatchObject({
      section: 'image', prompt: '雨后山林', references, options: sampleOptions, readingOptions: false,
      selections: { image: { providerId: 'openai', modelIds: { openai: 'gpt-image-2' }, ratio: '9:16', amount: 2 } },
    })
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.turns).toEqual([])
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    expect(fake.service.editImage).not.toHaveBeenCalled()
    expect(fake.service.generateKit).not.toHaveBeenCalled()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
  })

  it('can still retry by hand after a failed automatic read, without replaying earlier work or losing a known model', async () => {
    const { controller, fake } = await open()
    controller.open('image')
    controller.image.setPrompt('已提交一次')
    await controller.image.submit()
    controller.image.setPrompt('下一张的草稿')
    controller.select('image', { ...controller.getState().selections.image, providerId: 'google', amount: 4 })
    const { selections } = controller.getState()
    controller.setOnline(false)
    fake.service.getGenerationOptions.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(missed)
    await controller.checkFolder()
    controller.setOnline(true)
    await settleWork()
    controller.setOnline(true)
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(3)
    expect(controller.getState()).toMatchObject({ optionsFailure: 'all', options: sampleOptions, selections })
    controller.retryOptions()
    controller.retryOptions()
    expect(controller.getState().readingOptions).toBe(true)
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(4)
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(controller.getState()).toMatchObject({ selections, prompt: '下一张的草稿', readingOptions: false })
    expect(fake.service.generateImages).toHaveBeenCalledTimes(1)
    expect(fake.turns).toHaveLength(1)
  })

  it('remembers a reconnect during a pending read only if that read fails', async () => {
    for (const success of [false, true]) {
      let answer!: () => void
      const { controller, fake } = await open(({ service }) => {
        service.getGenerationOptions.mockImplementationOnce(() => new Promise((resolve) => {
          answer = () => resolve(success ? uiOk(sampleOptions) : missed)
        }))
      })
      controller.setOnline(false)
      controller.setOnline(true)
      controller.setOnline(true)
      expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(1)
      answer()
      await settleWork()
      expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(success ? 1 : 2)
      expect(controller.getState()).toMatchObject({ readingOptions: false, options: sampleOptions })
      expect(controller.getState().optionsFailure).toBeUndefined()
    }
  })

  it('does not turn a real empty list into a network problem', async () => {
    const { controller, fake } = await open(({ service }) => {
      service.getGenerationOptions.mockResolvedValue(uiOk({ image: [], video: [], videoUnavailable: '当前账号没有能用的视频模型。' }))
    })
    controller.setOnline(false)
    controller.setOnline(true)
    await settleWork()
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(1)
  })

  it.each(['image', 'edit', 'kit', 'board'] as const)('shares the first model read and retries when returning to %s', async (section) => {
    const { controller, fake } = await open(({ service }) => {
      service.getGenerationOptions.mockResolvedValueOnce(missed)
    })
    controller.open(section)
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledOnce()
    controller.open('all')
    controller.open(section)
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[], []])
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.turns).toEqual([])
  })

  it.each(['all', 'recent', 'new'] as const)('recovers missing image models when entering a board again via %s', async (entry) => {
    const { controller, fake } = await open(({ service, addProject }) => {
      addProject('海报')
      addProject('封面')
      service.getGenerationOptions.mockResolvedValueOnce(missed)
    })
    const [first, second] = controller.getState().projects
    controller.board.open(first.projectId)
    await settleWork()
    expect(shown(controller)).toEqual(['board', first.projectId])
    expect(controller.getState().optionsFailure).toBe('all')
    controller.board.setPrompt('保留这段草稿')

    if (entry !== 'recent') controller.open('all')
    expect(fake.service.getGenerationOptions).toHaveBeenCalledOnce()
    const target = entry === 'recent' ? second : first
    if (entry === 'new') controller.board.create()
    else controller.board.open(target.projectId)
    await settleWork()
    expect(shown(controller)).toEqual(['board', entry === 'new' ? undefined : target.projectId])
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[], []])
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(controller.getState().options).toEqual(sampleOptions)

    controller.board.open(first.projectId)
    await settleWork()
    expect(controller.getState().board?.prompt).toBe('保留这段草稿')
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(2)
    expect(fake.turns).toEqual([])
  })

  it('shares the initial model read with a new board and coalesces retries across board entries', async () => {
    const { controller, fake } = await open(({ service }) => {
      service.getGenerationOptions.mockResolvedValueOnce(missed)
    })
    controller.board.create()
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledOnce()
    controller.setOnline(false)
    controller.board.open(fake.addProject('离线打开'))
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledOnce()
    fake.service.getGenerationOptions.mockResolvedValueOnce(missed)
    controller.setOnline(true)
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(2)
    controller.open('all')
    controller.board.create()
    controller.open('board')
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[], [], []])
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.turns).toEqual([])
  })

  it('keeps a successful initial model read across saved and new boards', async () => {
    const { controller, fake } = await open()
    controller.board.open(fake.addProject('封面'))
    await settleWork()
    controller.open('all')
    controller.board.create()
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[]])
    expect(controller.getState().options).toEqual(sampleOptions)
  })

  it('reads the models once on returning to painting after a failed reconnect and keeps the draft', async () => {
    const { fake, controller } = await open(({ service }) => {
      service.getGenerationOptions.mockResolvedValueOnce(missed).mockResolvedValueOnce(missed)
    })
    controller.setOnline(false)
    controller.open('image')
    controller.image.setPrompt('湖边')
    expect(fake.service.getGenerationOptions).toHaveBeenCalledOnce()
    controller.setOnline(true)
    await settleWork()
    expect(controller.getState().optionsFailure).toBe('all')
    controller.open('image')
    controller.open('image')
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[], [], []])
    expect(controller.getState()).toMatchObject({ options: sampleOptions, prompt: '湖边' })
    expect(fake.service.generateImages).not.toHaveBeenCalled()
  })

  it.each(['当前账号没有能用的视频模型。', '当前账号暂时不能生成视频。'])('does not ask again when returning to a restricted video page (%s)', async (videoUnavailable) => {
    const { controller, fake } = await open(({ service }) => {
      service.getGenerationOptions.mockResolvedValue(uiOk({ ...sampleOptions, videoUnavailable }))
    })
    controller.open('video')
    controller.open('image')
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledOnce()
  })

  it('never automatically rereads a model list that needs explicit preparation, including a reconnect during the read', async () => {
    const fake = createFakeCanvas()
    const controller = createCanvasController({ notify: vi.fn() })
    const prepare = uiErr('MODEL_UNAVAILABLE', '点「生成」准备模型。')
    fake.service.getGenerationOptions.mockResolvedValue(prepare)
    controller.connect(fake.service)
    await settleWork()
    expect(controller.getState().optionsFailure).toBe('prepare')
    controller.setOnline(false)
    controller.setOnline(true)
    controller.open('image')
    controller.open('video')
    controller.board.open(fake.addProject('旧画布'))
    await settleWork()
    controller.board.create()
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[]])
    controller.retryOptions()
    controller.setOnline(false)
    controller.setOnline(true)
    await settleWork()
    expect(fake.service.getGenerationOptions.mock.calls).toEqual([[], []])
    expect(controller.getState().optionsFailure).toBe('prepare')
  })

  it('does not reread for a signed-out session or let its delayed overview trigger another request on the next connection', async () => {
    const { controller, fake, disconnect } = await open(({ service }) => {
      service.getGenerationOptions.mockResolvedValueOnce(missed)
    })
    let answer!: () => void
    const overview = await fake.service.getOverview()
    fake.service.getOverview.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(overview) }))
    const checking = controller.checkFolder()
    controller.setOnline(false)
    disconnect()
    controller.setOnline(true)
    controller.retryOptions()
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(1)
    const next = createFakeCanvas()
    controller.connect(next.service)
    await settleWork()
    answer()
    await checking
    expect(next.service.getGenerationOptions).toHaveBeenCalledTimes(1)
    expect(controller.getState().optionsFailure).toBeUndefined()
  })

  it('ignores a previous connection even when the old model request is still pending and the service object is reused', async () => {
    let answer!: () => void
    const { controller, fake, disconnect } = await open(({ service }) => {
      service.getGenerationOptions.mockImplementationOnce(() => new Promise((resolve) => {
        answer = () => resolve(uiOk({ image: [], video: [] }))
      }))
    })
    controller.setOnline(false)
    disconnect()
    controller.setOnline(true)
    await settleWork()
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(1)
    controller.connect(fake.service)
    await settleWork()
    expect(controller.getState()).toMatchObject({ readingOptions: false, options: sampleOptions })
    answer()
    await settleWork()
    expect(controller.getState()).toMatchObject({ readingOptions: false, options: sampleOptions })
    expect(fake.service.getGenerationOptions).toHaveBeenCalledTimes(2)
  })
})

describe('canvas controller, creating copies and templates once', () => {
  it('guards the initial save and both template entry points, then allows retry after cancellation or failure', async () => {
    const { controller, fake, texts } = await open()
    controller.board.create()
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'a', { x: 0, y: 0 })], []) }))
    const key = controller.getState().board!.key
    fake.service.duplicateProject.mockResolvedValueOnce(uiErr('CANCELLED', '已取消'))
    fake.service.saveTemplate.mockResolvedValueOnce(uiErr('WRITE_FAILED', '没有存上'))
    const copying = controller.board.duplicate()
    const saving = controller.board.saveTemplate()
    expect(controller.getState().duplicatingBoards.has(key)).toBe(true)
    expect(controller.getState().savingTemplates.has(key)).toBe(true)
    controller.open('templates')
    await Promise.all([copying, controller.board.duplicate(), saving, controller.templates.saveCurrent()])
    expect(fake.service.duplicateProject).toHaveBeenCalledTimes(1)
    expect(fake.service.saveTemplate).toHaveBeenCalledTimes(1)
    expect(texts()).toEqual(['没有存上'])
    expect(controller.getState().duplicatingBoards.has(key)).toBe(false)
    expect(controller.getState().savingTemplates.has(key)).toBe(false)
    await controller.templates.saveCurrent()
    await controller.board.duplicate()
    expect(fake.service.duplicateProject).toHaveBeenCalledTimes(2)
    expect(fake.service.saveTemplate).toHaveBeenCalledTimes(2)
    expect(texts()).toEqual(['没有存上', '已保存为模板'])
  })

  it('guards a template by id and lets another template open while the first one is waiting', async () => {
    const { controller, fake } = await open()
    controller.open('templates')
    let release!: () => void
    const first = fake.service.useTemplate.getMockImplementation()!
    fake.service.useTemplate.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { release = resolve })
      return first(input)
    })
    const pending = controller.templates.use('first')
    await controller.templates.use('first')
    await controller.templates.use('second')
    expect(fake.service.useTemplate.mock.calls).toEqual([[{ templateId: 'first' }], [{ templateId: 'second' }]])
    expect([...controller.getState().usingTemplates]).toEqual(['first'])
    const opened = shown(controller)
    release()
    await pending
    expect(shown(controller)).toEqual(opened)
    expect(controller.getState().usingTemplates.size).toBe(0)
    await controller.templates.use('first')
    expect(fake.service.useTemplate).toHaveBeenCalledTimes(3)
  })

  it('never finishes an old board action through a replacement connection', async () => {
    const { controller, fake, disconnect } = await open()
    controller.board.open(fake.addProject('旧画布'))
    await settleWork()
    const pending = controller.board.duplicate()
    const replacement = createFakeCanvas()
    disconnect()
    controller.connect(replacement.service)
    await pending
    expect(replacement.service.duplicateProject).not.toHaveBeenCalled()
    expect(controller.getState().duplicatingBoards.size).toBe(0)
  })

  it('does not release the new connection’s template when the old answer arrives', async () => {
    const { controller, disconnect, texts } = await open()
    controller.open('templates')
    const previous = controller.templates.use('poster')
    disconnect()
    const next = createFakeCanvas()
    let release!: () => void
    next.service.useTemplate.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve })
      return uiErr('CANCELLED', '已取消')
    })
    controller.connect(next.service)
    const pending = controller.templates.use('poster')
    await previous
    expect(controller.getState().section).toBe('templates')
    expect(controller.getState().usingTemplates.has('poster')).toBe(true)
    await controller.templates.use('poster')
    expect(next.service.useTemplate).toHaveBeenCalledTimes(1)
    release()
    await pending
    expect(texts()).toEqual([])
    await controller.templates.use('poster')
    expect(next.service.useTemplate).toHaveBeenCalledTimes(2)
    expect(controller.getState().section).toBe('board')
  })
})

describe('canvas controller, boards that could not be stored', () => {
  const full = () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。')
  const noFolder = () => uiErr('FOLDER_NOT_READY', '素材文件夹还不能用')

  function write(controller: Awaited<ReturnType<typeof open>>['controller'], id: string): void {
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 }, { text: id })], []) }))
  }

  it('explains the failed save before renaming and keeps the edits for a retry', async () => {
    const { fake, controller, texts } = await open()
    const projectId = fake.addProject('原名')
    controller.board.open(projectId)
    await settleWork()
    write(controller, 'note')
    const reason = '画布没有存上，备份正被占用，请关闭使用它的程序后重试。'
    fake.service.saveProject.mockResolvedValueOnce(uiErr('WRITE_FAILED', reason))
    await controller.board.rename('海报')
    expect(texts()).toEqual(['名字没有改。' + reason])
    expect(fake.service.renameProject).not.toHaveBeenCalled()
    expect(controller.getState().board).toMatchObject({ name: '原名', saveProblem: 'failed' })
    expect(controller.countUnsaved()).toBe(1)
    await controller.board.rename('海报')
    expect(fake.service.renameProject).toHaveBeenCalledOnce()
    expect(fake.snapshot(projectId)).toMatchObject({ name: '海报', document: { nodes: [{ id: 'note' }] } })
    expect(controller.countUnsaved()).toBe(0)
  })

  it('keeps every one of them at hand, however many there are, until each is stored', async () => {
    const { fake, controller, texts, nodes } = await open()
    fake.service.createProject.mockImplementation(async () => full())
    for (let index = 0; index < 15; index += 1) {
      controller.board.create()
      write(controller, `note-${index}`)
      await settleWork()
    }
    expect(controller.countUnsaved()).toBe(15)
    const [first] = controller.getState().unsaved
    expect(controller.getState().unsaved).toHaveLength(15)
    controller.board.open(first.key)
    expect(nodes().map(({ id }) => id)).toEqual(['note-0'])
    await controller.board.retrySave()
    expect(texts().at(-1)).toBe('没有存上，请看看硬盘空间，再试一次。')

    fake.service.createProject.mockImplementation(async ({ name = '画布' }) => uiOk(fake.snapshot(fake.addProject(name))))
    await controller.saveAll()
    expect(controller.countUnsaved()).toBe(0)
    expect(controller.getState().unsaved).toEqual([])
    expect([...fake.projects.values()].map(({ document }) => document.nodes[0]?.id).sort()).toEqual(Array.from({ length: 15 }, (_, index) => `note-${index}`).sort())
  })

  it('tells new boards that have no file yet apart by number, and still lets the disk name them', async () => {
    const { fake, controller } = await open()
    const create = fake.service.createProject.getMockImplementation()!
    fake.service.createProject.mockImplementation(async () => full())
    for (const id of ['first', 'second', 'third']) {
      // 空着就换掉的不占号。
      controller.board.create()
      controller.board.create()
      write(controller, id)
      await settleWork()
    }
    expect(controller.getState().board!.name).toBe('新画布 3')
    expect(controller.getState().unsaved.map(({ name }) => name)).toEqual(['新画布', '新画布 2', '新画布 3'])
    fake.service.createProject.mockClear()
    fake.service.createProject.mockImplementation(create)
    await controller.saveAll()
    expect(fake.service.createProject.mock.calls).toEqual([[{}], [{}], [{}]])
    controller.board.create()
    expect(controller.getState().board!.name).toBe('新画布')
  })

  it('counts a change as unsaved until it is on the disk, and never an empty new board', async () => {
    const { fake, controller } = await open()
    controller.board.create()
    expect(controller.countUnsaved()).toBe(0)
    let finish = () => undefined as void
    const save = fake.service.saveProject.getMockImplementation()!
    fake.service.saveProject.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { finish = resolve })
      return save(input)
    })
    write(controller, 'note')
    expect(controller.countUnsaved()).toBe(1)
    await settleWork()
    expect(fake.service.saveProject).toHaveBeenCalledOnce()
    expect(controller.countUnsaved()).toBe(1)
    finish()
    await settleWork()
    expect(controller.countUnsaved()).toBe(0)
  })

  it('asks for a folder first, and opens as usual once there is one', async () => {
    const fake = createFakeCanvas()
    const overview = fake.service.getOverview.getMockImplementation()!
    let folderReady = false
    fake.service.getOverview.mockImplementation(async () => {
      const result = await overview()
      return result.ok ? uiOk({ ...result.data, folderReady }) : result
    })
    const notify = vi.fn()
    const controller = createCanvasController({ notify })
    controller.connect(fake.service)
    await settleWork()
    expect(needsFolder(controller.getState())).toBe(true)
    controller.open('image')
    expect(needsFolder(controller.getState())).toBe(true)
    // 没有地方存的时候，列表读了也是报错，不去读。
    expect(fake.service.listProjects).not.toHaveBeenCalled()
    folderReady = true
    await controller.checkFolder()
    expect(needsFolder(controller.getState())).toBe(false)
    expect(fake.service.listProjects).toHaveBeenCalled()
  })

  it('keeps showing a board that is being drawn when the folder goes away, but starts nothing new', async () => {
    const { fake, controller } = await open()
    controller.board.create()
    write(controller, 'note')
    await settleWork()
    fake.service.saveProject.mockImplementation(async () => noFolder())
    write(controller, 'later')
    await settleWork()
    expect(needsFolder(controller.getState())).toBe(false)
    await controller.board.retrySave()
    expect(needsFolder(controller.getState())).toBe(true)
    controller.open('board')
    expect(needsFolder(controller.getState())).toBe(false)
    controller.open('all')
    expect(needsFolder(controller.getState())).toBe(true)
    controller.board.create()
    expect(needsFolder(controller.getState())).toBe(true)
  })

  it('stores a board under its own name in the new folder when the old one is gone for good', async () => {
    const { fake, controller, nodes } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    fake.projects.delete(projectId)
    const save = fake.service.saveProject.getMockImplementation()!
    fake.service.saveProject.mockImplementation(async (input) => fake.projects.has(input.projectId) ? save(input) : uiErr('NOT_FOUND', '没有找到这个画布，可能已经删掉了。'))
    write(controller, 'note')
    await settleWork()
    expect([...fake.projects.values()].map(({ name, document }) => [name, document.nodes.length])).toEqual([['海报', 1]])
    expect(controller.countUnsaved()).toBe(0)
    expect(nodes()).toHaveLength(1)
    // 以后都存到新的那一份。
    write(controller, 'more')
    await settleWork()
    expect(fake.service.createProject).toHaveBeenCalledOnce()
    expect([...fake.projects.values()][0].document.nodes).toHaveLength(2)
  })
})

describe('canvas controller, an older copy of the same board in the folder that was found again', () => {
  /** 手上画了四格，硬盘上换成了以前备份的那一份，只有一格。 */
  async function openConflict() {
    const opened = await open()
    const { fake, controller } = opened
    const draw = async (id: string) => {
      controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 }, { text: id })], []) }))
      await settleWork()
    }
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    await draw('a')
    const backup = structuredClone(fake.projects.get(projectId)!)
    await draw('b')
    await draw('c')
    const latest = fake.projects.get(projectId)!
    fake.projects.set(projectId, backup)
    await draw('d')
    expect(controller.getState().board!.saveProblem).toBe('changed-elsewhere')
    return { ...opened, projectId, backup, latest, draw }
  }
  const idsOf = (document: CanvasBoardDocument) => document.nodes.map(({ id }) => id)

  it.each([
    ['its entry on the left', async (controller: Awaited<ReturnType<typeof open>>['controller']) => {
      const [{ projectId, key }] = controller.getState().unsaved
      controller.open('all')
      controller.board.open(projectId ?? key)
      await settleWork()
    }],
    ['the words next to its title', async (controller: Awaited<ReturnType<typeof open>>['controller']) => controller.board.retrySave()],
    ['make a copy', async (controller: Awaited<ReturnType<typeof open>>['controller']) => controller.board.duplicate()],
  ])('keeps what is at hand as a board of its own after a click on %s', async (_name, click) => {
    const { fake, controller, nodes, texts, projectId, backup, draw } = await openConflict()
    await click(controller)
    await settleWork()
    expect(nodes().map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd'])
    expect(controller.getState()).toMatchObject({ section: 'board', board: { name: '海报（刚才画的）' }, unsaved: [] })
    expect(controller.getState().board!.saveProblem).toBeUndefined()
    // 盘上那一份一个字没动，另外多了一张。
    expect(fake.projects.get(projectId)).toEqual(backup)
    expect([...fake.projects.values()].map(({ name, document }) => [name, idsOf(document)])).toEqual([['海报', ['a']], ['海报（刚才画的）', ['a', 'b', 'c', 'd']]])
    expect(controller.getState().projects.map(({ name }) => name)).toEqual(['海报', '海报（刚才画的）'])
    expect(texts()).toEqual(['刚才画的已另存为「海报（刚才画的）」，原来的「海报」也还在。'])
    // 以后都存到新的那一张，原来那张还能照样打开。
    await draw('e')
    expect(idsOf(fake.projects.get(controller.getState().board!.projectId!)!.document)).toEqual(['a', 'b', 'c', 'd', 'e'])
    controller.board.open(projectId)
    await settleWork()
    expect(nodes().map(({ id }) => id)).toEqual(['a'])
    expect(fake.projects.get(projectId)).toEqual(backup)
  })

  it('leaves both alone and says why when it cannot be stored, and stores it later', async () => {
    const { fake, controller, nodes, texts, projectId, backup } = await openConflict()
    const create = fake.service.createProject.getMockImplementation()!
    fake.service.createProject.mockImplementation(async () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。'))
    for (const click of [() => controller.board.open(projectId), () => void controller.board.retrySave(), () => void controller.board.duplicate(), () => void controller.board.remove()]) {
      click()
      await settleWork()
      expect(nodes().map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd'])
      expect(controller.countUnsaved()).toBe(1)
      expect(controller.getState().board!.saveProblem).toBe('changed-elsewhere')
      expect([...fake.projects]).toEqual([[projectId, backup]])
      expect(texts().at(-1)).toBe('两份都还在，还没另存成。没有存上，请看看硬盘空间，再试一次。')
    }
    expect(fake.service.deleteProject).not.toHaveBeenCalled()
    fake.service.createProject.mockImplementation(create)
    await controller.board.retrySave()
    expect(controller.countUnsaved()).toBe(0)
    expect([...fake.projects.values()].map(({ document }) => document.nodes.length)).toEqual([1, 4])
  })

  it('just stores it when the right folder is back by then', async () => {
    const { fake, controller, projectId, texts, latest } = await openConflict()
    fake.projects.set(projectId, latest)
    await controller.board.retrySave()
    expect([...fake.projects.values()].map(({ name, document }) => [name, document.nodes.length])).toEqual([['海报', 4]])
    expect(texts()).toEqual([])
  })

  it('deletes only what is at hand, and undo brings back all of it', async () => {
    const { fake, controller, toasts, projectId, backup } = await openConflict()
    await controller.board.remove()
    await settleWork()
    expect(controller.getState().projects.map(({ name }) => name)).toEqual(['海报'])
    expect(fake.projects.get(projectId)).toEqual(backup)
    expect(toasts.at(-1)).toMatchObject({ text: '刚才画的已删除，文件夹里原来的「海报」还在', actionLabel: '撤销' })
    toasts.at(-1)!.onAction!()
    await settleWork()
    expect(controller.getState().projects.map(({ name, nodeCount }) => [name, nodeCount])).toEqual([['海报', 1], ['海报（刚才画的）', 4]])
  })

  it('is never deleted while its new file is still empty, however often delete is pressed', async () => {
    const { fake, controller, toasts, texts, nodes, projectId, backup } = await openConflict()
    const save = fake.service.saveProject.getMockImplementation()!
    fake.service.saveProject.mockImplementation(async (input) => input.projectId === projectId ? save(input) : uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。'))
    for (let press = 0; press < 3; press += 1) {
      await controller.board.remove()
      await settleWork()
    }
    expect(fake.service.deleteProject).not.toHaveBeenCalled()
    expect(controller.getState()).toMatchObject({ section: 'board', unsaved: [{ name: '海报（刚才画的）' }] })
    expect(nodes().map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd'])
    expect(texts()).toEqual(Array.from({ length: 3 }, () => '没有存上，请看看硬盘空间，再试一次。'))
    // 有地方了再删，撤销拿回来的是手上那四格。
    fake.service.saveProject.mockImplementation(save)
    await controller.board.remove()
    expect(fake.projects.get(projectId)).toEqual(backup)
    toasts.at(-1)!.onAction!()
    await settleWork()
    expect(controller.getState().section).toBe('board')
    expect(nodes().map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd'])
    expect(controller.countUnsaved()).toBe(0)
  })

  it('points at the words next to the title when something else needs it stored first', async () => {
    const { fake, controller, texts, nodes } = await openConflict()
    await controller.board.generate(draw)
    await controller.board.saveTemplate()
    expect(texts()).toEqual(['文件夹里有另一份，先点标题旁边的“点此另存这份”，再生成。', '文件夹里有另一份，先点标题旁边的“点此另存这份”，再保存为模板。'])
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    expect(fake.service.saveTemplate).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(4)
  })

  it('gives every one of them a name of its own', async () => {
    const { fake, controller, projectId, draw } = await openConflict()
    fake.addProject('海报（刚才画的）')
    await controller.checkFolder()
    await controller.board.retrySave()
    expect(controller.getState().board!.name).toBe('海报（刚才画的 2）')
    const again = controller.getState().board!.projectId!
    fake.projects.set(again, { ...fake.projects.get(again)!, document: { nodes: [], edges: [] } })
    await draw('e')
    await controller.board.retrySave()
    expect(controller.getState().board!.name).toBe('海报（刚才画的 3）')
    expect(fake.projects.get(projectId)!.name).toBe('海报')
  })

  it('still receives the pictures that were being made before it got a file of its own', async () => {
    const { fake, controller, nodes, projectId, latest } = await openConflict()
    const { document } = fake.projects.get(projectId)!
    // 先把硬盘上的换回能存的，登记好一轮，再换成旧的那一份。
    fake.projects.set(projectId, latest)
    await controller.board.generate(draw)
    await settleWork()
    const [turn] = fake.turns
    fake.projects.set(projectId, { ...fake.projects.get(projectId)!, document })
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'later', { x: 0, y: 0 })], []) }))
    await settleWork()
    await controller.board.retrySave()
    expect(controller.getState().board!.projectId).not.toBe(projectId)
    fake.settle(turn.turnId, { status: 'unconfirmed' })
    const waiting = nodes().find(({ state }) => state === 'unconfirmed')!
    await controller.board.checkNode(waiting.id)
    // 记录跟着抄过去了，查、重做都认新的这一张。
    const apart = controller.getState().board!.projectId!
    expect(fake.service.createProject).toHaveBeenCalledWith({ name: '海报（刚才画的）', turnsFrom: projectId })
    expect(fake.service.checkOutput).toHaveBeenCalledWith(expect.objectContaining({ turnId: turn.turnId, projectId: apart }))
    fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.board.retryNode(waiting.id)
    expect(fake.service.generateImages.mock.lastCall![0]).toMatchObject({ projectId: apart, retryOutputId: turn.outputs[0].outputId })
    controller.answerUnresolved(false)
    fake.settle(turn.turnId, { status: 'done', assetId: 'asset-late' })
    expect(nodes().map(({ assetId }) => assetId)).toContain('asset-late')
  })

  it('does not leave a picture turning when its record did not come along', async () => {
    const { fake, controller, nodes } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    await controller.board.generate(draw)
    await settleWork()
    expect(nodes()).toEqual([expect.objectContaining({ state: 'running' })])
    const [{ turnId }] = fake.turns
    fake.turns.length = 0
    // 接口断过一次再接上：登记过的那一轮读不到了，不知道扣没扣。
    fake.service.getOverview.mockClear()
    await controller.checkFolder()
    await settleWork()
    expect(nodes()).toEqual([expect.objectContaining({ state: 'unconfirmed' })])
    // 其实还在做的，做好了照样收。
    fake.emit({ type: 'turn-changed', sessionRevision: 1, turn: { turnId, place: 'board', projectId, createdAt: '2026-12-26T02:00:00.000Z', prompt: '', modelId: 'gpt-image-2', modelName: 'GPT Image 2', referenceAssetIds: [], outputs: [{ outputId: nodes()[0].operationId!, status: 'done', assetId: 'late' }] } })
    expect(nodes()).toEqual([expect.objectContaining({ state: undefined, assetId: 'late' })])
  })
})

describe('canvas controller, an answer that got lost on the way', () => {
  it.each([['came back as nothing', async () => { throw new Error('窗口正在关') }], ['came back as a failure', async () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。')]])('goes on storing the same board when the file was written but the answer %s', async (_name, answer) => {
    const { fake, controller, texts } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    const add = async (id: string) => {
      controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 })], []) }))
      await settleWork()
    }
    const save = fake.service.saveProject.getMockImplementation()!
    fake.service.saveProject.mockImplementationOnce(async (input) => {
      await save(input)
      return answer()
    })
    await add('a')
    expect(controller.getState().board!.saveProblem).toBe('failed')
    await add('b')
    expect(controller.getState()).toMatchObject({ unsaved: [], board: { projectId, saveProblem: undefined } })
    expect([...fake.projects.values()].map(({ name, document }) => [name, document.nodes.length])).toEqual([['海报', 2]])
    expect(texts()).toEqual([])
  })

  it('says why a board that cannot be stored does not become a template', async () => {
    const { fake, controller, texts } = await open()
    controller.board.open(fake.addProject('海报'))
    await settleWork()
    fake.service.saveProject.mockImplementation(async () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。'))
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'a', { x: 0, y: 0 })], []) }))
    await controller.board.saveTemplate()
    expect(texts()).toEqual(['没有存上，请看看硬盘空间，再试一次。'])
  })
})

describe('canvas controller, stored boards when the folder changes', () => {
  /** 两张都画好、都存好了，手上开着第二张。 */
  async function openStored() {
    const opened = await open()
    const { fake, controller } = opened
    const save = fake.service.saveProject.getMockImplementation()!
    fake.service.saveProject.mockImplementation(async (input) => fake.projects.has(input.projectId) ? save(input) : uiErr('NOT_FOUND', '没有找到这个画布，可能已经删掉了。'))
    const ids = []
    for (const name of ['海报', '菜单']) {
      const projectId = fake.addProject(name)
      ids.push(projectId)
      controller.board.open(projectId)
      await settleWork()
      controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', name, { x: 0, y: 0 }, { text: name })], []) }))
      await settleWork()
    }
    expect(controller.countUnsaved()).toBe(0)
    fake.service.saveProject.mockClear()
    return { ...opened, ids }
  }
  const stored = (projects: ReturnType<typeof createFakeCanvas>['projects']) => [...projects.values()].map(({ name, document }) => [name, document.nodes.map(({ text }) => text)])

  it('are written into an empty folder right away, once', async () => {
    const { fake, controller, nodes } = await openStored()
    fake.projects.clear()
    await controller.checkFolder()
    await settleWork()
    expect(stored(fake.projects)).toEqual([['海报', ['海报']], ['菜单', ['菜单']]])
    expect(controller.getState().projects).toHaveLength(2)
    expect(nodes()).toHaveLength(1)
    expect(controller.countUnsaved()).toBe(0)
    await controller.checkFolder()
    await settleWork()
    expect(fake.projects.size).toBe(2)
  })

  it('count as unsaved when the folder has no room for them', async () => {
    const { fake, controller } = await openStored()
    fake.projects.clear()
    fake.service.createProject.mockImplementation(async () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。'))
    await controller.checkFolder()
    expect(controller.countUnsaved()).toBe(2)
    expect(controller.getState().unsaved.map(({ name, saveProblem }) => [name, saveProblem])).toEqual([['海报', 'failed'], ['菜单', 'failed']])
  })

  it('count as unsaved when the folder has another copy, which is left alone', async () => {
    const { fake, controller, ids: [first, second] } = await openStored()
    const backup = { ...fake.projects.get(second)!, document: { nodes: [], edges: [] } }
    fake.projects.set(second, backup)
    await controller.checkFolder()
    await settleWork()
    expect(controller.getState().unsaved.map(({ projectId, saveProblem }) => [projectId, saveProblem])).toEqual([[second, 'changed-elsewhere']])
    expect(fake.projects.get(second)).toBe(backup)
    expect(fake.projects.get(first)!.document.nodes).toHaveLength(1)
    await controller.board.retrySave()
    expect(stored(fake.projects)).toEqual([['海报', ['海报']], ['菜单', []], ['菜单（刚才画的）', ['菜单']]])
    expect(controller.countUnsaved()).toBe(0)
  })

  it('are not written over another copy when something new was drawn in between', async () => {
    const { fake, controller, ids: [, second] } = await openStored()
    const backup = { ...fake.projects.get(second)!, document: { nodes: [], edges: [] } }
    fake.projects.set(second, backup)
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'later', { x: 0, y: 0 })], []) }))
    await controller.checkFolder()
    // 到了自动存的时候也不盖。
    await settleWork()
    await controller.saveAll()
    expect(fake.projects.get(second)).toBe(backup)
    expect(controller.getState().board!.saveProblem).toBe('changed-elsewhere')
  })

  it('do not mistake their own half-written new file for another copy', async () => {
    const { fake, controller } = await openStored()
    fake.projects.clear()
    const save = fake.service.saveProject.getMockImplementation()!
    fake.service.saveProject.mockImplementation(async (input) => fake.projects.has(input.projectId) ? uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。') : save(input))
    await controller.checkFolder()
    expect(controller.getState().unsaved.map(({ saveProblem }) => saveProblem)).toEqual(['failed', 'failed'])
    fake.service.saveProject.mockImplementation(save)
    await controller.checkFolder()
    expect(controller.countUnsaved()).toBe(0)
    expect(stored(fake.projects)).toEqual([['海报', ['海报']], ['菜单', ['菜单']]])
  })

  it('are left as they are when it is still the same folder, or it cannot be read for a moment', async () => {
    const { fake, controller, ids } = await openStored()
    // 只是改过名字，内容还是手上这一份。
    fake.projects.set(ids[0], { ...fake.projects.get(ids[0])!, name: '改过名字' })
    await controller.checkFolder()
    fake.service.openProject.mockImplementation(async () => uiErr('READ_FAILED', '没有读出来，请稍后再试。'))
    await controller.checkFolder()
    await settleWork()
    expect(fake.service.saveProject).not.toHaveBeenCalled()
    expect(fake.service.createProject).not.toHaveBeenCalled()
    expect(controller.countUnsaved()).toBe(0)
  })
})

describe('canvas controller, another copy the page was never told about', () => {
  const text = (id: string) => createNode('text', id, { x: 0, y: 0 }, { text: id })
  const add = (controller: Awaited<ReturnType<typeof open>>['controller'], id: string) => controller.board.update((history) => ({ ...history, present: addNodes(history.present, [text(id)], []) }))

  /** 画布存过一次；备份的文件夹里同一张画的是别的。`swap` 是换到备份的文件夹。 */
  async function openWithBackup() {
    const opened = await open()
    const { fake, controller } = opened
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    add(controller, 'a')
    await settleWork()
    const backup = { ...fake.projects.get(projectId)!, document: savedDocument({ nodes: [text('备份里画的')], edges: [] }) }
    const { openProject, saveProject } = fake.service
    const [read, save] = [openProject.getMockImplementation()!, saveProject.getMockImplementation()!]
    const gone = async () => uiErr('FOLDER_NOT_READY', '素材文件夹还不能用')
    function swap(): void {
      fake.projects.set(projectId, backup)
      openProject.mockImplementation(read)
      saveProject.mockImplementation(save)
    }
    /** 盘拔了又画一笔：没存上，手上比盘上多一格。 */
    async function drawWithoutDisk(): Promise<void> {
      openProject.mockImplementation(gone)
      saveProject.mockImplementation(gone)
      add(controller, 'b')
      await settleWork()
      expect(controller.countUnsaved()).toBe(1)
    }
    async function expectBothKept(): Promise<void> {
      expect(fake.projects.get(projectId)).toBe(backup)
      expect(controller.getState().board).toMatchObject({ projectId, saveProblem: 'changed-elsewhere' })
      expect(controller.countUnsaved()).toBe(1)
      await controller.board.retrySave()
      expect(fake.projects.get(projectId)).toBe(backup)
      expect([...fake.projects.values()].map(({ name, document }) => [name, document.nodes.map(({ id }) => id)])).toEqual([['海报', ['备份里画的']], ['海报（刚才画的）', ['a', 'b']]])
      expect(controller.countUnsaved()).toBe(0)
    }
    return { ...opened, projectId, backup, swap, drawWithoutDisk, expectBothKept }
  }

  it('is not written over when the customer comes back to the canvas', async () => {
    const { fake, controller, disconnect, swap, drawWithoutDisk, expectBothKept } = await openWithBackup()
    await drawWithoutDisk()
    disconnect()
    await settleWork()
    swap()
    controller.connect({ ...fake.service })
    await settleWork()
    await expectBothKept()
  })

  it('is not written over while the models are still being read', async () => {
    const { fake, controller, swap, expectBothKept } = await openWithBackup()
    swap()
    fake.service.getGenerationOptions.mockImplementation(() => new Promise(() => undefined))
    void controller.checkFolder()
    await vi.advanceTimersByTimeAsync(0)
    // 没再动笔也已经认出来了。
    expect(controller.getState().unsaved.map(({ saveProblem }) => saveProblem)).toEqual(['changed-elsewhere'])
    add(controller, 'b')
    await settleWork()
    await expectBothKept()
  })

  it('is not written over by a change that is stored before anyone said the folder is another one', async () => {
    const { controller, swap, expectBothKept } = await openWithBackup()
    swap()
    add(controller, 'b')
    await settleWork()
    await expectBothKept()
  })

  it('is not written over after the customer only gave the board another name', async () => {
    const { controller, swap, expectBothKept, fake, projectId, backup } = await openWithBackup()
    swap()
    fake.service.renameProject.mockImplementationOnce(async () => uiOk(fake.snapshot(projectId)))
    await controller.board.rename('海报')
    add(controller, 'b')
    await settleWork()
    expect(fake.projects.get(projectId)).toBe(backup)
    await expectBothKept()
  })

  it('is not written over when the app stores everything before it closes, away from the canvas', async () => {
    const { controller, disconnect, swap, drawWithoutDisk, expectBothKept } = await openWithBackup()
    await drawWithoutDisk()
    disconnect()
    await settleWork()
    swap()
    await controller.saveAll()
    await expectBothKept()
  })
})

describe('canvas controller, a window that is taken away', () => {
  it('has already handed over the last stroke, without asking the disk anything first', async () => {
    const { fake, controller } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    // 页面没了以后，回话没人收，也不会再发出什么。
    const save = fake.service.saveProject.getMockImplementation()!
    const nobody = new Promise<never>(() => undefined)
    fake.service.saveProject.mockImplementation((input) => { void save(input); return nobody })
    fake.service.openProject.mockImplementation(() => nobody)
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'last', { x: 0, y: 0 }, { text: 'last' })], []) }))
    controller.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.projects.get(projectId)!.document.nodes.map(({ id }) => id)).toEqual(['last'])
    // 还没等到回话，仍算没存上，关软件时要问。
    expect(controller.countUnsaved()).toBe(1)
  })
})

describe('canvas controller, a store whose answer never came back', () => {
  it.each([
    ['was reported as failed', async () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。')],
    ['broke off', async () => { throw new Error('gone') }],
  ] as const)('is not taken for somebody else\'s copy when it %s although it is on the disk', async (_name, answer) => {
    const { fake, controller, texts } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    const add = (id: string) => controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 }, { text: id })], []) }))
    const save = fake.service.saveProject.getMockImplementation()!
    // 连着两次都是存上了、没等到回话。
    fake.service.saveProject.mockImplementation(async (input) => {
      const result = await save(input)
      return result.ok ? answer() : result
    })
    for (const id of ['a', 'b']) {
      add(id)
      await settleWork()
      expect(controller.getState().board!.saveProblem).toBe('failed')
    }
    fake.service.saveProject.mockImplementation(save)
    add('c')
    await settleWork()
    expect(controller.getState().board).toMatchObject({ projectId, saveProblem: undefined })
    expect(controller.countUnsaved()).toBe(0)
    expect([...fake.projects.values()].map(({ document }) => document.nodes.map(({ id }) => id))).toEqual([['a', 'b', 'c']])
    expect(texts()).toEqual([])
  })
})

describe('canvas controller, a disk pulled out in the very moment of storing', () => {
  it('goes on in the same file once it is back, however much was drawn meanwhile', async () => {
    const { fake, controller, texts } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    const add = (id: string) => controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 }, { text: id })], []) }))
    const { openProject, saveProject } = fake.service
    const [read, save] = [openProject.getMockImplementation()!, saveProject.getMockImplementation()!]
    const gone = async () => uiErr('FOLDER_NOT_READY', '素材文件夹还不能用')
    // 写进去了，再看一眼时盘已经不在。
    saveProject.mockImplementation(async (input) => { await save(input); return gone() })
    add('a')
    await settleWork()
    openProject.mockImplementation(gone)
    saveProject.mockImplementation(gone)
    for (const id of ['b', 'c', 'd']) {
      add(id)
      await settleWork()
    }
    expect(controller.countUnsaved()).toBe(1)
    openProject.mockImplementation(read)
    saveProject.mockImplementation(save)
    await controller.checkFolder()
    expect(controller.getState().board).toMatchObject({ projectId, saveProblem: undefined })
    expect(controller.countUnsaved()).toBe(0)
    expect([...fake.projects.values()].map(({ document }) => document.nodes.map(({ id }) => id))).toEqual([['a', 'b', 'c', 'd']])
    expect(texts()).toEqual([])
  })
})

describe('canvas controller, a file in the new folder that cannot be opened', () => {
  it.each([
    ['is damaged', 'DAMAGED', '这个画布的文件坏了，打不开。原文件还留着，可以联系客服帮忙看。'],
    ['was stored by a newer version', 'NEWER_VERSION', '这个画布是用更新的版本存的，请先更新星芒再打开。'],
  ] as const)('counts as another copy when it %s: what is at hand goes into a board of its own', async (_name, code, message) => {
    const { fake, controller, texts } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    const add = (id: string) => controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 }, { text: id })], []) }))
    add('a')
    await settleWork()
    expect(controller.countUnsaved()).toBe(0)

    const { openProject, saveProject, createProject } = fake.service
    const [read, save, create] = [openProject.getMockImplementation()!, saveProject.getMockImplementation()!, createProject.getMockImplementation()!]
    const unreadable = structuredClone(fake.projects.get(projectId)!)
    openProject.mockImplementation(async (input) => input.projectId === projectId ? uiErr(code, message) : read(input))
    saveProject.mockImplementation(async (input) => input.projectId === projectId ? uiErr(code, message) : save(input))
    // 生成记录也可能是更新的版本存的：抄不过来，画的照样要存下来。
    createProject.mockImplementation(async (input) => input.turnsFrom ? uiErr('NEWER_VERSION', '生成记录是用更新的版本存的，请先更新星芒。') : create(input))
    await controller.checkFolder()
    // 刚换完、没再动笔就关软件，也要问。
    expect(controller.countUnsaved()).toBe(1)
    expect(controller.getState().board!.saveProblem).toBe('changed-elsewhere')
    add('b')
    await settleWork()
    expect(controller.getState().board!.saveProblem).toBe('changed-elsewhere')

    await controller.board.retrySave()
    expect(controller.countUnsaved()).toBe(0)
    expect(fake.projects.get(projectId)).toEqual(unreadable)
    expect(controller.getState().board!.projectId).not.toBe(projectId)
    expect(fake.projects.get(controller.getState().board!.projectId!)).toMatchObject({ name: '海报（刚才画的）', document: { nodes: [{ id: 'a' }, { id: 'b' }] } })
    expect(texts()).toEqual(['刚才画的已另存为「海报（刚才画的）」，原来的「海报」也还在。'])
  })
})

describe('canvas controller, taking back a deleted board', () => {
  async function openDrawn() {
    const opened = await open()
    const { fake, controller } = opened
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    const add = (id: string) => controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', id, { x: 0, y: 0 }, { text: id })], []) }))
    add('a')
    await settleWork()
    // 真的那一头删掉的不能存也读不出来。
    const save = fake.service.saveProject.getMockImplementation()!
    const read = fake.service.openProject.getMockImplementation()!
    const gone = () => uiErr('NOT_FOUND', '没有找到这个画布，可能已经删掉了。')
    fake.service.saveProject.mockImplementation(async (input) => fake.deleted.has(input.projectId) ? gone() : save(input))
    fake.service.openProject.mockImplementation(async (input) => fake.deleted.has(input.projectId) ? gone() : read(input))
    return { ...opened, projectId, add }
  }

  it('opens what was at hand again, and goes on storing it in the same file', async () => {
    const { fake, controller, toasts, texts, nodes, projectId, add } = await openDrawn()
    const removing = controller.board.remove()
    // 正在删的时候又落下一笔，也不能丢。
    await Promise.resolve()
    add('b')
    await removing
    toasts.at(-1)!.onAction!()
    await settleWork()
    expect(nodes().map(({ id }) => id)).toEqual(['a', 'b'])
    add('c')
    await settleWork()
    expect(controller.getState()).toMatchObject({ section: 'board', unsaved: [], board: { projectId, saveProblem: undefined } })
    expect([...fake.projects.values()].map(({ name, document }) => [name, document.nodes.length])).toEqual([['海报', 3]])
    expect(texts()).toEqual(['画布已删除'])
  })

  it.each([
    ['another board', (controller: Awaited<ReturnType<typeof open>>['controller'], other: string) => controller.board.open(other), (other: string) => ['board', other]],
    ['another page', (controller: Awaited<ReturnType<typeof open>>['controller']) => controller.open('image'), () => ['image', undefined]],
  ])('does not take the customer away from %s opened meanwhile, but is back all the same', async (_name, go, place) => {
    const { fake, controller, toasts, projectId, add } = await openDrawn()
    const other = fake.addProject('菜单')
    const removing = controller.board.remove()
    await Promise.resolve()
    add('b')
    await removing
    let finish = () => undefined as void
    const restore = fake.service.restoreProject.getMockImplementation()!
    fake.service.restoreProject.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { finish = resolve })
      return restore(input)
    })
    toasts.at(-1)!.onAction!()
    await settleWork()
    go(controller, other)
    await settleWork()
    expect(shown(controller)).toEqual(place(other))
    finish()
    await settleWork()
    expect(shown(controller)).toEqual(place(other))
    // 原来那张回到列表里，删的那会儿落下的一笔也在。
    expect(controller.getState().projects.map(({ name }) => name)).toEqual(['海报', '菜单'])
    expect(fake.projects.get(projectId)!.document.nodes.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(controller.countUnsaved()).toBe(0)
  })

  it('still has it when the file cannot be brought back', async () => {
    const { fake, controller, toasts, nodes, add } = await openDrawn()
    await controller.board.remove()
    fake.service.restoreProject.mockImplementation(async () => uiErr('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。'))
    toasts.at(-1)!.onAction!()
    await settleWork()
    add('b')
    await settleWork()
    expect(nodes().map(({ id }) => id)).toEqual(['a', 'b'])
    expect(controller.countUnsaved()).toBe(0)
    expect([...fake.projects.values()].map(({ document }) => document.nodes.length)).toEqual([1, 2])
  })
})

describe('canvas controller, boards', () => {
  it('creates no file for a board nothing was put on, then saves the first change once', async () => {
    const { fake, controller, nodes } = await open()
    controller.board.create()
    await settleWork()
    expect(fake.service.createProject).not.toHaveBeenCalled()
    const key = controller.getState().board!.key
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'note', { x: 0, y: 0 }, { text: '你好' })], []) }))
    controller.board.update((history) => ({ ...history, present: { ...history.present, nodes: history.present.nodes.map((node) => ({ ...node, x: 30 })) } }))
    await settleWork()
    expect(fake.service.createProject).toHaveBeenCalledOnce()
    expect(fake.service.saveProject).toHaveBeenCalledOnce()
    const [{ document }] = fake.service.saveProject.mock.calls[0]
    expect(document.nodes).toEqual([expect.objectContaining({ id: 'note', text: '你好', x: 30 })])
    expect(controller.getState().board).toMatchObject({ key, name: '画布 1' })
    expect(controller.getState().board!.saveProblem).toBeUndefined()
    expect(nodes()).toHaveLength(1)
  })

  it('says a save failed and stores the same content when asked again', async () => {
    const { fake, controller } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    fake.service.saveProject.mockResolvedValueOnce(uiErr('WRITE_FAILED', '没有存上'))
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'note', { x: 0, y: 0 })], []) }))
    await settleWork()
    expect(controller.getState().board!.saveProblem).toBe('failed')
    await controller.board.retrySave()
    expect(controller.getState().board!.saveProblem).toBeUndefined()
    expect(fake.projects.get(projectId)!.document.nodes).toHaveLength(1)
  })

  it('never writes over a newer copy, and never takes away what is at hand for it', async () => {
    const { fake, controller, nodes } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    const newer = { nodes: [{ id: 'theirs', kind: 'text' as const, title: '文字', x: 0, y: 0, width: 200, height: 80 }], edges: [] }
    fake.projects.set(projectId, { ...fake.projects.get(projectId)!, document: newer })
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'mine', { x: 0, y: 0 })], []) }))
    await settleWork()
    expect(controller.getState().board!.saveProblem).toBe('changed-elsewhere')
    expect(fake.projects.get(projectId)!.document).toBe(newer)
    await controller.board.retrySave()
    expect(nodes().map(({ id }) => id)).toEqual(['mine'])
    expect(controller.getState().board!.saveProblem).toBeUndefined()
    expect(fake.projects.get(projectId)!.document).toBe(newer)
    controller.board.open(projectId)
    await settleWork()
    expect(nodes().map(({ id }) => id)).toEqual(['theirs'])
  })

  it('stores everything before deleting, writes nothing after it, and offers to undo', async () => {
    const { fake, toasts, controller, nodes } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'note', { x: 0, y: 0 })], []) }))
    await controller.board.remove()
    expect(fake.service.saveProject.mock.invocationCallOrder[0]).toBeLessThan(fake.service.deleteProject.mock.invocationCallOrder[0])
    expect(controller.getState()).toMatchObject({ section: 'all', board: undefined })
    await settleWork()
    expect(fake.service.saveProject).toHaveBeenCalledOnce()
    expect(controller.getState().projects).toEqual([])
    toasts.at(-1)!.onAction!()
    await settleWork()
    expect(controller.getState().projects.map(({ name }) => name)).toEqual(['海报'])
    controller.board.open(projectId)
    await settleWork()
    expect(nodes().map(({ id }) => id)).toEqual(['note'])
  })

  it('stores a brand-new board before deleting it, and keeps it at hand when it could not be stored', async () => {
    const { fake, toasts, controller, nodes } = await open()
    const add = () => controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'note', { x: 0, y: 0 })], []) }))
    controller.board.create()
    add()
    await controller.board.remove()
    expect([...fake.projects.values()].map(({ document }) => document.nodes.length)).toEqual([1])
    expect(fake.service.deleteProject).toHaveBeenCalledOnce()

    controller.board.create()
    add()
    fake.service.createProject.mockResolvedValue(uiErr('WRITE_FAILED', '没有存上'))
    await controller.board.remove()
    expect(fake.service.deleteProject).toHaveBeenCalledOnce()
    expect(controller.getState()).toMatchObject({ section: 'all', board: undefined })
    toasts.at(-1)!.onAction!()
    expect(controller.getState().section).toBe('board')
    expect(nodes()).toHaveLength(1)

    controller.board.create()
    const shown = toasts.length
    await controller.board.remove()
    expect(toasts).toHaveLength(shown)
  })

  it('protects the last edit while the file picker is importing a reference and releases the undo notice afterwards', async () => {
    const { controller, fake, nodes, toasts } = await open()
    controller.board.create()
    const note = createNode('text', 'note', { x: 0, y: 0 }, { text: '原文' })
    controller.board.update((history) => record(history, addNodes(history.present, [note], [])))
    let finish = () => undefined as void
    fake.service.importPictures.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(uiOk({ assets: [sampleAsset('picked')], skipped: 0 }))
    }))
    const picking = controller.board.importPictures(undefined, { x: 1, y: 1 })
    controller.board.update(undo)
    expect(nodes().map(({ text }) => text)).toEqual(['原文'])
    const notice = toasts.at(-1)
    expect(notice?.signal?.aborted).toBe(false)
    finish()
    await picking
    expect(nodes()).toHaveLength(2)
    expect(notice?.signal?.aborted).toBe(true)
    controller.board.update(undo)
    expect(nodes().map(({ text }) => text)).toEqual(['原文'])
    await settleWork()
    expect(fake.snapshot(controller.getState().board!.projectId!).document.nodes).toEqual([expect.objectContaining({ text: '原文' })])
  })

  it.each(['return', 'cancel'] as const)('retains a saved board only until the pending import settles on leaving (%s)', async (action) => {
    const { controller, fake, disconnect } = await open()
    const projectId = fake.addProject('原画布')
    controller.board.open(projectId)
    await settleWork()
    const scope = {}
    const hide = showCanvas(scope, controller)
    let finish = () => undefined as void
    fake.service.importPictureBytes.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(action === 'return' ? uiOk(sampleAsset('late')) : uiErr('CANCELLED', '已取消'))
    }))
    const pending = controller.board.importPictures([new File(['x'], '晚到.png', { type: 'image/png' })], { x: 0, y: 0 })
    await settleWork()
    hide()
    disconnect()
    const back = canvasOf(scope)
    expect(back).toBe(controller)
    if (action === 'cancel') {
      finish()
      await pending
      expect(canvasOf(scope)).toBeUndefined()
      return
    }
    const leave = showCanvas(scope, back!)
    const stop = back!.connect(fake.service)
    back!.board.open(projectId)
    await settleWork()
    finish()
    await pending
    await settleWork()
    expect(back!.getState().board!.history.present.nodes.map(({ assetId }) => assetId)).toEqual(['late'])
    expect(fake.snapshot(projectId).document.nodes.map(({ assetId }) => assetId)).toEqual(['late'])
    leave()
    stop()
    expect(canvasOf(scope)).toBeUndefined()
  })

  it('keeps undo on the importing board safe through overlapping pastes and a failed import', async () => {
    const { fake, controller, nodes } = await open()
    const [first, second] = [fake.addProject('甲'), fake.addProject('乙')]
    const paste = (name: string) => controller.board.importPictures([new File(['x'], name, { type: 'image/png' })], { x: 0, y: 0 })
    controller.board.open(first)
    await settleWork()
    await paste('原图.png')
    let refuse: () => void = () => undefined
    fake.service.importPictureBytes.mockImplementationOnce(() => new Promise((resolve) => {
      refuse = () => resolve(uiErr('PICTURE_UNSUPPORTED', '图片打不开。'))
    }))
    const pending = paste('损坏.png')
    await settleWork()
    await paste('后来.png')
    controller.board.update(undo)
    expect(nodes().map(({ title }) => title)).toEqual(['原图.png', '后来.png'])

    controller.board.open(second)
    await settleWork()
    await paste('乙.png')
    controller.board.update(undo)
    expect(nodes()).toHaveLength(0)
    controller.board.open(first)
    controller.board.update(undo)
    expect(nodes()).toHaveLength(2)
    refuse()
    await pending
    controller.board.update(undo)
    expect(nodes().map(({ title }) => title)).toEqual(['原图.png'])
    controller.board.update(redo)
    expect(nodes()).toHaveLength(2)
  })

  it('keeps an import started before a switch on its original board and undoes the batch together', async () => {
    const { fake, controller, nodes } = await open()
    const [first, second] = [fake.addProject('甲'), fake.addProject('乙')]
    controller.board.open(first)
    await settleWork()
    const files = ['一.png', '二.png'].map((name) => new File(['x'], name, { type: 'image/png' }))
    const pending = controller.board.importPictures(files, { x: 0, y: 0 })
    controller.board.open(second)
    await pending
    await settleWork()
    expect(shown(controller)).toEqual(['board', second])
    expect(nodes()).toHaveLength(0)
    controller.board.open(first)
    expect(nodes()).toHaveLength(2)
    controller.board.update(undo)
    expect(nodes()).toHaveLength(0)
  })

  describe('while an earlier board is still being read', () => {
    /** 「慢」点了还没读完，「快」早就打开过。 */
    async function slowBoard(from: 'all' | 'board' = 'all') {
      const opened = await open()
      const { fake, controller } = opened
      const [slow, quick] = [fake.addProject('慢'), fake.addProject('快')]
      controller.board.open(quick)
      await settleWork()
      if (from === 'all') controller.open('all')
      let answer: () => void = () => undefined
      const read = fake.service.openProject.getMockImplementation()!
      fake.service.openProject.mockImplementationOnce(async (input) => {
        await new Promise<void>((resolve) => { answer = resolve })
        return read(input)
      })
      controller.board.open(slow)
      await settleWork()
      return { ...opened, slow, quick, async finish() { answer(); await settleWork() } }
    }

    it('allows paste immediately after signing back in without waiting for the previous read', async () => {
      const { controller, fake, quick, disconnect, finish } = await slowBoard('board')
      const key = controller.getState().board!.key
      disconnect()
      const stop = controller.connect({ ...fake.service })
      expect(controller.board.canPaste(key)).toBe(true)
      await finish()
      expect(shown(controller)).toEqual(['board', quick])
      stop()
    })

    it.each([false, true])('keeps a drop off the old board while opening its destination (abandoned: %s)', async (abandoned) => {
      const { controller, fake, slow, quick, finish } = await slowBoard('board')
      const dropping = controller.board.importPictures([new File(['x'], '拖入.png', { type: 'image/png' })], { x: 0, y: 0 })
      await settleWork()
      if (abandoned) controller.board.open(quick)
      await finish()
      await dropping
      await settleWork()
      expect(fake.snapshot(quick).document.nodes).toEqual([])
      expect(fake.snapshot(slow).document.nodes.map(({ title }) => title)).toEqual(abandoned ? [] : ['拖入.png'])
      expect(fake.service.importPictureBytes).toHaveBeenCalledTimes(abandoned ? 0 : 1)
    })

    it('stays on the board that was chosen last, also when that one was open before', async () => {
      const { controller, quick, slow, finish } = await slowBoard()
      controller.board.open(quick)
      expect(shown(controller)).toEqual(['board', quick])
      await finish()
      expect(shown(controller)).toEqual(['board', quick])
      controller.board.open(slow)
      await settleWork()
      expect(shown(controller)).toEqual(['board', slow])
    })

    it('stays on the page the customer went to meanwhile', async () => {
      const { controller, finish } = await slowBoard()
      controller.open('assets')
      await finish()
      expect(controller.getState().section).toBe('assets')
    })

    it('cancels a pending switch even when returning to the original page before the read ends', async () => {
      const { controller, quick, finish } = await slowBoard('board')
      const key = controller.getState().board!.key
      expect(controller.board.canPaste(key)).toBe(false)
      controller.open('all')
      controller.open('board')
      expect(controller.board.canPaste(key)).toBe(true)
      await finish()
      expect(shown(controller)).toEqual(['board', quick])
    })

    it('accepts a fresh paste after an open fails and rejects a stale board after a switch', async () => {
      const { controller, quick, slow, finish } = await slowBoard('board')
      const key = controller.getState().board!.key
      controller.board.open('missing')
      expect(controller.board.canPaste(key)).toBe(false)
      await settleWork()
      expect(controller.board.canPaste(key)).toBe(true)
      await finish()
      expect(shown(controller)).toEqual(['board', quick])
      controller.board.open(slow)
      await settleWork()
      expect(controller.board.canPaste(key)).toBe(false)
      expect(controller.board.canPaste(controller.getState().board!.key)).toBe(true)
    })

    it('stays on the board a picture was just put on', async () => {
      const { controller, quick, finish } = await slowBoard()
      await controller.assets.addToBoard('photo')
      await finish()
      expect(shown(controller)).toEqual(['board', quick])
    })
  })

  it('lists a board made from a template or a copy without opening it when the customer went on', async () => {
    const { fake, controller } = await open()
    const first = fake.addProject('原来的')
    controller.board.open(first)
    await settleWork()
    controller.open('templates')
    const using = controller.templates.use('template')
    controller.open('assets')
    await using
    await settleWork()
    expect(shown(controller)).toEqual(['assets', first])
    controller.board.open(first)
    const copying = controller.board.duplicate()
    controller.open('image')
    await copying
    await settleWork()
    expect(shown(controller)).toEqual(['image', first])
    expect(controller.getState().projects.map(({ name }) => name)).toEqual(['原来的', '模板', '原来的 副本'])
  })

  it('opens the latest board for a picture, and says so when the customer left before it was read', async () => {
    const { fake, controller, texts } = await open()
    fake.addProject('最近的')
    controller.open('all')
    await settleWork()
    let answer: () => void = () => undefined
    const read = fake.service.openProject.getMockImplementation()!
    fake.service.openProject.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { answer = resolve })
      return read(input)
    })
    controller.open('assets')
    const adding = controller.assets.addToBoard('photo')
    controller.open('image')
    answer()
    await adding
    expect(shown(controller)).toEqual(['image', undefined])
    expect(texts()).toEqual(['还没有放到画布上，请再点一次。'])
    expect(fake.service.createProject).not.toHaveBeenCalled()
  })

  it('copies an old board once when asked and says what was left out', async () => {
    const { fake, texts, controller } = await open()
    fake.service.listClassicProjects.mockResolvedValue(uiOk([{ classicId: 'old', name: '旧海报', updatedAt: '2026-10-01T00:00:00.000Z', nodeCount: 3 }]))
    controller.retry()
    await settleWork()
    expect(controller.getState().classic).toHaveLength(1)
    expect(fake.service.importClassicProject).not.toHaveBeenCalled()
    void controller.board.importClassic('old')
    void controller.board.importClassic('old')
    expect(controller.getState().importingClassicId).toBe('old')
    await settleWork()
    expect(fake.service.importClassicProject).toHaveBeenCalledOnce()
    expect(fake.service.importClassicProject).toHaveBeenCalledWith({ classicId: 'old' })
    expect(controller.getState()).toMatchObject({ section: 'board', board: { name: '旧海报' }, importingClassicId: undefined })
    expect(texts()).toEqual(['已导入，2 项新画布还不支持，没有带过来'])
  })
})

describe('canvas controller, paid work on a board', () => {
  async function openWithBoard() {
    const opened = await open()
    const projectId = opened.fake.addProject('海报')
    opened.controller.open('all')
    opened.controller.board.open(projectId)
    await settleWork()
    return { ...opened, projectId }
  }

  async function reopenBoard(fake: ReturnType<typeof createFakeCanvas>, projectId: string) {
    const next = createCanvasController({ notify: vi.fn() })
    next.connect(fake.service)
    await settleWork()
    next.board.open(projectId)
    await settleWork()
    return next
  }

  it('keeps a deleted output in its own board history after reopening, even without a node to repaint', async () => {
    const { controller, fake, projectId, disconnect } = await openWithBoard()
    await controller.board.generate(draw)
    const { turnId, outputs: [{ outputId }] } = fake.turns[0]
    controller.board.update((history) => record(history, removeNodes(history.present, new Set(history.present.nodes.map(({ id }) => id)))))
    await controller.saveAll()
    disconnect()
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.history.present.nodes).toEqual([])
    expect(next.getState().board?.turns[0].outputs[0].status).toBe('running')
    const previous = next.getState().board
    const pending = fake.settle(turnId, { status: 'unconfirmed' })
    expect(next.getState().board).not.toBe(previous)
    expect(next.getState().board?.turns).toEqual([pending])
    const made = { ...pending, outputs: [{ status: 'done' as const, outputId, assetId: 'paid' }] }
    fake.service.checkOutput.mockResolvedValueOnce(uiOk(made))
    await next.board.checkRecord(turnId, outputId)
    expect(fake.service.checkOutput).toHaveBeenCalledWith({ turnId, outputId, projectId })
    expect(next.getState().board?.turns).toEqual([made])
    expect(next.getState().board?.history.present.nodes).toEqual([])
    next.board.create()
    await next.board.checkRecord(turnId, outputId)
    expect(next.getState().board?.turns).toEqual([])
    expect(fake.service.checkOutput).toHaveBeenCalledOnce()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('flushes board prompt drafts on leaving and restores the right one even with no nodes', async () => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    controller.board.setPrompt('  画到一半 ☕  ')
    controller.board.create()
    controller.board.setPrompt('另一张')
    expect(controller.countUnsaved()).toBe(2)
    disconnect()
    await controller.saveAll()
    const other = controller.getState().board!.projectId!
    expect(other).toBeDefined()
    expect(other).not.toBe(projectId)
    const next = await reopenBoard(fake, other)
    expect(next.getState().board?.prompt).toBe('另一张')
    next.board.open(projectId)
    await settleWork()
    expect(next.getState().board?.prompt).toBe('  画到一半 ☕  ')
    next.board.setPrompt('')
    await next.saveAll()
    expect(fake.snapshot(projectId).document).toEqual({ nodes: [], edges: [] })
    next.board.open(other)
    expect(next.getState().board?.prompt).toBe('另一张')
    expect(fake.service.generateImages).not.toHaveBeenCalled()
  })

  it('keeps a queued board node cancellable across reopening without changing the saved format', async () => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    const [{ turnId, outputs: [{ outputId }] }] = fake.turns
    const { id } = nodes()[0]
    fake.settle(turnId, { status: 'queued' })
    expect(nodes()[0].state).toBe('queued')
    await controller.saveAll()
    expect(fake.snapshot(projectId).document.nodes[0]).toMatchObject({ state: 'running', operationId: outputId })
    disconnect()
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.history.present.nodes[0].state).toBe('queued')
    fake.service.stopTurn.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'failed', charge: 'not-charged', cancelled: true })))
    await Promise.all([next.board.cancelNode(id), next.board.cancelNode(id)])
    expect(fake.service.stopTurn).toHaveBeenCalledExactlyOnceWith({ turnId, projectId, outputId })
    expect(next.getState().board?.history.present.nodes[0].state).toBe('cancelled')
    await next.saveAll()
    expect(fake.snapshot(projectId).document.nodes[0].state).toBe('failed')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(1)
  })

  it('does not let a late cancellation reply replace a submitted board picture or a sibling', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    controller.select('image', { ...controller.getState().selections.image, amount: 2 })
    await controller.board.generate(draw)
    const [{ turnId }] = fake.turns
    const waiting = fake.settle(turnId, { status: 'queued' })
    fake.service.stopTurn.mockImplementationOnce(async () => {
      fake.settle(turnId, { status: 'running' })
      fake.settle(turnId, { status: 'done', assetId: 'sibling' }, 1)
      return uiOk(waiting)
    })
    await controller.board.cancelNode(nodes()[0].id)
    await controller.board.cancelNode(nodes()[0].id)
    expect(fake.service.stopTurn).toHaveBeenCalledTimes(1)
    expect(nodes()[0].state).toBe('running')
    expect(nodes()[1].assetId).toBe('sibling')
  })

  it('warns when a queued picture was already submitted by the time cancellation reached the host', async () => {
    const { fake, controller, nodes, texts } = await openWithBoard()
    await controller.board.generate(draw)
    const [{ turnId }] = fake.turns
    fake.settle(turnId, { status: 'queued' })
    fake.service.stopTurn.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'running' })))
    await controller.board.cancelNode(nodes()[0].id)
    expect(nodes()[0].state).toBe('running')
    expect(texts()).toContain('这张图片已提交，没能取消。做好后会扣费，可在「我的素材」里查看。')
  })

  it('offers to save a charged picture when removing its queued node was too late', async () => {
    const { fake, controller, projectId, nodes, toasts } = await openWithBoard()
    await controller.board.generate(draw)
    const [{ turnId, outputs: [{ outputId }] }] = fake.turns
    const { id } = nodes()[0]
    fake.settle(turnId, { status: 'queued' })
    fake.service.stopTurn.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'unsaved' })))
    const pending = controller.board.cancelNode(id)
    controller.board.update((history) => ({ ...history, past: [history.present], present: removeNodes(history.present, new Set([id])) }))
    await pending
    const message = toasts.at(-1)
    expect(message).toMatchObject({ text: expect.stringContaining('已扣费'), actionLabel: '重新保存' })
    fake.service.checkOutput.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'done', assetId: 'recovered' })))
    message?.onAction?.()
    await settleWork()
    expect(fake.service.checkOutput).toHaveBeenCalledExactlyOnceWith({ turnId, outputId, projectId })
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(nodes()).toHaveLength(0)
    controller.board.update(undo)
    expect(nodes()[0].assetId).toBe('recovered')
  })

  it('drops the save action from a missed cancellation when the account disconnects', async () => {
    const { fake, controller, nodes, toasts, disconnect } = await openWithBoard()
    await controller.board.generate(draw)
    const [{ turnId }] = fake.turns
    fake.settle(turnId, { status: 'queued' })
    fake.service.stopTurn.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'unsaved' })))
    await controller.board.cancelNode(nodes()[0].id)
    const message = toasts.at(-1)
    expect(message?.actionLabel).toBe('重新保存')
    disconnect()
    message?.onAction?.()
    await settleWork()
    expect(fake.service.checkOutput).not.toHaveBeenCalled()
    expect(message?.signal?.aborted).toBe(true)
  })

  it('lets the customer try again after an unanswered cancellation without claiming a refund', async () => {
    const { fake, controller, nodes, texts } = await openWithBoard()
    await controller.board.generate(draw)
    const [{ turnId }] = fake.turns
    fake.settle(turnId, { status: 'queued' })
    fake.service.stopTurn.mockRejectedValueOnce(new Error('no answer'))
    await controller.board.cancelNode(nodes()[0].id)
    expect(nodes()[0].state).toBe('queued')
    expect(texts()).toContain('未能确认是否取消，图片仍可能生成并扣费。请先核对结果。')
    fake.service.stopTurn.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'failed', charge: 'not-charged', cancelled: true })))
    await controller.board.cancelNode(nodes()[0].id)
    expect(nodes()[0].state).toBe('cancelled')
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('keeps the board refusal after reopening without saving the reason in the document or retrying the prompt', async () => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    const id = nodes()[0].id
    fake.settle(fake.turns[0].turnId, { status: 'rejected', charge: 'unknown', customerMessage: '内容未通过安全审核。' })
    expect(nodes()[0]).toMatchObject({ state: 'rejected', charge: 'unknown' })
    await controller.saveAll()
    const stored = fake.snapshot(projectId).document.nodes[0]
    expect(stored.state).toBe('failed')
    expect(stored).not.toHaveProperty('failureMessage')
    disconnect()
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.history.present.nodes[0].state).toBe('rejected')
    await next.board.retryNode(id)
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(next.getState().unresolved).toBe(false)
  })

  it('edits only the part of a refused prompt that did not come from the linked text', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    await controller.board.generate({ ...draw, linkedTexts: ['雪地', '清晨'] })
    fake.settle(fake.turns[0].turnId, { status: 'rejected' })
    controller.board.editNodePrompt(nodes()[0].id, ['雪地', '清晨'])
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('keeps a checked charge and the original board slot until Generate is explicitly confirmed', async () => {
    const { fake, controller, projectId, nodes } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const { turnId, outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unconfirmed' })
    const [{ id }] = nodes()
    fake.service.checkOutput.mockImplementationOnce(async () => uiOk(fake.settle(turnId, {
      status: 'failed', charge: 'charged', customerMessage: '图找不回来，请联系客服。',
    })))
    await controller.board.checkNode(id, true)
    const generate = () => controller.board.generate({ ...draw, targetId: id })
    await generate()
    expect(controller.getState().unresolved).toBe('charged')
    controller.answerUnresolved(false)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.turns).toHaveLength(1)
    expect(nodes()).toMatchObject([{ id, operationId: outputId, state: 'failed', charge: 'charged' }])
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    expect(fake.service.checkOutput).toHaveBeenCalledExactlyOnceWith({ projectId, turnId, outputId, checkCharge: true })

    await generate()
    expect(controller.getState().unresolved).toBe('charged')
    controller.answerUnresolved(true)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.turns).toHaveLength(2)
    expect(fake.service.generateImages.mock.lastCall![0]).toMatchObject({ projectId, prompt: draw.prompt, retryOutputId: outputId, startNew: true })
    expect(nodes()).toMatchObject([{ id, state: 'running', operationId: fake.turns[1].outputs[0].outputId }])
  })

  it.each(['not-charged', 'refunded'] as const)('does not ask about a prior debit on a %s slot', async (charge) => {
    const { fake, controller, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge })
    await controller.board.generate({ ...draw, targetId: nodes()[0].id })
    expect(controller.getState().unresolved).toBe(false)
    expect(fake.turns).toHaveLength(2)
    expect(fake.service.generateImages.mock.lastCall![0]).not.toHaveProperty('startNew')
  })

  it('asks before retrying a confirmed charge without forgetting the receipt', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'charged', customerMessage: '图找不回来，请联系客服。' })
    fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '请确认。'))
    await controller.board.retryNode(nodes()[0].id)
    expect(controller.getState().unresolved).toBe('charged')
    controller.answerUnresolved(false)
    await settleWork()
    expect(fake.turns).toHaveLength(1)
    expect(nodes()[0].charge).toBe('charged')
  })

  it('shows the board refusal reason, asks only about the charge, and clears the reason on success', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    const id = nodes()[0].id
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'unknown', customerMessage: '当前模型不支持这个图片尺寸。' })
    expect(nodes()[0]).toMatchObject({ state: 'failed', failureMessage: '当前模型不支持这个图片尺寸。' })
    for (const confirmed of [false, true]) {
      fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '请先核对。'))
      await controller.board.retryNode(id)
      expect(controller.getState().unresolved).toBe('failed')
      expect(fake.turns).toHaveLength(1)
      controller.answerUnresolved(confirmed)
      await settleWork()
      expect(fake.turns).toHaveLength(confirmed ? 2 : 1)
    }
    expect(fake.service.generateImages.mock.lastCall![0]).toMatchObject({ prompt: draw.prompt, startNew: true })
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'correct' })
    expect(nodes()[0].failureMessage).toBeUndefined()
  })

  it('keeps the prompt while a board generation is running or fails and clears it only on success', async () => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    fake.settle(fake.turns[0].turnId, { status: 'failed' })
    await settleWork()
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    disconnect()
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.prompt).toBe(draw.prompt)
    await next.board.generate({ ...draw, linkedTexts: ['雪地'] })
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'coffee' })
    expect(next.getState().board?.prompt).toBe('')
    await next.saveAll()
    expect(fake.snapshot(projectId).document).not.toHaveProperty('promptDraft')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
  })

  it('keeps a board prompt when only part of the requested batch succeeds', async () => {
    const { fake, controller, projectId } = await openWithBoard()
    controller.select('image', { ...controller.getState().selections.image, amount: 2 })
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const [{ turnId, outputs }] = fake.turns
    expect(outputs).toHaveLength(2)
    fake.settle(turnId, { status: 'done', assetId: 'first' })
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    fake.settle(turnId, { status: 'failed' }, 1)
    await controller.saveAll()
    expect(fake.snapshot(projectId).document.promptDraft?.text).toBe(draw.prompt)
  })

  it.each(['failed', 'running', 'unconfirmed'] as const)('waits for the %s sibling after one picture is retried, even across restarts', async (status) => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    controller.select('image', { ...controller.getState().selections.image, amount: 2 })
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const [{ turnId }] = fake.turns
    fake.settle(turnId, { status: 'failed' })
    fake.settle(turnId, { status }, 1)
    const [first, second] = nodes()
    await controller.board.retryNode(first.id)
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'first' })
    await controller.saveAll()
    expect(fake.snapshot(projectId).document.promptDraft?.text).toBe(draw.prompt)
    disconnect()
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.prompt).toBe(draw.prompt)
    if (status === 'failed') await next.board.retryNode(second.id)
    fake.settle(status === 'failed' ? fake.turns[2].turnId : turnId, { status: 'done', assetId: 'second' }, status === 'failed' ? 0 : 1)
    await next.saveAll()
    expect(fake.snapshot(projectId).document).not.toHaveProperty('promptDraft')
    expect(fake.snapshot(projectId).document.nodes.map((node) => node.assetId)).toEqual(['first', 'second'])
    expect(fake.service.generateImages).toHaveBeenCalledTimes(status === 'failed' ? 3 : 2)
  })

  it('clears the submitted prompt when a completed turn is first seen after reopening', async () => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    await controller.saveAll()
    const { turnId } = fake.turns[0]
    expect(fake.snapshot(projectId).document).toMatchObject({ promptDraft: { text: draw.prompt, turnId } })
    disconnect()
    fake.settle(turnId, { status: 'done', assetId: 'coffee' })
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.prompt).toBe('')
    expect(fake.snapshot(projectId).document).not.toHaveProperty('promptDraft')
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('does not clear retyped text or a different board when a late result arrives', async () => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    const request = controller.board.generate(draw)
    controller.board.setPrompt('')
    controller.board.setPrompt(draw.prompt)
    await request
    controller.board.create()
    controller.board.setPrompt('第二张')
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'coffee' })
    expect(controller.getState().board?.prompt).toBe('第二张')
    await controller.saveAll()
    disconnect()
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.prompt).toBe(draw.prompt)
  })

  it('clears just the submitted draft even if the picture beats the registration reply', async () => {
    const { fake, controller } = await openWithBoard()
    const answer = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      const result = await answer(input)
      fake.settle(input.clientRequestId, { status: 'done', assetId: 'early' })
      return result
    })
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    expect(controller.getState().board?.prompt).toBe('')
  })

  it('keeps a prompt when registration is refused and follows the matching retry to completion', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    fake.service.generateImages.mockResolvedValueOnce(uiErr('WRITE_FAILED', '没有存上'))
    await controller.board.generate(draw)
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed' })
    await controller.board.retryNode(nodes()[0].id)
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'coffee' })
    expect(controller.getState().board?.prompt).toBe('')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(3)
  })

  it('matches a finished generation even if the window missed its registration reply', async () => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    const answer = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      await answer(input)
      throw new Error('no reply')
    })
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    expect(controller.getState().board?.prompt).toBe(draw.prompt)
    expect(fake.snapshot(projectId).document.promptDraft?.text).toBe(draw.prompt)
    disconnect()
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'coffee' })
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.prompt).toBe('')
    expect(next.getState().board?.history.present.nodes).toEqual([expect.objectContaining({ assetId: 'coffee' })])
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  function loseReplyAndFirstLookup(fake: ReturnType<typeof createFakeCanvas>) {
    const register = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      await register(input)
      fake.service.listTurns.mockRejectedValueOnce(new Error('record busy'))
      throw new Error('no reply')
    })
  }

  it.each(['UNAVAILABLE', 'ACCOUNT_SWITCHED'] as const)('keeps the original ticket when the bridge cannot confirm registration (%s)', async (code) => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    const register = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      await register(input)
      return uiErr(code, '请先核对结果。')
    })
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    await controller.saveAll()
    disconnect()
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'paid' })
    const back = await reopenBoard(fake, projectId)
    expect(back.getState().board?.history.present.nodes.map((node) => node.assetId)).toEqual(['paid'])
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('asks before sending another request for a draft whose original turn is still missing', async () => {
    const { fake, controller } = await openWithBoard()
    fake.service.generateImages.mockRejectedValueOnce(new Error('no reply'))
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    await controller.board.generate(draw)
    expect(controller.getState().unresolved).toBe(true)
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    controller.answerUnresolved(true)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(fake.service.generateImages.mock.lastCall![0].startNew).toBe(true)
  })

  it('looks up the original request before paying for the same draft when the first lookup failed too', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    loseReplyAndFirstLookup(fake)
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    expect(nodes()).toHaveLength(0)
    const [hidden] = fake.turns
    fake.turns[0] = { ...hidden, outputs: [{ ...hidden.outputs[0], status: 'done', assetId: 'found' }] }
    await Promise.all([controller.board.generate(draw), controller.board.generate(draw)])
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(nodes().map((node) => node.assetId)).toEqual(['found'])
    expect(controller.getState().board?.prompt).toBe('')
  })

  it.each(['linked', 'retyped', 'edited'])('checks the board ticket before paying again (%s prompt)', async (kind) => {
    const { fake, controller, nodes, projectId } = await openWithBoard()
    const request = kind === 'linked' ? { ...draw, linkedTexts: [draw.prompt], prompt: '' } : draw
    controller.board.setPrompt(request.prompt)
    loseReplyAndFirstLookup(fake)
    await controller.board.generate(request)
    const [hidden] = fake.turns
    fake.turns[0] = { ...hidden, outputs: [{ ...hidden.outputs[0], status: 'done', assetId: 'found' }] }
    const prompt = kind === 'edited' ? '后来写的' : request.prompt
    controller.board.setPrompt('')
    controller.board.setPrompt(prompt)
    await controller.board.generate({ ...request, prompt })
    await controller.saveAll()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(nodes().map((node) => node.assetId)).toEqual(['found'])
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
    expect(controller.getState().board?.prompt).toBe(prompt)
  })

  it('still asks about the first ticket after an explicitly requested replacement was refused', async () => {
    const { fake, controller } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    fake.service.generateImages.mockRejectedValueOnce(new Error('no reply'))
    await controller.board.generate(draw)
    await controller.board.generate(draw)
    expect(controller.getState().unresolved).toBe(true)
    fake.service.generateImages.mockResolvedValueOnce(uiErr('WRITE_FAILED', '没有存上'))
    controller.answerUnresolved(true)
    await settleWork()
    await controller.board.generate(draw)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(controller.getState().unresolved).toBe(true)
  })

  it('retires a missing ticket only after a checked and confirmed replacement is registered', async () => {
    const { fake, controller, projectId } = await openWithBoard()
    fake.service.generateImages.mockRejectedValueOnce(new Error('no reply'))
    const linked = { ...draw, linkedTexts: [draw.prompt], prompt: '' }
    await controller.board.generate(linked)
    await controller.board.generate(linked)
    expect(controller.getState().unresolved).toBe(true)
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
  })

  it('finds a second missing ticket even if the first one is still unknown', async () => {
    const { fake, controller, projectId, nodes } = await openWithBoard()
    fake.service.generateImages.mockRejectedValueOnce(new Error('no reply'))
    await controller.board.generate(draw)
    const first = fake.service.generateImages.mock.calls[0][0].clientRequestId
    await controller.board.generate(draw)
    loseReplyAndFirstLookup(fake)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.snapshot(projectId).document.pendingTurns).toHaveLength(2)
    const [second] = fake.turns
    fake.turns[0] = { ...second, outputs: [{ ...second.outputs[0], status: 'done', assetId: 'second' }] }
    await controller.board.generate(draw)
    await controller.saveAll()
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(nodes().map(({ assetId }) => assetId)).toEqual(['second'])
    expect(fake.snapshot(projectId).document.pendingTurns).toEqual([{ turnId: first }])
  })

  it('does not treat a lookup during a retry as proof that it was refused', async () => {
    const { fake, controller, projectId, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    const [{ id }] = nodes()
    let send!: () => void
    const register = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { send = resolve })
      return register(input)
    })
    const retry = controller.board.retryNode(id)
    await settleWork()
    await controller.board.checkNode(id)
    await controller.saveAll()
    expect(fake.snapshot(projectId).document.pendingTurns).toHaveLength(1)
    expect(nodes()[0].state).toBe('unconfirmed')
    send()
    await retry
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'late' })
    expect(nodes()).toMatchObject([{ id, assetId: 'late' }])
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
  })

  it('keeps a retry pending through unreadable or incomplete history and restores only the recorded charge', async () => {
    const { fake, controller, projectId, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'unknown' })
    const [{ id }] = nodes()
    fake.service.generateImages.mockRejectedValueOnce(new Error('no reply'))
    fake.service.listTurns.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(uiOk([]))
    await controller.board.retryNode(id)
    expect(nodes()[0].state).toBe('unconfirmed')
    await controller.board.checkNode(id)
    expect(nodes()[0].state).toBe('unconfirmed')
    controller.board.setPrompt('后来写的')
    await controller.board.checkNode(id)
    await controller.saveAll()
    expect(nodes()).toMatchObject([{ id, state: 'failed', charge: 'unknown' }])
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
    expect(controller.getState().board?.prompt).toBe('后来写的')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(fake.service.checkOutput).not.toHaveBeenCalled()
  })

  it('does not warn of an extra submission when the original failure was just restored', async () => {
    const { fake, controller, nodes, texts, projectId } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const { turnId } = fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    fake.service.generateImages.mockResolvedValueOnce(uiErr('UNAVAILABLE', '请先核对结果。'))
    await controller.board.retryNode(nodes()[0].id)
    await controller.saveAll()
    expect(nodes()).toMatchObject([{ state: 'failed', charge: 'not-charged' }])
    expect(fake.snapshot(projectId).document.promptDraft).toEqual({ text: draw.prompt, turnId })
    expect(texts().at(-1)).not.toContain('可能已经提交')
  })

  it.each([
    ['original', true], ['original', false], ['edited', true], ['edited', false],
  ] as const)('stops at the restored slot when Generate rules out an interrupted retry (%s prompt, selected: %s)', async (kind, selected) => {
    const { fake, controller, projectId, nodes, texts } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const original = fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    const [{ id }] = nodes()
    fake.service.generateImages.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '请先核对结果。'))
    await controller.board.retryNode(id)
    expect(nodes()[0].state).toBe('unconfirmed')
    const prompt = kind === 'edited' ? '换成茶' : draw.prompt
    if (kind === 'edited') controller.board.setPrompt(prompt)
    await controller.board.generate({ ...draw, prompt, targetId: selected ? id : undefined })
    await controller.saveAll()
    expect(nodes()).toMatchObject([{ id, operationId: original.outputs[0].outputId, state: 'failed', charge: 'not-charged' }])
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
    expect(controller.getState().board?.prompt).toBe(prompt)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(controller.getState().unresolved).toBe(false)
    expect(texts().at(-1)).toContain('没有受理')
    expect(texts().at(-1)).toContain('「重试」')
    expect(texts().at(-1)).not.toContain('查询结果')
    await controller.board.retryNode(id)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(3)
    expect(fake.service.generateImages.mock.lastCall![0].retryOutputId).toBe(original.outputs[0].outputId)
  })

  it('does not point to a removed retry button even when another failed picture remains', async () => {
    const { fake, controller, nodes, texts } = await openWithBoard()
    await controller.board.generate(draw)
    await controller.board.generate(draw)
    for (const turn of fake.turns) fake.settle(turn.turnId, { status: 'failed', charge: 'not-charged' })
    const [other, { id }] = nodes()
    fake.service.generateImages.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '请先核对结果。'))
    await controller.board.retryNode(id)
    controller.board.update((history) => ({ ...history, past: [history.present], present: removeNodes(history.present, new Set([id])) }))
    await controller.board.generate(draw)
    expect(nodes()).toMatchObject([{ id: other.id, state: 'failed' }])
    expect(controller.getState().unresolved).toBe(false)
    expect(texts().at(-1)).toContain('没有受理')
    expect(texts().at(-1)).not.toMatch(/查询结果|「重试」/)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(3)
  })

  it('still asks when the retry was refused but its original picture is unconfirmed', async () => {
    const { fake, controller, projectId, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    const { turnId } = fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'unknown' })
    fake.service.generateImages.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '请先核对结果。'))
    await controller.board.retryNode(nodes()[0].id)
    fake.settle(turnId, { status: 'unconfirmed' })
    await controller.board.generate(draw)
    await controller.saveAll()
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
    expect(nodes()[0].state).toBe('unconfirmed')
    expect(controller.getState().unresolved).toBe(true)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
  })

  it('still asks about an unknown original request after ruling out a separate retry', async () => {
    const { fake, controller, projectId, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    const [{ id }] = nodes()
    fake.service.generateImages.mockRejectedValueOnce(new Error('no reply'))
    await controller.board.generate(draw)
    const original = fake.service.generateImages.mock.lastCall![0].clientRequestId
    fake.service.generateImages.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '请先核对结果。'))
    await controller.board.retryNode(id)
    await controller.board.generate({ ...draw, targetId: id })
    await controller.saveAll()
    expect(nodes()).toMatchObject([{ id, state: 'failed', charge: 'not-charged' }])
    expect(fake.snapshot(projectId).document.pendingTurns).toEqual([{ turnId: original }])
    expect(controller.getState().unresolved).toBe(true)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(3)
  })

  it('keeps checking a retry missing from an older history until the exact picture comes back', async () => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const original = fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    const [{ id }] = nodes()
    loseReplyAndFirstLookup(fake)
    await controller.board.retryNode(id)
    await controller.saveAll()
    disconnect()
    const pending = fake.snapshot(projectId).document.pendingTurns
    const paid = fake.turns.pop()!
    const backup = { ...original, historyIncomplete: true as const }
    fake.turns[0] = backup
    const next = await reopenBoard(fake, projectId)
    await next.board.checkNode(id)
    await next.saveAll()
    expect(next.getState().board?.history.present.nodes).toMatchObject([{ id, state: 'unconfirmed' }])
    expect(next.getState().board?.history.present.nodes[0].charge).toBeUndefined()
    expect(fake.snapshot(projectId).document.pendingTurns).toEqual([{ turnId: paid.turnId, retryOutputId: original.outputs[0].outputId }])
    expect(fake.snapshot(projectId).document.pendingTurns).toEqual(pending)
    expect(fake.service.checkOutput).not.toHaveBeenCalled()
    fake.turns.push({ ...paid, outputs: [{ ...paid.outputs[0], status: 'done', assetId: 'paid' }] })
    await next.board.checkNode(id)
    await next.saveAll()
    expect(next.getState().board?.history.present.nodes).toMatchObject([{ id, assetId: 'paid' }])
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
  })

  it.each([0, 1])('keeps only the retry whose own slot is missing history after reopening (slot %i)', async (index) => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    controller.select('image', { ...controller.getState().selections.image, amount: 2 })
    await controller.board.generate(draw)
    const [{ turnId, outputs }] = fake.turns
    for (const position of [0, 1]) fake.settle(turnId, { status: 'failed', charge: 'not-charged' }, position)
    const target = nodes()[index]
    fake.service.generateImages.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '请先核对结果。'))
    await controller.board.retryNode(target.id)
    await controller.saveAll()
    disconnect()
    fake.turns[0] = { ...fake.turns[0], historyIncomplete: [outputs[0].outputId] }
    const next = await reopenBoard(fake, projectId)
    await next.saveAll()
    const shown = next.getState().board?.history.present.nodes
    expect(shown?.[index].state).toBe(index === 0 ? 'unconfirmed' : 'failed')
    expect(shown?.[index].charge).toBe(index === 0 ? undefined : 'not-charged')
    expect(fake.snapshot(projectId).document.pendingTurns?.length ?? 0).toBe(index === 0 ? 1 : 0)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
  })

  it('restores the original uncharged slot when the retry was never registered', async () => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    const original = fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    const [{ id }] = nodes()
    fake.service.generateImages.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '请先核对结果。'))
    await controller.board.retryNode(id)
    await controller.saveAll()
    disconnect()
    const next = await reopenBoard(fake, projectId)
    const operationId = original.outputs[0].outputId
    expect(next.getState().board?.history.present.nodes).toMatchObject([{ id, operationId, state: 'failed', charge: 'not-charged' }])
    expect(fake.snapshot(projectId).document).not.toHaveProperty('pendingTurns')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    await next.board.retryNode(id)
    expect(fake.service.generateImages.mock.lastCall![0].retryOutputId).toBe(operationId)
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'recovered' })
    expect(next.getState().board?.history.present.nodes).toMatchObject([{ id, assetId: 'recovered' }])
    expect(next.getState().board?.prompt).toBe('')
    expect(fake.service.generateImages).toHaveBeenCalledTimes(3)
  })

  it('only checks the missing retry and does not describe a recovered picture as missing', async () => {
    const { fake, controller, nodes, texts } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed' })
    const [{ id }] = nodes()
    loseReplyAndFirstLookup(fake)
    await controller.board.retryNode(id)
    expect(nodes()[0].state).toBe('unconfirmed')
    const hidden = fake.turns[1]
    fake.turns[1] = { ...hidden, outputs: [{ ...hidden.outputs[0], status: 'done', assetId: 'retry' }] }
    const before = texts()
    await controller.board.checkNode(id)
    expect(nodes().map((node) => node.assetId)).toEqual(['retry'])
    expect(texts()).toEqual(before)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    expect(fake.service.checkOutput).not.toHaveBeenCalled()
  })

  it('recovers a paid retry in the original slot even when neither its reply nor its event arrived', async () => {
    const { fake, controller, projectId, disconnect, nodes } = await openWithBoard()
    controller.board.setPrompt(draw.prompt)
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'failed' })
    const [{ id }] = nodes()
    loseReplyAndFirstLookup(fake)
    await controller.board.retryNode(id)
    await controller.saveAll()
    disconnect()
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'retry' })
    const next = await reopenBoard(fake, projectId)
    expect(next.getState().board?.history.present.nodes).toEqual([expect.objectContaining({ id, assetId: 'retry', state: undefined })])
    expect(next.getState().board?.prompt).toBe('')
    await next.board.retryNode(id)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('keeps a delayed registration on the same board after leaving and returning (edited: %s)', async (edited) => {
    const { fake, controller, projectId, disconnect } = await openWithBoard()
    const scope = {}
    const hide = showCanvas(scope, controller)
    let answer = () => undefined as void
    const register = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      const result = await register(input)
      await new Promise<void>((resolve) => { answer = resolve })
      return result
    })
    controller.board.setPrompt(draw.prompt)
    const request = controller.board.generate(draw)
    await settleWork()
    hide()
    disconnect()
    const back = canvasOf(scope) ?? createCanvasController({ notify: vi.fn() })
    const leave = showCanvas(scope, back)
    const stop = back.connect(fake.service)
    await settleWork()
    back.board.open(projectId)
    await settleWork()
    if (edited) back.board.setPrompt('第二稿')
    await settleWork()
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'late' })
    await settleWork()
    answer()
    await request
    await settleWork()
    expect(back.getState().board?.history.present.nodes).toEqual([expect.objectContaining({ assetId: 'late' })])
    expect(back.getState().board?.saveProblem).toBeUndefined()
    expect(back.getState().board?.prompt).toBe(edited ? '第二稿' : '')
    leave()
    stop()
    expect(canvasOf(scope)).toBeUndefined()
    const reopened = await reopenBoard(fake, projectId)
    expect(reopened.getState().board?.history.present.nodes.map((node) => node.assetId)).toEqual(['late'])
    expect(reopened.getState().board?.prompt).toBe(edited ? '第二稿' : '')
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('does not create an empty template or a blank project for a discarded prompt', async () => {
    const { fake, controller } = await open()
    controller.board.create()
    controller.board.setPrompt('待定')
    await controller.board.saveTemplate()
    expect(fake.service.saveTemplate).not.toHaveBeenCalled()
    controller.board.setPrompt('')
    await settleWork()
    await controller.saveAll()
    expect(controller.countUnsaved()).toBe(0)
    expect(fake.projects.size).toBe(0)
  })

  it('keeps the submission lock across a round trip before the first image order is registered, even without a draft', async () => {
    const { controller, fake, disconnect } = await open()
    const scope = {}
    const hide = showCanvas(scope, controller)
    const register = fake.service.generateImages.getMockImplementation()!
    let resume!: () => void
    const gate = new Promise<void>((resolve) => { resume = resolve })
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      await gate
      return register(input)
    })
    controller.open('image')
    controller.image.setPrompt('第一张')
    const pending = controller.image.submit()
    controller.image.setPrompt('')
    controller.open('all')
    hide()
    disconnect()
    const back = canvasOf(scope) ?? createCanvasController({ notify: vi.fn() })
    const leave = showCanvas(scope, back)
    const stop = back.connect(fake.service)
    await settleWork()
    expect(fake.turns).toHaveLength(0)
    expect(back.getState().submitting).toBe(true)
    back.open('image')
    back.image.setPrompt('第二张')
    await back.image.submit()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    resume()
    await pending
    expect(back.getState()).toMatchObject({ submitting: false, prompt: '第二张', turns: { image: [{ prompt: '第一张' }] } })
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    leave()
    stop()
  })

  it('sends one request for one click, however often it is pressed while registering', async () => {
    const { fake, controller, nodes, projectId } = await openWithBoard()
    await Promise.all([controller.board.generate(draw), controller.board.generate(draw)])
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(fake.service.generateImages).toHaveBeenCalledWith({
      clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/), projectId, prompt: '一杯咖啡', modelId: 'gpt-image-2', count: 1, ratio: '1:1', resolution: '1K', referenceAssetIds: [],
    })
    expect(nodes()).toEqual([expect.objectContaining({ state: 'running', operationId: fake.turns[0].outputs[0].outputId })])
  })

  it.each(['没有存上，请看看硬盘空间，再试一次。', '画布没有存上，备份正被占用。'])('does not pay and shows the actual save failure: %s', async (reason) => {
    const { fake, texts, controller } = await openWithBoard()
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'note', { x: 0, y: 0 })], []) }))
    fake.service.saveProject.mockResolvedValue(uiErr('WRITE_FAILED', reason))
    await controller.board.generate(draw)
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    expect(texts()).toEqual([reason + '这次没有生成。'])
  })

  it('offers to save an unlisted result without sending another generation request', async () => {
    const { fake, controller, toasts } = await openWithBoard()
    await controller.board.generate(draw)
    const customerMessage = '图片已生成，暂时没有列入「我的素材」。图片清单的备份正被占用。'
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'made', customerMessage })
    expect(toasts.at(-1)).toMatchObject({ text: customerMessage, actionLabel: '保存图片' })
    expect(fake.service.exportPictures).not.toHaveBeenCalled()
    toasts.at(-1)!.onAction!()
    await settleWork()
    expect(fake.service.exportPictures).toHaveBeenCalledWith({ assetIds: ['made'] })
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('puts the picture in its place in its own shape, also after an undo', async () => {
    const { fake, controller, nodes, projectId } = await openWithBoard()
    await controller.board.generate(draw)
    controller.board.update((history) => ({ ...history, past: [history.present], present: { ...history.present, nodes: history.present.nodes.map((node) => ({ ...node, x: 900 })) } }))
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'made' })
    await settleWork()
    expect(nodes()[0]).toMatchObject({ x: 900, assetId: 'made', state: undefined, operationId: undefined, width: 240, height: 120 })
    controller.board.update(undo)
    expect(nodes()[0]).toMatchObject({ assetId: 'made', state: undefined })
    await settleWork()
    expect(fake.projects.get(projectId)!.document.nodes[0]).not.toHaveProperty('state')
    expect(controller.getState().projects.map(({ coverAssetId }) => coverAssetId)).toEqual(['made'])
  })

  it('takes a result that arrives before the answer to the click', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    const answer = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      const result = await answer(input)
      if (result.ok) fake.settle(result.data.turnId, { status: 'done', assetId: 'quick' })
      return result
    })
    await controller.board.generate(draw)
    await settleWork()
    expect(nodes()).toEqual([expect.objectContaining({ assetId: 'quick', state: undefined })])
  })

  it('keeps a late picture for the board it belongs to after another board was opened', async () => {
    const { fake, controller, projectId } = await openWithBoard()
    await controller.board.generate(draw)
    controller.board.create()
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'late' })
    await settleWork()
    expect(controller.getState().board!.history.present.nodes).toEqual([])
    expect(fake.projects.get(projectId)!.document.nodes[0]).toMatchObject({ assetId: 'late' })
  })

  it('shows what became of the pictures that were still running when the board was closed', async () => {
    const { fake, controller, nodes } = await open()
    const node = { kind: 'image' as const, title: '图片', x: 0, y: 0, width: 240, height: 180, state: 'running' as const }
    const projectId = fake.addProject('海报', { nodes: [{ ...node, id: 'done', operationId: 'o1' }, { ...node, id: 'unsure', operationId: 'o2' }, { ...node, id: 'lost', operationId: 'o3' }], edges: [] })
    fake.turns.push({
      turnId: 't', place: 'board', projectId, createdAt: '2026-12-26T00:00:00.000Z', prompt: '', modelId: 'gpt-image-2', modelName: '', referenceAssetIds: [],
      outputs: [{ outputId: 'o1', status: 'done', assetId: 'made' }, { outputId: 'o2', status: 'unconfirmed' }],
    })
    controller.board.open(projectId)
    await settleWork()
    expect(nodes().map(({ id, state, charge, assetId }) => ({ id, state, charge, assetId }))).toEqual([
      { id: 'done', state: undefined, charge: undefined, assetId: 'made' },
      { id: 'unsure', state: 'unconfirmed', charge: undefined, assetId: undefined },
      { id: 'lost', state: 'unconfirmed', charge: undefined, assetId: undefined },
    ])
    expect(fake.service.generateImages).not.toHaveBeenCalled()
  })

  it('asks before paying again for a picture that was being made when the app closed and left no record', async () => {
    const { fake, controller, nodes, texts } = await open()
    const node = { kind: 'image' as const, title: '图片', x: 0, y: 0, width: 240, height: 180, state: 'running' as const }
    const projectId = fake.addProject('海报', { nodes: [{ ...node, id: 'lost', operationId: 'o1' }], edges: [] })
    controller.board.open(projectId)
    await settleWork()
    await controller.board.generate({ ...draw, targetId: 'lost' })
    expect(controller.getState().unresolved).toBe(true)
    controller.answerUnresolved(false)
    await settleWork()
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    await controller.board.checkNode('lost')
    expect(texts()).toEqual(['没有找到这一次的记录，请到用量明细里看有没有扣费。'])
    // 客户说了要重新生成才发，只发一次。
    await controller.board.generate({ ...draw, targetId: 'lost' })
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(nodes().map(({ state }) => state)).toEqual(['unconfirmed', 'running'])
  })

  it('says again after a restart which failed pictures cost nothing, without counting that as an edit', async () => {
    const { fake, controller, nodes } = await open()
    const node = { kind: 'image' as const, title: '图片', x: 0, y: 0, width: 240, height: 180, state: 'failed' as const }
    const projectId = fake.addProject('海报', { nodes: [{ ...node, id: 'free', operationId: 'o1' }, { ...node, id: 'unsure', operationId: 'o2' }, { ...node, id: 'poor', operationId: 'o3' }, { ...node, id: 'forgotten', operationId: 'o4' }], edges: [] })
    fake.turns.push({
      turnId: 't', place: 'board', projectId, createdAt: '2026-12-26T00:00:00.000Z', prompt: '', modelId: 'gpt-image-2', modelName: '', referenceAssetIds: [],
      outputs: [{ outputId: 'o1', status: 'failed', charge: 'not-charged' }, { outputId: 'o2', status: 'rejected', charge: 'unknown' }, { outputId: 'o3', status: 'insufficient-balance', charge: 'not-charged' }],
    })
    controller.board.open(projectId)
    await settleWork()
    expect(nodes().map(({ id, charge = 'unknown' }) => [id, charge])).toEqual([['free', 'not-charged'], ['unsure', 'unknown'], ['poor', 'not-charged'], ['forgotten', 'unknown']])
    expect(fake.service.saveProject).not.toHaveBeenCalled()
  })

  it('generates from linked words alone, and stops words that are too long before anything is sent', async () => {
    const { fake, texts, controller } = await openWithBoard()
    await controller.board.generate({ ...draw, prompt: '', linkedTexts: ['橙香'] })
    expect(fake.service.generateImages).toHaveBeenCalledWith(expect.objectContaining({ prompt: '橙香' }))
    await controller.board.generate({ ...draw, prompt: '傍晚', linkedTexts: ['字'.repeat(8_000)] })
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(texts()).toEqual(['描述太长了，连着的文字和这里写的合起来最多 8000 字。'])
  })

  it('says on the board and in the message that a picture is paid for and only needs storing', async () => {
    const { fake, texts, controller, nodes, projectId } = await openWithBoard()
    await controller.board.generate(draw)
    fake.settle(fake.turns[0].turnId, { status: 'unsaved' })
    expect(nodes()[0]).toMatchObject({ state: 'unconfirmed', unsaved: true })
    await controller.board.checkNode(nodes()[0].id)
    expect(texts().at(-1)).toBe('图片没有存下来。已经生成并扣费，重新保存不会再扣。')
    // 画布文件里不多出老版本不认得的一项。
    await controller.board.retrySave()
    expect(fake.service.saveProject.mock.lastCall![0]).toMatchObject({ projectId, document: { nodes: [expect.not.objectContaining({ unsaved: true })] } })
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'made' })
    expect(nodes()[0]).toMatchObject({ state: undefined, unsaved: undefined, assetId: 'made' })
  })

  it('checks without paying, and pays again only after the customer insists', async () => {
    const { fake, toasts, controller, nodes, projectId } = await openWithBoard()
    await controller.board.generate(draw)
    const { turnId, outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unconfirmed', customerMessage: '还没有查到结果。' })
    const nodeId = nodes()[0].id
    expect(nodes()[0].state).toBe('unconfirmed')
    await controller.board.checkNode(nodeId)
    expect(fake.service.checkOutput).toHaveBeenCalledWith({ turnId, outputId, projectId })
    expect(fake.service.generateImages).toHaveBeenCalledOnce()

    fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.board.retryNode(nodeId)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
    const [refused] = fake.service.generateImages.mock.calls[1]
    expect(refused).toMatchObject({ count: 1, retryOutputId: outputId, prompt: '一杯咖啡' })
    expect(refused).not.toHaveProperty('startNew')
    expect(controller.getState().unresolved).toBe(true)
    controller.answerUnresolved(false)
    controller.answerUnresolved(true)
    await settleWork()
    expect(controller.getState().unresolved).toBe(false)
    expect(fake.service.generateImages).toHaveBeenCalledTimes(2)

    fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.board.retryNode(nodeId)
    controller.answerUnresolved(true)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledTimes(4)
    const [insisted] = fake.service.generateImages.mock.calls[3]
    expect(insisted).toMatchObject({ startNew: true, retryOutputId: outputId })
    expect(insisted.clientRequestId).not.toBe(refused.clientRequestId)
    expect(nodes()).toEqual([expect.objectContaining({ id: nodeId, state: 'running', operationId: fake.turns[1].outputs[0].outputId })])

    fake.service.generateImages.mockResolvedValueOnce(uiErr('STILL_RUNNING', '这张还在做，做完再试。'))
    await controller.board.retryNode(nodeId)
    expect(controller.getState().unresolved).toBe(false)
    expect(toasts.at(-1)).toEqual({ text: '这张还在做，做完再试。' })
  })

  it('asks before paying again when the record of an unclear picture is not there, and sends nothing until then', async () => {
    const { fake, texts, controller, nodes } = await open()
    const projectId = fake.addProject('海报', { nodes: [{ id: 'unclear', kind: 'image', title: '咖啡', x: 0, y: 0, width: 240, height: 240, state: 'unconfirmed', operationId: 'gone' }], edges: [] })
    controller.board.open(projectId)
    await settleWork()
    await controller.board.checkNode('unclear')
    expect(texts()).toEqual(['没有找到这一次的记录，请到用量明细里看有没有扣费。'])
    const again = { ...draw, targetId: 'unclear' }
    await controller.board.generate(again)
    expect(controller.getState()).toMatchObject({ unresolved: true, submitting: false })
    controller.answerUnresolved(false)
    await controller.board.generate(again)
    expect(controller.getState().unresolved).toBe(true)
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    controller.answerUnresolved(true)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(fake.service.generateImages.mock.calls[0][0]).toMatchObject({ startNew: true, projectId, prompt: '一杯咖啡' })
    expect(fake.service.generateImages.mock.calls[0][0]).not.toHaveProperty('retryOutputId')
    expect(nodes()).toEqual([expect.objectContaining({ id: 'unclear', state: 'unconfirmed' }), expect.objectContaining({ state: 'running' })])
  })

  describe('a picture that says it is being made', () => {
    /** 关软件时还在做的一张：文件里写着正在做，它的记录也在。`answer` 换掉读记录的结果。 */
    async function openRunning(answer?: (listed: () => Promise<UiResult<readonly CanvasTurn[], CanvasErrorCode>>) => Promise<UiResult<readonly CanvasTurn[], CanvasErrorCode>>) {
      const opened = await open()
      const { fake, controller } = opened
      const projectId = fake.addProject('海报', { nodes: [{ id: 'busy', kind: 'image', title: '咖啡', x: 0, y: 0, width: 240, height: 240, state: 'running', operationId: 'o1' }], edges: [] })
      fake.turns.push({
        turnId: 't', place: 'board', projectId, createdAt: '2026-12-26T00:00:00.000Z', prompt: '一杯咖啡', modelId: 'gpt-image-2', modelName: '', referenceAssetIds: [],
        outputs: [{ outputId: 'o1', status: 'running' }],
      })
      const list = fake.service.listTurns.getMockImplementation()!
      if (answer) fake.service.listTurns.mockImplementation((input) => answer(() => list(input)))
      controller.board.open(projectId)
      await settleWork()
      return { ...opened, projectId, list, again: { ...draw, targetId: 'busy' } }
    }

    it('is paid for again only after asking when its record could not be read, and then once', async () => {
      const { fake, controller, again } = await openRunning(async () => uiErr('READ_FAILED', '没有读出来，请稍后再试。'))
      await controller.board.generate(again)
      expect(fake.service.generateImages).not.toHaveBeenCalled()
      expect(controller.getState()).toMatchObject({ unresolved: true, submitting: false })
      controller.answerUnresolved(false)
      await controller.board.generate(again)
      expect(fake.service.generateImages).not.toHaveBeenCalled()
      controller.answerUnresolved(true)
      controller.answerUnresolved(true)
      await settleWork()
      expect(fake.service.generateImages).toHaveBeenCalledOnce()
      expect(fake.service.generateImages.mock.calls[0][0]).toMatchObject({ startNew: true })
    })

    it('is asked about while its record is still being read, and no more once it is there', async () => {
      let finish = () => undefined as void
      const { fake, controller, nodes, again } = await openRunning(async (listed) => {
        await new Promise<void>((resolve) => { finish = resolve })
        return listed()
      })
      expect(nodes()[0].state).toBe('running')
      expect(nodes()[0].awaitingTurn).toBe(true)
      await controller.board.generate(again)
      expect(fake.service.generateImages).not.toHaveBeenCalled()
      expect(controller.getState().unresolved).toBe(true)
      controller.answerUnresolved(false)
      finish()
      await settleWork()
      expect(nodes()[0].awaitingTurn).toBeUndefined()
      await controller.board.generate(again)
      expect(controller.getState().unresolved).toBe(false)
      expect(fake.service.generateImages).toHaveBeenCalledOnce()
    })

    it('is not asked about when it really is being made: another one may be wanted beside it', async () => {
      const { fake, controller, nodes, again } = await openRunning()
      await controller.board.generate(again)
      await settleWork()
      expect(controller.getState().unresolved).toBe(false)
      expect(fake.service.generateImages).toHaveBeenCalledOnce()
      expect(fake.service.generateImages.mock.calls[0][0]).not.toHaveProperty('startNew')
      // 刚点出来、还在做的那一张也一样。
      await controller.board.generate({ ...draw, targetId: nodes()[1].id })
      expect(controller.getState().unresolved).toBe(false)
      expect(fake.service.generateImages).toHaveBeenCalledTimes(2)
      expect(nodes().map(({ state }) => state)).toEqual(['running', 'running', 'running'])
    })

    it('does not spin for ever when its record could not be read: looking it up reads the record again', async () => {
      const { fake, controller, nodes, texts, list } = await openRunning(async () => uiErr('READ_FAILED', '没有读出来，请稍后再试。'))
      expect(nodes()[0].state).toBe('unconfirmed')
      expect(texts()).toEqual([])
      await controller.board.checkNode('busy')
      expect(texts()).toEqual(['没有读出来，请稍后再试。'])
      expect(fake.service.checkOutput).not.toHaveBeenCalled()

      fake.service.listTurns.mockImplementation(list)
      await controller.board.checkNode('busy')
      expect(nodes()[0].state).toBe('running')
      fake.settle('t', { status: 'done', assetId: 'made' })
      expect(nodes()[0]).toMatchObject({ state: undefined, assetId: 'made' })
      expect(texts()).toEqual(['没有读出来，请稍后再试。'])
      expect(fake.service.generateImages).not.toHaveBeenCalled()
    })

    it('goes on spinning when its record is at hand and only reading it once more failed', async () => {
      const { fake, controller, nodes } = await openRunning()
      fake.service.listTurns.mockImplementation(async () => uiErr('READ_FAILED', '没有读出来，请稍后再试。'))
      await controller.checkFolder()
      expect(nodes()[0].state).toBe('running')
    })
  })

  it('asks before paying again when the record is kept under another board', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unconfirmed' })
    const again = { ...draw, targetId: nodes()[0].id }
    fake.service.generateImages.mockResolvedValueOnce(uiErr('NOT_FOUND', '没有找到这一次生成。'))
    await controller.board.generate(again)
    expect(fake.service.generateImages.mock.calls[1][0]).toMatchObject({ retryOutputId: outputId })
    expect(controller.getState().unresolved).toBe(true)
    expect(nodes()).toHaveLength(1)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledTimes(3)
    expect(fake.service.generateImages.mock.calls[2][0]).toMatchObject({ startNew: true })
    expect(fake.service.generateImages.mock.calls[2][0]).not.toHaveProperty('retryOutputId')
    expect(nodes()).toHaveLength(2)
  })

  it('puts a new picture beside one that is still unclear, asks first, and still finds the old one', async () => {
    const { fake, controller, nodes } = await openWithBoard()
    await controller.board.generate(draw)
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unconfirmed' })
    const [{ id: unclear }] = nodes()
    fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.board.generate({ ...draw, prompt: '换成茶', targetId: unclear })
    expect(fake.service.generateImages.mock.calls[1][0]).toMatchObject({ prompt: '换成茶', retryOutputId: outputId })
    expect(controller.getState().unresolved).toBe(true)
    expect(nodes()).toHaveLength(1)
    controller.answerUnresolved(true)
    await settleWork()
    expect(nodes()).toEqual([
      expect.objectContaining({ id: unclear, state: 'unconfirmed', operationId: outputId }), expect.objectContaining({ state: 'running', operationId: fake.turns[1].outputs[0].outputId }),
    ])
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'coffee' })
    expect(nodes()[0]).toMatchObject({ id: unclear, assetId: 'coffee', state: undefined })
  })

  it('does not send again when the main process gave no answer', async () => {
    const { fake, texts, controller, nodes } = await openWithBoard()
    fake.service.generateImages.mockRejectedValueOnce(new Error('ipc closed'))
    await controller.board.generate(draw)
    await settleWork()
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
    expect(texts()).toEqual(['没有得到回应，可能已经提交。请先看看有没有做出来，不要马上重做。'])
    expect(nodes()).toEqual([])
    expect(controller.getState().submitting).toBe(false)
  })
})

describe('canvas controller, single pages', () => {
  it('retries just the chosen thumbnail after a temporary failure without resending or changing the board', async () => {
    const { fake, controller } = await open()
    const project = fake.addProject('海报', savedDocument({
      nodes: [
        createNode('image', 'a', { x: 0, y: 0 }, { assetId: 'photo' }),
        createNode('video', 'b', { x: 300, y: 0 }, { assetId: 'film' }),
        createNode('image', 'c', { x: 600, y: 0 }, { assetId: 'gone' }),
        createNode('video', 'd', { x: 900, y: 0 }, { assetId: 'drive' }),
      ], edges: [],
    }))
    controller.board.open(project)
    await settleWork()
    const { getAssetImage } = fake.service
    const mediaUrl = 'xingmang-asset://canvas-video/film'
    getAssetImage.mockResolvedValueOnce(uiErr('READ_FAILED', '请重试。'))
      .mockRejectedValueOnce(new Error('ipc closed'))
      .mockResolvedValueOnce(uiErr('NOT_FOUND', '图片不在了。'))
      .mockResolvedValueOnce(uiErr('PICTURE_ELSEWHERE', '请接回硬盘。'))
    const paint = () => controller.paintBoard(controller.getState().board!.history).present.nodes
    paint()
    await settleWork()
    expect(paint().map(({ pictureProblem }) => pictureProblem)).toEqual(['unreadable', 'unreadable', 'missing', 'elsewhere'])
    await settleWork()
    expect(getAssetImage).toHaveBeenCalledTimes(4)
    getAssetImage.mockResolvedValueOnce(uiOk({ assetId: 'film', width: 720, height: 1280, dataUrl: 'data:film', video: { mediaUrl } }))
    await Promise.all([controller.retryPicture('film'), controller.retryPicture('film')])
    expect(getAssetImage).toHaveBeenCalledTimes(5)
    expect(getAssetImage).toHaveBeenLastCalledWith({ assetId: 'film', size: 'thumbnail' })
    expect(paint()[1]).toMatchObject({ mediaUrl, previewUrl: 'data:film', pictureProblem: undefined })
    expect(paint()[0].pictureProblem).toBe('unreadable')
    await controller.retryPicture('photo')
    expect(paint()[0]).toMatchObject({ previewUrl: 'data:image/png;base64,thumbnail-photo', pictureProblem: undefined })
    await settleWork()
    expect(getAssetImage).toHaveBeenCalledTimes(6)
    expect(fake.service.saveProject).not.toHaveBeenCalled()
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
  })

  it('only requests a charge check on an explicit result lookup, even after the save target expires', async () => {
    const { controller, fake } = await open()
    controller.open('image')
    controller.image.setPrompt('海报')
    await controller.image.submit()
    const { turnId, outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unsaved' })
    fake.settle(turnId, { status: 'unconfirmed' })
    await controller.image.check(turnId, outputId)
    await controller.image.check(turnId, outputId, true)
    expect(fake.service.checkOutput.mock.calls).toEqual([
      [{ turnId, outputId }],
      [{ turnId, outputId, checkCharge: true }],
    ])
    expect(fake.service.generateImages).toHaveBeenCalledOnce()
  })

  it('keeps unsaved edits reachable across a folder change even if the original cannot be reopened', async () => {
    const { fake, controller } = await open()
    controller.edit.open('photo')
    await controller.edit.submit({ tool: 'extend', prompt: '', sides: ['left'] })
    const { turnId, outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unsaved' })
    fake.service.listTurns.mockResolvedValueOnce(uiOk([]))
    await controller.checkFolder()
    expect(controller.getState().turns.edit[0]?.outputs[0].status).toBe('unsaved')
    fake.service.getAssetImage.mockResolvedValue(uiErr('PICTURE_ELSEWHERE', '原图在旧盘上。'))
    const next = createCanvasController({ notify: vi.fn() })
    next.connect(fake.service)
    next.edit.open('photo')
    await settleWork()
    expect(next.getState().edit.currentId).toBeUndefined()
    expect(next.getState().turns.edit[0].outputs[0].outputId).toBe(outputId)
    fake.service.checkOutput.mockResolvedValueOnce(uiOk({ ...fake.turns[0], outputs: [{ outputId, status: 'done', assetId: 'saved' }] }))
    await next.edit.check(outputId)
    expect(next.getState().turns.edit[0].outputs[0].assetId).toBe('saved')
    expect(fake.service.editImage).toHaveBeenCalledOnce()
    expect(fake.service.checkOutput).toHaveBeenCalledWith({ turnId, outputId })
  })

  it('retires a retry by the accepted request id and never by its prompt', async () => {
    const { controller, fake } = await open()
    controller.open('image')
    controller.image.setPrompt('海报')
    await controller.image.submit()
    const { turnId, outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'failed' })
    fake.service.generateImages.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '请先确认'))
    await controller.image.retry(turnId, outputId)
    controller.answerUnresolved(false)
    controller.image.setPrompt('海报')
    await controller.image.submit()
    expect(controller.image.redone()).toEqual(new Set())
    const generate = fake.service.generateImages.getMockImplementation()!
    fake.service.generateImages.mockImplementationOnce(async (input) => {
      await generate(input)
      throw new Error('reply lost')
    })
    await controller.image.retry(turnId, outputId)
    expect(controller.image.redone()).toEqual(new Set([outputId]))
    expect(fake.turns).toHaveLength(3)
  })

  it('clears the description only after the request was accepted', async () => {
    const { fake, texts, controller } = await open()
    controller.open('image')
    controller.image.setPrompt(' 一只猫 ')
    await controller.image.addReference()
    fake.service.generateImages.mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '这个模型暂时不能用。'))
    await controller.image.submit()
    expect(controller.getState().prompt).toBe(' 一只猫 ')
    expect(texts()).toEqual(['这个模型暂时不能用。'])
    await controller.image.submit()
    expect(fake.service.generateImages.mock.calls[1][0]).toMatchObject({ prompt: '一只猫', referenceAssetIds: [expect.any(String)] })
    expect(controller.getState()).toMatchObject({ prompt: '', references: [] })
    expect(controller.getState().turns.image).toHaveLength(1)
  })

  it('turns every way of editing into a version of the same picture', async () => {
    const { fake, controller } = await open()
    controller.edit.open('cup')
    await controller.edit.submit({ tool: 'mask', prompt: '换成蓝色', strokes: [{ tool: 'brush', width: 0.1, points: [[0.1, 0.1]] }] })
    expect(fake.service.editImage).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'cup', count: 1, recipe: { tool: 'mask', prompt: '换成蓝色', strokes: [{ tool: 'brush', width: 0.1, points: [[0.1, 0.1]] }] } }))
    expect(fake.service.editImage.mock.calls[0][0]).not.toHaveProperty('ratio')
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'blue' })
    expect(controller.getState().edit.currentId).toBe('blue')
    await controller.edit.crop({ x: 0, y: 0, width: 10, height: 10 })
    const cropped = controller.getState().edit.currentId
    expect(cropped).not.toBe('blue')
    controller.edit.undo()
    expect(controller.getState().edit.currentId).toBe('blue')
    controller.edit.undo()
    expect(controller.getState().edit.currentId).toBe('cup')
  })

  it('works on the cropped picture from then on, and goes back to the one before when asked', async () => {
    const { fake, toasts, controller } = await open()
    const box = { x: 0, y: 0, width: 10, height: 10 }
    controller.edit.open('cup', 'crop')
    await Promise.all([controller.edit.crop(box), controller.edit.crop(box)])
    expect(fake.service.cropPicture).toHaveBeenCalledOnce()
    const cropped = controller.getState().edit.currentId!
    expect(cropped).not.toBe('cup')
    expect(controller.getState().edit).toMatchObject({ cropping: false, local: [{ fromId: 'cup', assetId: cropped, tool: 'crop' }] })
    await controller.edit.download()
    expect(fake.service.exportPictures).toHaveBeenLastCalledWith({ assetIds: [cropped] })
    await controller.edit.submit({ tool: 'background', prompt: '海边' })
    expect(fake.service.editImage).toHaveBeenLastCalledWith(expect.objectContaining({ assetId: cropped }))

    controller.edit.recrop()
    expect(controller.getState().edit.currentId).toBe('cup')
    controller.edit.recrop()
    expect(controller.getState().edit.currentId).toBe('cup')

    await controller.edit.crop(box)
    const again = controller.getState().edit.currentId
    const undo = toasts.at(-1)
    expect(undo).toMatchObject({ text: '已裁剪', actionLabel: '撤销' })
    undo?.onAction?.()
    expect(controller.getState().edit.currentId).toBe('cup')
    controller.edit.openVersion(cropped)
    undo?.onAction?.()
    expect([cropped, again]).toContain(controller.getState().edit.currentId)
    expect(controller.getState().edit.currentId).toBe(cropped)
  })

  it('goes to the edited picture even when it is ready before the click is answered', async () => {
    const { fake, controller } = await open()
    controller.edit.open('photo')
    await settleWork()
    const answer = fake.service.editImage.getMockImplementation()!
    fake.service.editImage.mockImplementationOnce(async (input) => {
      const result = await answer(input)
      fake.settle(input.clientRequestId, { status: 'done', assetId: 'evening' })
      return result
    })
    await controller.edit.submit({ tool: 'mask', prompt: '改成傍晚', strokes: [] })
    await settleWork()
    expect(controller.getState().edit.currentId).toBe('evening')
    expect(fake.service.editImage).toHaveBeenCalledTimes(1)
  })

  it('says the picture could not be cropped and stays on it', async () => {
    const { fake, texts, controller } = await open()
    controller.edit.open('cup', 'crop')
    fake.service.cropPicture.mockResolvedValueOnce(uiErr('PICTURE_UNSUPPORTED', '这张图片的格式暂时不能裁剪，请换成 PNG 或 JPG。'))
    await controller.edit.crop({ x: 0, y: 0, width: 10, height: 10 })
    expect(controller.getState().edit).toMatchObject({ currentId: 'cup', cropping: false, local: [] })
    expect(texts()).toEqual(['这张图片的格式暂时不能裁剪，请换成 PNG 或 JPG。'])
  })

  it.each([
    ['PICTURE_ELSEWHERE', '请接回原来那块硬盘。'],
    ['FOLDER_NOT_READY', '正在更换素材文件夹，请稍后再试。'],
    ['PICTURE_UNSUPPORTED', '图片过大，请换一张。'],
    ['READ_FAILED', '没有读出这张图片，请重试。'],
    ['NOT_FOUND', '没有找到这张图片。'],
  ] as const)('explains an unavailable edit preview (%s) and can open it once it is readable', async (code, reason) => {
    const { fake, controller, texts } = await open()
    fake.service.getAssetImage.mockResolvedValueOnce(uiErr(code, reason))
    controller.edit.open('cup')
    await settleWork()
    expect(texts()).toEqual([reason])
    expect(controller.getState().edit.currentId).toBeUndefined()
    controller.edit.open('cup')
    await settleWork()
    expect(controller.getState().edit.currentId).toBe('cup')
    expect(texts()).toEqual([reason])
    expect(fake.service.editImage).not.toHaveBeenCalled()
  })

  it('redoes one failed edit with what was drawn, and asks to redo it by hand once that is gone', async () => {
    const { fake, texts, controller } = await open()
    controller.edit.open('cup')
    await controller.edit.submit({ tool: 'extend', prompt: '', sides: ['left'] })
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'not-charged' })
    await controller.edit.retry(outputId)
    expect(fake.service.editImage.mock.calls[1][0]).toMatchObject({ assetId: 'cup', count: 1, retryOutputId: outputId, recipe: { tool: 'extend', prompt: '', sides: ['left'] } })
    await controller.edit.retry('someone-else')
    expect(fake.service.editImage).toHaveBeenCalledTimes(2)
    expect(texts()).toEqual(['上次的设置没有留下来，请重新选好再生成。'])
  })

  it('finds the result of local work even when it is finished before its number arrives', async () => {
    const { fake, controller } = await open()
    controller.edit.open('cup')
    fake.service.cutoutPicture.mockImplementationOnce(async () => {
      fake.emit({ type: 'local-work-finished', sessionRevision: 1, workId: 'fast', asset: sampleAsset('cut') })
      return uiOk({ workId: 'fast' })
    })
    await controller.edit.submit({ tool: 'cutout' })
    expect(controller.getState().edit).toMatchObject({ currentId: 'cut', tool: 'cutout', cutout: { running: false } })
  })

  it('downloads the enlarged picture once it is ready and keeps the reason when it is not', async () => {
    const { fake, controller } = await open()
    controller.upscale.choose('cup')
    await controller.upscale.start(4)
    expect(controller.getState().upscale.running).toBe(true)
    fake.emit({ type: 'local-work-finished', sessionRevision: 1, workId: (await fake.service.upscalePicture.mock.results[0].value).data.workId, asset: sampleAsset('large') })
    await settleWork()
    expect(fake.service.exportPictures).toHaveBeenCalledWith({ assetIds: ['large'] })
    expect(controller.getState().upscale.enlarged).toMatchObject({ assetId: 'large', width: 800, height: 400 })
    await controller.upscale.start(2)
    expect(controller.getState().upscale.enlarged).toBeUndefined()
    fake.emit({ type: 'local-work-finished', sessionRevision: 1, workId: (await fake.service.upscalePicture.mock.results[1].value).data.workId, customerMessage: '显存不够。' })
    expect(controller.getState().upscale).toMatchObject({ assetId: 'cup', running: false, problem: '显存不够。' })
  })

  it('never shows an enlarged picture beside another one that was chosen meanwhile', async () => {
    const { fake, texts, controller } = await open()
    const finish = async (index: number, change: Partial<Extract<CanvasDomainEvent, { type: 'local-work-finished' }>>) => {
      fake.emit({ type: 'local-work-finished', sessionRevision: 1, workId: (await fake.service.upscalePicture.mock.results[index].value).data.workId, ...change })
      await settleWork()
    }
    controller.upscale.choose('cup')
    await controller.upscale.start(4)
    controller.upscale.choose('shoe')
    expect(controller.getState().upscale).toMatchObject({ assetId: 'shoe', running: true })
    await finish(0, { asset: sampleAsset('large') })
    expect(controller.getState().upscale).toEqual({ assetId: 'shoe', running: false })
    expect(fake.service.exportPictures).toHaveBeenCalledWith({ assetIds: ['large'] })
    await controller.upscale.start(4)
    controller.upscale.choose('cup')
    await finish(1, { customerMessage: '显存不够。' })
    expect(controller.getState().upscale).toEqual({ assetId: 'cup', running: false })
    expect(texts().at(-1)).toBe('显存不够。')
  })

  it('says how many pictures were stored and taken in when some were not', async () => {
    const { fake, texts, controller } = await open()
    fake.service.exportPictures.mockResolvedValueOnce(uiOk({ saved: 3, failed: 2 }))
    await controller.assets.download('cup')
    fake.service.importPictures.mockResolvedValueOnce(uiOk({ assets: [sampleAsset('a')], skipped: 2 }))
    await controller.assets.upload()
    controller.board.create()
    fake.service.importPictureBytes.mockResolvedValueOnce(uiErr('PICTURE_UNSUPPORTED', '“a.gif”打不开，请换成 PNG、JPG 或 WebP 再试。'))
    await controller.board.importPictures([new File(['x'], 'a.gif', { type: 'image/gif' }), new File(['x'], 'b.png', { type: 'image/png' })], { x: 0, y: 0 })
    expect(texts()).toEqual([
      '已保存 3 张，还有 2 张没有存成', '有 2 张没有加进来。只能放 PNG、JPG 或 WebP，每张 64 MB 以内。', '“a.gif”打不开，请换成 PNG、JPG 或 WebP 再试。',
    ])
  })

  it('opens one file window however often the upload is pressed, and another once that one is closed', async () => {
    const { fake, controller } = await open()
    let close: () => void = () => undefined
    fake.service.importPictures.mockImplementationOnce(() => new Promise((resolve) => { close = () => resolve(uiErr('CANCELLED', '没有选图片。')) }))
    const first = controller.assets.upload()
    await Promise.all([controller.assets.upload(), controller.edit.pick(), controller.image.addReference()])
    expect(fake.service.importPictures).toHaveBeenCalledTimes(1)
    close()
    await first
    await controller.edit.pick()
    expect(fake.service.importPictures).toHaveBeenCalledTimes(2)
  })

  it('can pick again after reading the chosen files broke', async () => {
    const { fake, controller } = await open()
    fake.service.importPictures.mockRejectedValueOnce(new Error('broken'))
    await controller.assets.upload()
    await controller.assets.upload()
    expect(fake.service.importPictures).toHaveBeenCalledTimes(2)
  })

  // 拖进来一张空的图，以前说的是“图片太大了”。
  it('says which dropped picture is empty, too large or unreadable, and still takes in the others', async () => {
    const { fake, texts, controller } = await open()
    controller.board.create()
    const at = { x: 0, y: 0 }
    const good = new File(['x'], 'good.png', { type: 'image/png' })
    const empty = new File([], 'empty.png', { type: 'image/png' })
    const large = new File(['x'], 'large.png', { type: 'image/png' })
    Object.defineProperty(large, 'size', { value: 64 * 1024 * 1024 + 1 })
    const locked = new File(['x'], 'locked.png', { type: 'image/png' })
    Object.defineProperty(locked, 'arrayBuffer', { value: async () => { throw new Error('locked') } })
    for (const files of [[empty], [large], [locked], [good, empty], [empty, good, large, locked], [empty, large, locked]]) await controller.board.importPictures(files, at)
    expect(texts()).toEqual([
      '“empty.png”是空文件，没有内容。',
      '“large.png”超过 64 MB，请更换较小的图片。',
      '“locked.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。',
      '“empty.png”是空文件，没有内容。',
      '“empty.png”等 3 张打不开。',
      '“empty.png”是空文件，没有内容。“large.png”超过 64 MB，请更换较小的图片。',
    ])
    expect(fake.service.importPictureBytes).toHaveBeenCalledTimes(2)
  })

  it('passes on why a picked picture was left out', async () => {
    const { fake, texts, controller } = await open()
    fake.service.importPictures.mockResolvedValueOnce(uiOk({ assets: [sampleAsset('a')], skipped: 1, skippedReason: '“b.png”是空文件，没有内容。' }))
    await controller.assets.upload()
    expect(texts()).toEqual(['“b.png”是空文件，没有内容。'])
  })

  describe('a board that is full', () => {
    const maximum = 500
    async function openAlmostFull(count: number) {
      const opened = await open()
      const { fake, controller } = opened
      const node = { kind: 'text' as const, title: '文字', x: 0, y: 0, width: 200, height: 88, text: '' }
      const projectId = fake.addProject('海报', { nodes: Array.from({ length: count }, (_, index) => ({ ...node, id: `n${index}` })), edges: [] })
      controller.board.open(projectId)
      await settleWork()
      return { ...opened, stored: () => fake.projects.get(projectId)!.document.nodes.length }
    }
    const files = (count: number) => Array.from({ length: count }, (_, index) => new File(['x'], `${index}.png`, { type: 'image/png' }))

    it('takes no more pictures from files, from dropping or from the library, and says so', async () => {
      const { fake, controller, nodes, texts } = await openAlmostFull(maximum)
      fake.assets.push(sampleAsset('cup'))
      await controller.board.importPictures(undefined, { x: 0, y: 0 })
      await controller.board.importPictures(files(1), { x: 0, y: 0 })
      await controller.assets.addToBoard('cup')
      await settleWork()
      expect(nodes()).toHaveLength(maximum)
      expect(fake.service.saveProject).not.toHaveBeenCalled()
      // 放不下就不叫客户挑文件，也不往素材里白存一份。
      expect(fake.service.importPictures).not.toHaveBeenCalled()
      expect(fake.service.importPictureBytes).not.toHaveBeenCalled()
      expect(texts()).toEqual(Array.from({ length: 3 }, () => '一张画布最多放 500 项，可以新建一张画布继续'))
    })

    it('puts down what still fits and says where the rest is', async () => {
      const { fake, controller, nodes, texts, stored } = await openAlmostFull(maximum - 2)
      fake.service.importPictures.mockResolvedValueOnce(uiOk({ assets: ['a', 'b', 'c'].map((id) => sampleAsset(id)), skipped: 1 }))
      await controller.board.importPictures(undefined, { x: 0, y: 0 })
      await settleWork()
      expect(nodes().slice(-2).map(({ assetId }) => assetId)).toEqual(['a', 'b'])
      expect(stored()).toBe(maximum)
      expect(texts()).toEqual(['有 1 张没有加进来。只能放 PNG、JPG 或 WebP，每张 64 MB 以内。画布放满了，还有 1 张没有放上来，在「我的素材」里能找到。'])
    })

    it('does not go past the limit when deleted items are taken back', async () => {
      const { controller, nodes, texts, stored } = await openAlmostFull(maximum)
      controller.board.update((history) => ({ ...history, past: [history.present], present: removeNodes(history.present, new Set(['n0'])) }))
      await controller.board.importPictures(files(1), { x: 0, y: 0 })
      await settleWork()
      expect(nodes()).toHaveLength(maximum)
      controller.board.update((history) => restoreRemoved(history, new Set(['n0'])))
      await settleWork()
      expect(nodes()).toHaveLength(maximum)
      expect(stored()).toBe(maximum)
      expect(texts()).toEqual(['一张画布最多放 500 项，可以新建一张画布继续'])
      expect(controller.getState().board!.saveProblem).toBeUndefined()
    })
  })

  it('brings a deleted picture back when the customer takes it back', async () => {
    const { fake, toasts, controller } = await open()
    fake.assets.push(sampleAsset('a'), sampleAsset('b'))
    controller.open('assets')
    await settleWork()
    controller.assets.open('a')
    await controller.assets.remove('a')
    expect(controller.getState()).toMatchObject({ openAssetId: 'b', assets: [{ assetId: 'b' }] })
    expect(toasts.at(-1)).toMatchObject({ text: '已删除', actionLabel: '撤销' })
    toasts.at(-1)?.onAction?.()
    await settleWork()
    expect(fake.service.restoreAsset).toHaveBeenCalledWith({ assetId: 'a' })
    expect(controller.getState().assets.map(({ assetId }) => assetId)).toEqual(['a', 'b'])
  })

  it('brings back every picture of one go when the newest notice is taken back, and only those', async () => {
    const { fake, toasts, controller } = await open()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    fake.assets.push(...['a', 'b', 'c', 'd'].map((id) => sampleAsset(id)))
    controller.open('assets')
    await settleWork()
    await controller.assets.remove('a')
    clock.mockReturnValue(20_000)
    await controller.assets.remove('b')
    clock.mockReturnValue(22_000)
    await controller.assets.remove('c')
    expect(toasts.at(-1)).toMatchObject({ text: '已删除 2 个素材', actionLabel: '撤销' })
    expect(toasts.at(-1)?.actionGroup).toBeDefined()
    expect(toasts.at(-1)?.actionGroup).toBe(toasts.at(-2)?.actionGroup)
    expect(toasts.at(-1)?.actionGroup).not.toBe(toasts.at(-3)?.actionGroup)
    toasts.at(-1)?.onAction?.()
    await settleWork()
    expect(fake.service.restoreAsset.mock.calls).toEqual([[{ assetId: 'b' }], [{ assetId: 'c' }]])
    await controller.assets.remove('d')
    expect(toasts.at(-1)).toMatchObject({ text: '已删除', actionLabel: '撤销' })
    expect(toasts.at(-1)?.actionGroup).not.toBe(toasts.at(-2)?.actionGroup)
    clock.mockRestore()
  })

  it('asks about a failed kit picture without offering a result lookup that cannot help', async () => {
    const { fake, controller } = await open()
    await controller.kit.pick('product')
    await controller.kit.generate(['main'])
    fake.settle(fake.turns[0].turnId, { status: 'failed', charge: 'unknown' })
    fake.service.generateKit.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '请核对。'))
    await controller.kit.generate(['main'])
    expect(controller.getState().unresolved).toBe('failed')
    controller.answerUnresolved(false)
    expect(fake.turns).toHaveLength(1)
  })

  it('can still look up an earlier kit picture after a newer one was made, and says where it is', async () => {
    const { fake, texts, controller } = await open()
    await controller.kit.pick('product')
    await controller.kit.generate(['main'])
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'unconfirmed' })
    fake.service.generateKit.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.kit.generate(['main', 'poster'])
    expect(controller.getState().unresolved).toBe(true)
    expect(fake.turns).toHaveLength(1)
    controller.answerUnresolved(true)
    await settleWork()
    expect(fake.service.generateKit).toHaveBeenLastCalledWith(expect.objectContaining({ startNew: true, items: ['main', 'poster'] }))
    fake.settle(fake.turns[1].turnId, { status: 'done', assetId: 'new-main' })
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'old-main' })
    await controller.kit.check(outputId)
    expect(fake.service.checkOutput).toHaveBeenLastCalledWith({ turnId: fake.turns[0].turnId, outputId })
    expect(texts()).toEqual(['找到了，这张图片在「我的素材」里'])
  })

  it('targets just the queued kit output and ignores late answers for other pictures', async () => {
    const { fake, controller } = await open()
    await controller.kit.pick('product')
    await controller.kit.generate(['main', 'poster'])
    const [{ turnId, outputs }] = fake.turns
    const waiting = fake.settle(turnId, { status: 'queued' }, 1)
    const { outputId } = outputs[1]
    fake.service.stopTurn.mockImplementationOnce(async () => {
      fake.settle(turnId, { status: 'done', assetId: 'first' })
      return uiOk({ ...waiting, outputs: [outputs[0], { ...outputs[1], status: 'failed', charge: 'not-charged', cancelled: true }] })
    })
    await controller.kit.cancel(outputs[0].outputId)
    await controller.kit.cancel(outputId)
    expect(fake.service.stopTurn).toHaveBeenCalledExactlyOnceWith({ turnId, outputId })
    expect(controller.getState().turns.kit[0].outputs).toMatchObject([{ status: 'done', assetId: 'first' }, { status: 'failed', cancelled: true }])
    expect(fake.service.generateKit).toHaveBeenCalledTimes(1)
  })

  it('shows the newest picture of each kind for the chosen product', async () => {
    const { fake, controller } = await open()
    await controller.kit.pick('product')
    const { productId } = controller.getState().kit
    await controller.kit.generate(['main', 'poster'])
    expect(fake.service.generateKit).toHaveBeenCalledWith(expect.objectContaining({ productAssetId: productId, items: ['main', 'poster'], modelId: 'gpt-image-2', resolution: '1K' }))
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'main-picture' })
    await controller.kit.downloadAll()
    expect(fake.service.exportPictures).toHaveBeenCalledWith({ assetIds: ['main-picture'] })
  })

  it('puts a picture from another page beside what is already on the latest board', async () => {
    const { fake, controller, nodes } = await open()
    fake.addProject('海报', { nodes: [{ id: 'note', kind: 'text', title: '文字', x: 0, y: 0, width: 200, height: 80 }], edges: [] })
    controller.open('all')
    await settleWork()
    await controller.assets.addToBoard('cup')
    expect(controller.getState()).toMatchObject({ section: 'board', board: { name: '海报' } })
    expect(nodes()[1]).toMatchObject({ assetId: 'cup' })
    expect(nodes()[1].x).toBeGreaterThan(200)
  })

  it('warns once before the library fills up without making the customer leave the drawing page', async () => {
    const { controller, texts, fake } = await open()
    controller.open('image')
    for (const remaining of [50, 49, 1, 0]) {
      fake.emit({ type: 'assets-changed', sessionRevision: 1, capacity: { remaining, limit: 5_000 } })
    }
    expect(texts()).toEqual([expect.stringContaining('还可添加 50 个'), expect.stringContaining('素材已满')])
    expect(controller.getState().section).toBe('image')
    expect(fake.service.listAssets).not.toHaveBeenCalled()
  })

  it('searches beyond the visible page, ignores late answers and keeps both filters while paging', async () => {
    const { fake, controller } = await open()
    controller.open('assets')
    await settleWork()
    let finish = () => {}
    fake.service.listAssets.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(uiOk({ assets: [sampleAsset('late')] }))
    }))
    const old = controller.assets.search({ search: '旧' })
    const query = { search: '日落', kind: 'video' as const }
    const capacity = { remaining: 2, limit: 5_000 }
    fake.service.listAssets.mockResolvedValueOnce(uiOk({ assets: [sampleAsset('one')], nextCursor: 'one', capacity }))
    await controller.assets.search(query)
    expect(fake.service.listAssets).toHaveBeenLastCalledWith({ ...query, limit: 60 })
    finish()
    await old
    expect(controller.getState()).toMatchObject({ assets: [{ assetId: 'one' }], assetCapacity: capacity })
    fake.service.listAssets.mockResolvedValueOnce(uiOk({ assets: [sampleAsset('last')], capacity }))
    await controller.assets.more()
    expect(fake.service.listAssets).toHaveBeenLastCalledWith({ ...query, limit: 60, cursor: 'one' })
    expect(controller.getState().assets.map(({ assetId }) => assetId)).toEqual(['one', 'last'])
    await controller.assets.search({ search: '  ' })
    expect(fake.service.listAssets).toHaveBeenLastCalledWith({ limit: 60 })
    expect(controller.getState().assetCapacity).toBeUndefined()
  })

  it('reaches the last asset beyond page seventeen and can refresh without losing it', async () => {
    const { fake, controller } = await open()
    fake.assets.push(...Array.from({ length: 5_000 }, (_, index) => sampleAsset(`a${index}`)))
    controller.open('assets')
    await settleWork()
    for (let i = 1; i < 84; i++) await controller.assets.more()
    expect(controller.getState().assets).toHaveLength(5_000)
    expect(controller.getState().assetsCursor).toBeUndefined()
    fake.assets[4999] = sampleAsset('last')
    fake.emit({ type: 'assets-changed', sessionRevision: 1 })
    await vi.waitFor(() => expect(controller.getState().assets.at(-1)?.assetId).toBe('last'))
  })

  it('reads the pictures page by page and keeps what was already shown when something changes', async () => {
    const { fake, controller } = await open()
    fake.assets.push(...Array.from({ length: 130 }, (_, index) => sampleAsset(`a${index}`)))
    controller.open('assets')
    await settleWork()
    const listed = () => controller.getState().assets.map(({ assetId }) => assetId)
    expect(listed()).toHaveLength(60)
    await Promise.all([controller.assets.more(), controller.assets.more()])
    expect(listed()).toHaveLength(120)
    fake.assets.unshift(sampleAsset('new'))
    fake.emit({ type: 'assets-changed', sessionRevision: 1 })
    await settleWork()
    expect(listed()).toEqual(fake.assets.slice(0, 120).map(({ assetId }) => assetId))
    await controller.assets.more()
    expect(listed()).toEqual(fake.assets.map(({ assetId }) => assetId))
    expect(controller.getState().assetsCursor).toBeUndefined()
  })

  it('says nothing when the customer closes the file window', async () => {
    const { fake, texts, controller } = await open()
    fake.service.importPictures.mockResolvedValue(uiErr('CANCELLED', '没有选图片。'))
    await controller.image.addReference()
    await controller.kit.pick('product')
    expect(texts()).toEqual([])
  })
})

describe('canvas controller, sign-in', () => {
  it('after a renewal reads what it missed and stores what was waiting through the new interface', async () => {
    const { fake, controller, disconnect, nodes } = await open()
    const projectId = fake.addProject('海报')
    controller.board.open(projectId)
    await settleWork()
    await controller.board.generate(draw)
    await settleWork()
    disconnect()
    expect(fake.listeners.size).toBe(0)
    fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'missed' })
    expect(nodes()[0].state).toBe('running')
    controller.connect({ ...fake.service })
    await settleWork()
    expect(nodes()[0]).toMatchObject({ assetId: 'missed', state: undefined })
    expect(fake.projects.get(projectId)!.document.nodes[0]).toMatchObject({ assetId: 'missed' })
  })

  it('saves a board that never got stored once the sign-in is renewed', async () => {
    const { fake, controller, disconnect } = await open()
    fake.service.createProject.mockResolvedValue(uiErr('WRITE_FAILED', '没有存上'))
    controller.board.create()
    controller.board.update((history) => ({ ...history, present: addNodes(history.present, [createNode('text', 'note', { x: 0, y: 0 }, { text: '过期时写的' })], []) }))
    await settleWork()
    expect(controller.getState().board).toMatchObject({ projectId: undefined, saveProblem: 'failed' })
    disconnect()
    await settleWork()
    const renewed = createFakeCanvas()
    controller.connect(renewed.service)
    await settleWork()
    expect(controller.getState().board!.saveProblem).toBeUndefined()
    expect([...renewed.projects.values()].map(({ document }) => document.nodes.map(({ id }) => id))).toEqual([['note']])
  })

  it('never lets an older answer undo a picture that finished while everything was being read again', async () => {
    const { fake, controller, disconnect } = await open()
    controller.open('image')
    controller.image.setPrompt('水面')
    await controller.image.submit()
    controller.board.create()
    await controller.board.generate(draw)
    await settleWork()
    disconnect()
    const [first, second] = fake.turns
    const older = [...fake.turns]
    const answers: (() => void)[] = []
    fake.service.listTurns.mockImplementation(({ place }) => new Promise((resolve) => { answers.push(() => resolve(uiOk(older.filter((turn) => turn.place === place)))) }))
    controller.connect({ ...fake.service })
    await settleWork()
    expect(answers).toHaveLength(2)
    fake.settle(first.turnId, { status: 'done', assetId: 'made-1' })
    fake.settle(second.turnId, { status: 'done', assetId: 'made-2' })
    for (const answer of answers) answer()
    await settleWork()
    expect(controller.getState().turns.image[0].outputs[0]).toMatchObject({ status: 'done', assetId: 'made-1' })
    expect(controller.getState().board!.history.present.nodes[0]).toMatchObject({ assetId: 'made-2', state: undefined })
  })

  it('ignores what the old interface still answers', async () => {
    const { fake, controller } = await open()
    let answer!: (value: ReturnType<typeof uiOk<never[]>>) => void
    fake.service.listProjects.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    controller.open('all')
    const next = createFakeCanvas()
    next.addProject('新的')
    controller.connect(next.service)
    await settleWork()
    answer(uiOk([]))
    await settleWork()
    expect(controller.getState().projects.map(({ name }) => name)).toEqual(['新的'])
  })

  it('offers to try again when even the start could not be read', async () => {
    const fake = createFakeCanvas()
    fake.service.getOverview.mockResolvedValueOnce(uiErr('READ_FAILED', '没有读出来，请稍后再试。'))
    const controller = createCanvasController({ notify: vi.fn() })
    controller.connect(fake.service)
    await settleWork()
    expect(controller.getState().problem).toBe('没有读出来，请稍后再试。')
    expect(controller.getState().overview).toBeUndefined()
    controller.retry()
    await settleWork()
    expect(controller.getState()).toMatchObject({ problem: undefined, overview: { folderReady: true } })
  })
})

describe('canvas prompts', () => {
  it('still finishes saving a new prompt requested before the canvas closed', async () => {
    const { controller, fake, disconnect } = await open()
    controller.prompts.save('晚霞')
    disconnect()
    await settleWork()
    expect(fake.service.savePrompt).toHaveBeenCalledExactlyOnceWith({ title: '晚霞', text: '晚霞', category: '我的' })
  })

  it('restores in place on the same login without writing to a replacement session', async () => {
    const own = { promptId: 'own', origin: 'mine', title: '星空', text: '一片星空', category: '我的', favorite: true } as const
    const first = { ...own, promptId: 'first', text: '云海' }
    const saved = { ...own, promptId: 'new' }
    for (const replace of [false, true]) {
      const { fake, controller, disconnect, toasts } = await open()
      fake.service.listPrompts.mockResolvedValueOnce(uiOk({ prompts: [first, own] }))
      controller.open('prompts')
      await settleWork()
      controller.prompts.remove(own.promptId)
      await settleWork()
      const undo = toasts.at(-1)!
      expect(undo.actionLabel).toBe('撤销')
      disconnect()
      const other = createFakeCanvas()
      const service = replace ? other.service : fake.service
      service.listPrompts.mockResolvedValue(uiOk({ prompts: [first] }))
      service.savePrompt.mockResolvedValueOnce(uiOk(saved))
      const stop = controller.connect(service)
      controller.open('prompts')
      await settleWork()
      undo.onAction?.()
      await settleWork()
      expect(other.service.savePrompt).not.toHaveBeenCalled()
      expect(fake.service.savePrompt).toHaveBeenCalledTimes(replace ? 0 : 1)
      expect(controller.getState().prompts.prompts).toEqual(replace ? [first] : [first, saved])
      stop()
    }
  })

  it('finishes undo in the library opened while the previous page was restoring a prompt', async () => {
    const { fake, controller, toasts, disconnect } = await open()
    const mine = { promptId: 'first', origin: 'mine', title: '雨巷', text: '小雨', category: '我的', favorite: true } as const
    const restored = { ...mine, promptId: 'restored' }
    let finish = () => undefined as void
    fake.service.listPrompts.mockResolvedValueOnce(uiOk({ prompts: [mine] }))
    fake.service.savePrompt.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return uiOk(restored)
    })
    controller.open('prompts')
    await settleWork()
    controller.prompts.remove(mine.promptId)
    await settleWork()
    disconnect()
    toasts.at(-1)?.onAction?.()
    await settleWork()
    expect(fake.service.savePrompt).toHaveBeenCalledOnce()
    const back = createCanvasController({ notify: vi.fn() })
    const stop = back.connect(fake.service)
    back.open('prompts')
    await settleWork()
    fake.service.listPrompts.mockResolvedValue(uiOk({ prompts: [restored] }))
    finish()
    await settleWork()
    expect(back.getState().prompts.prompts).toEqual([restored])
    stop()
  })

  it('puts a prompt from the library on the board as a selected text and never generates', async () => {
    const { controller, fake, nodes, texts } = await open()
    controller.open('prompts')
    await settleWork()
    expect(fake.service.listPrompts).toHaveBeenCalledTimes(1)
    await controller.prompts.use('暖橙背景，橙子切片')
    await settleWork()
    const { section, arrivedNodeId } = controller.getState()
    expect(section).toBe('board')
    expect(nodes()).toMatchObject([{ id: arrivedNodeId, kind: 'text', text: '暖橙背景，橙子切片' }])
    expect(texts()).toEqual(['已添加到画布，点「生成」才会出图'])
    expect(fake.service.generateImages).not.toHaveBeenCalled()
    // 离开再回来，不再替客户选中它。
    controller.open('all')
    controller.open('board')
    expect(controller.getState().arrivedNodeId).toBeUndefined()
  })

  it('reads the prompts when the assistant opens, and again when the folder changes', async () => {
    const { controller, fake } = await open()
    controller.prompts.toggleAssistant(true)
    await settleWork()
    expect(controller.getState()).toMatchObject({ assistantOpen: true, prompts: { prompts: [] } })
    controller.prompts.toggleAssistant(false)
    await controller.checkFolder()
    await settleWork()
    expect(fake.service.listPrompts).toHaveBeenCalledTimes(2)
  })
})

describe('canvas controller, video', () => {
  const videoOptions: CanvasGenerationOptions = {
    image: [],
    video: [
      { id: 'minimax', name: 'MiniMax', logo: 'minimax', lastFrame: true, models: [{ id: 'minimax-h3-base', name: 'H3 Base', resolutions: ['480p', '720p'], tasks: ['video'] }] },
      { id: 'grok', name: 'Grok', logo: 'grok', models: [{ id: 'grok-imagine-video', name: 'Grok Imagine Video', resolutions: [], tasks: ['video'] }] },
    ],
  }
  const mediaUrl = 'xingmang-asset://canvas-video/film'

  async function openVideo() {
    const capture = vi.fn<NonNullable<CanvasControllerOptions['capture']>>(async () => new Uint8Array([1, 2, 3]))
    const opened = await open((fake) => {
      fake.service.getGenerationOptions.mockResolvedValue(uiOk(videoOptions))
      fake.service.getAssetImage.mockImplementation(async ({ assetId }) => uiOk({
        assetId, dataUrl: `data:image/png;base64,${assetId}`, width: 720, height: 1280, ...(assetId === 'film' ? { video: { mediaUrl, durationSeconds: 5.04 } } : {}),
      }))
    }, capture)
    opened.controller.open('video')
    await settleWork()
    /** One clip that is already there. */
    async function made() {
      opened.controller.video.setPrompt('跑鞋慢慢旋转')
      await opened.controller.video.submit()
      const [turn] = opened.fake.turns
      opened.fake.settle(turn.turnId, { status: 'done', assetId: 'film' })
      opened.controller.clip('film')
      await settleWork()
      return { turnId: turn.turnId, outputId: turn.outputs[0].outputId }
    }
    return { ...opened, capture, made }
  }

  it('retains the chosen video settings after a partial group read and never submits on retry', async () => {
    const { controller, fake } = await openVideo()
    controller.video.setPrompt('日落')
    controller.select('video', { providerId: 'grok', modelIds: {}, amount: 10, ratio: '9:16' })
    const { selections } = controller.getState()
    fake.service.getGenerationOptions.mockResolvedValueOnce(uiOk({
      image: [], video: [], videoGroupsIncomplete: true, videoUnavailable: '有一组没读到，点一下重试。',
    }))
    await controller.checkFolder()
    expect(controller.getState()).toMatchObject({ optionsFailure: 'video', selections })
    controller.retryOptions()
    await settleWork()
    expect(controller.getState()).toMatchObject({ options: videoOptions, selections, videoPrompt: '日落' })
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
  })

  it('waits for the chosen video provider instead of silently using a different verified provider', async () => {
    const { controller, fake } = await openVideo()
    controller.video.setPrompt('夕阳')
    controller.select('video', { ...controller.getState().selections.video, providerId: 'grok' })
    const { video } = controller.getState().selections
    fake.service.getGenerationOptions.mockResolvedValueOnce(uiOk({
      image: [], video: [videoOptions.video[0]], videoGroupsIncomplete: true,
    }))
    await controller.checkFolder()
    await controller.video.submit()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
    controller.select('video', { ...controller.getState().selections.video, amount: 10 })
    expect(controller.getState().selections.video).toEqual({ ...video, amount: 10 })
    controller.retryOptions()
    await settleWork()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
    await controller.video.submit()
    expect(fake.service.generateVideo.mock.calls[0][0]).toMatchObject({ modelId: 'grok-imagine-video', prompt: '夕阳', seconds: 10 })
  })

  it('sends what was chosen, once per click, and clears the description only when it was accepted', async () => {
    const { fake, controller } = await openVideo()
    const { video } = controller
    await video.submit()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
    controller.select('video', { ...controller.getState().selections.video, ratio: '9:16', amount: 10, resolution: '720p' })
    await video.addFrame()
    await video.addFrame()
    const [first, last] = controller.getState().frames
    video.setPrompt(' 跑鞋慢慢旋转 ')
    fake.service.generateVideo.mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '这个模型现在用不了。'))
    await video.submit()
    expect(controller.getState()).toMatchObject({ videoPrompt: ' 跑鞋慢慢旋转 ', frames: [first, last] })
    fake.service.generateVideo.mockClear()
    await Promise.all([video.submit(), video.submit(), video.submit()])
    expect(fake.service.generateVideo).toHaveBeenCalledExactlyOnceWith({
      clientRequestId: expect.any(String), prompt: '跑鞋慢慢旋转', modelId: 'minimax-h3-base', ratio: '9:16', seconds: 10, resolution: '720p', firstFrameAssetId: first.assetId, lastFrameAssetId: last.assetId,
    })
    expect(controller.getState()).toMatchObject({ videoPrompt: '', frames: [], submitting: false })
    expect(controller.getState().turns.video).toHaveLength(1)
  })

  it('does not drop a frame by itself when the chosen model takes only the first one', async () => {
    const { fake, controller, texts } = await openVideo()
    await controller.video.addFrame()
    await controller.video.addFrame()
    await controller.video.addFrame()
    expect(texts().at(-1)).toContain('先移除一张')
    controller.select('video', { ...controller.getState().selections.video, providerId: 'grok' })
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    expect(texts().at(-1)).toBe('这个模型只能带首帧，请先移除尾帧。')
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
    const [first, last] = controller.getState().frames
    controller.video.removeFrame(last.assetId)
    await controller.video.submit()
    const [[sent]] = fake.service.generateVideo.mock.calls
    expect(sent).toMatchObject({ modelId: 'grok-imagine-video', firstFrameAssetId: first.assetId })
    expect(sent).not.toHaveProperty('lastFrameAssetId')
    expect(sent).not.toHaveProperty('resolution')
  })

  it('asks before paying a second time for a clip that is still unclear', async () => {
    const { fake, controller } = await openVideo()
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const [turn] = fake.turns
    const { outputId } = turn.outputs[0]
    fake.settle(turn.turnId, { status: 'unconfirmed' })
    fake.service.generateVideo.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.video.repeat(turn.turnId)
    expect(controller.getState().unresolved).toBe(true)
    controller.answerUnresolved(false)
    await settleWork()
    expect(fake.service.generateVideo).toHaveBeenCalledTimes(2)
    fake.service.generateVideo.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.video.repeat(turn.turnId)
    controller.answerUnresolved(true)
    await settleWork()
    const sent = fake.service.generateVideo.mock.calls.slice(1).map(([input]) => input)
    expect(sent).toEqual([1, 2, 3].map((time) => expect.objectContaining({ retryOutputId: outputId, prompt: '跑鞋', seconds: 5, ratio: '16:9', ...(time === 3 ? { startNew: true } : {}) })))
    expect(new Set(sent.map(({ clientRequestId }) => clientRequestId)).size).toBe(3)
  })

  it('orders nothing again for a clip whose description was not kept, and says what to do', async () => {
    const { fake, controller, texts } = await openVideo()
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const [turn] = fake.turns
    fake.emit({ type: 'turn-changed', sessionRevision: 1, turn: { ...turn, prompt: '', outputs: [{ outputId: turn.outputs[0].outputId, status: 'done', assetId: 'film' }] } })
    await controller.video.repeat(turn.turnId)
    expect(texts().at(-1)).toBe('这一段原来的描述没有留下来，请在下面重新写一段。')
    expect(fake.service.generateVideo).toHaveBeenCalledTimes(1)
  })

  it('tells a clip that failed from one that is still unclear when it asks, and takes a finished one for a new order', async () => {
    const { fake, controller } = await openVideo()
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const [{ turnId, outputs: [{ outputId }] }] = fake.turns
    fake.settle(turnId, { status: 'failed', charge: 'unknown' })
    fake.service.generateVideo.mockResolvedValueOnce(uiErr('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。'))
    await controller.video.repeat(turnId)
    expect(controller.getState().unresolved).toBe('failed')
    expect(fake.service.generateVideo).toHaveBeenLastCalledWith(expect.objectContaining({ retryOutputId: outputId }))
    controller.answerUnresolved(false)
    expect(controller.getState().unresolved).toBe(false)
    fake.settle(turnId, { status: 'done', assetId: 'film' })
    await controller.video.repeat(turnId)
    expect(fake.service.generateVideo.mock.lastCall?.[0]).not.toHaveProperty('retryOutputId')
  })

  it('answers a check when the clip is there or not, and stays quiet about clips nobody asked for', async () => {
    const { fake, controller, texts } = await openVideo()
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const [{ turnId, outputs: [{ outputId }] }] = fake.turns
    fake.settle(turnId, { status: 'unconfirmed', customerMessage: '还没有取到视频。' })
    expect(texts()).toEqual([])
    fake.service.checkOutput.mockImplementationOnce(async () => uiOk(fake.settle(turnId, { status: 'running' })))
    await controller.video.check(turnId, outputId)
    expect(texts()).toEqual([])
    fake.settle(turnId, { status: 'unconfirmed', customerMessage: '还没有取到视频。' })
    fake.settle(turnId, { status: 'unconfirmed', customerMessage: '还没有取到视频。' })
    expect(texts()).toEqual(['还没有取到视频。'])
  })

  it('takes a frame out of a clip as a picture of its own, and says so when that did not work', async () => {
    const { fake, controller, texts, toasts, capture, made, nodes } = await openVideo()
    const { outputId } = await made()
    await Promise.all([controller.video.grabFrame(outputId, 2.5), controller.video.grabFrame(outputId, 2.5)])
    expect(capture).toHaveBeenCalledExactlyOnceWith(mediaUrl, 2.5)
    expect(fake.service.importPictureBytes).toHaveBeenCalledExactlyOnceWith({ name: '跑鞋慢慢旋转 画面.png', bytes: new Uint8Array([1, 2, 3]) })
    expect(texts()).toEqual(['已截取画面，放进了「我的素材」'])
    toasts[0].onAction?.()
    await settleWork()
    expect(nodes()).toEqual([expect.objectContaining({ kind: 'image' })])
    capture.mockRejectedValueOnce(new Error('cannot decode'))
    await controller.video.grabFrame(outputId, 1)
    expect(texts().at(-1)).toContain('没有截到画面')
    expect(fake.service.importPictureBytes).toHaveBeenCalledOnce()
  })

  it('takes one frame however often it is clicked until that one is stored', async () => {
    const { fake, controller, capture, made } = await openVideo()
    const { outputId } = await made()
    let stored = () => {}
    const importing = fake.service.importPictureBytes.getMockImplementation()!
    fake.service.importPictureBytes.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { stored = resolve })
      return importing(input)
    })
    const first = controller.video.grabFrame(outputId, 1)
    expect(controller.getState().grabbing).toBe(outputId)
    await settleWork()
    // The picture is taken, but not in the folder yet.
    await controller.video.grabFrame(outputId, 1.2)
    expect(controller.getState().grabbing).toBe(outputId)
    stored()
    await first
    expect(controller.getState().grabbing).toBeUndefined()
    expect(capture).toHaveBeenCalledOnce()
    expect(fake.service.importPictureBytes).toHaveBeenCalledOnce()
    await controller.video.grabFrame(outputId, 3)
    expect(fake.service.importPictureBytes).toHaveBeenCalledTimes(2)
  })

  it('removes control characters from a frame name and unlocks the button after a failed save', async () => {
    const { fake, controller, made } = await openVideo()
    const { outputId } = await made()
    const turn = { ...fake.turns[0], prompt: '海\u0000上\u001f\r\n升\u007f起🌄' }
    fake.emit({ type: 'turn-changed', sessionRevision: 1, turn })
    fake.service.importPictureBytes.mockResolvedValueOnce(uiErr('WRITE_FAILED', '存不下来。'))
    await controller.video.grabFrame(outputId, 1)
    expect(fake.service.importPictureBytes.mock.calls[0][0].name).toBe('海 上 升 起🌄 画面.png')
    expect(controller.getState().grabbing).toBeUndefined()
    await controller.video.grabFrame(outputId, 2)
    expect(fake.service.importPictureBytes).toHaveBeenCalledTimes(2)
  })

  it('shares one cold thumbnail between playback and the library and explains when the video is on another drive', async () => {
    const { fake, controller, texts } = await openVideo()
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'film' })
    const { getAssetImage } = fake.service
    getAssetImage.mockResolvedValueOnce(uiErr('PICTURE_ELSEWHERE', '素材还在原来的文件夹里。'))
    expect(await controller.video.find(outputId)).toBeUndefined()
    expect(texts()).toEqual(['视频在原来的素材文件夹里，接上那块硬盘后再试。'])
    expect(getAssetImage).toHaveBeenCalledOnce()
    expect(await Promise.all([controller.video.find(outputId), controller.assets.find('film')])).toEqual([mediaUrl, mediaUrl])
    expect(getAssetImage).toHaveBeenCalledTimes(2)
    expect(controller.clip('film')).toMatchObject({ mediaUrl })
  })

  it('says that a clip is gone wherever it is played or taken a frame from', async () => {
    const gone = uiErr('NOT_FOUND', '没有找到这段视频，可能已经移走了。')
    const { fake, controller, texts, capture } = await openVideo()
    const pictureOf = fake.service.getAssetImage.getMockImplementation()!
    fake.service.getAssetImage.mockImplementation(async (input) => input.assetId === 'film' ? gone : pictureOf(input))
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const [turn] = fake.turns
    const { outputId } = turn.outputs[0]
    fake.settle(turn.turnId, { status: 'done', assetId: 'film' })
    controller.clip('film')
    await settleWork()
    expect(texts()).toEqual([])
    await controller.video.find(outputId)
    expect(texts()).toEqual(['没有找到这段视频，可能已经移走了。'])
    await controller.video.grabFrame(outputId, 1)
    await controller.assets.find('film')
    expect(texts()).toEqual(Array(3).fill('没有找到这段视频，可能已经移走了。'))
    expect(capture).not.toHaveBeenCalled()
    // It is back: found with the next click, and there to be played.
    fake.service.getAssetImage.mockImplementation(pictureOf)
    await controller.video.find(outputId)
    await settleWork()
    expect(controller.clip('film')).toMatchObject({ mediaUrl })
    // Gone after its address was read: the frame could not be taken, and that is why.
    fake.service.getAssetImage.mockImplementation(async () => gone)
    capture.mockRejectedValueOnce(new Error('cannot open'))
    await controller.video.grabFrame(outputId, 1)
    expect(texts()).toHaveLength(4)
    expect(new Set(texts()).size).toBe(1)
  })

  describe('a clip that was refused, to be described anew', () => {
    async function refused(count: 1 | 2) {
      const opened = await openVideo()
      const { controller, fake } = opened
      controller.select('video', { ...controller.getState().selections.video, ratio: '9:16', amount: 10, resolution: '720p' })
      await controller.video.addFrame()
      if (count === 2) await controller.video.addFrame()
      const frames = controller.getState().frames.map(({ assetId }) => assetId)
      controller.video.setPrompt('模特穿跑鞋走路')
      await controller.video.submit()
      const [turn] = fake.turns
      fake.settle(turn.turnId, { status: 'rejected', charge: 'unknown' })
      // Something else was chosen since.
      controller.select('video', { providerId: 'grok', modelIds: {}, ratio: '1:1', amount: 5 })
      expect(controller.getState().frames).toEqual([])
      const pictureOf = fake.service.getAssetImage.getMockImplementation()!
      const lose = (...lost: string[]) => fake.service.getAssetImage.mockImplementation(async (input) => lost.includes(input.assetId) ? uiErr('NOT_FOUND', '没有找到这张图片，可能已经移走了。') : pictureOf(input))
      return { ...opened, turn, frames, lose, placed: () => controller.getState().frames.map(({ assetId }) => assetId) }
    }

    it('brings back the pictures, the shape and the model together with the words', async () => {
      const { controller, turn, frames, placed, fake, texts } = await refused(2)
      const back = controller.video.editAgain(turn.turnId)
      // At once: a quick click on the button must not send it without them.
      expect(controller.getState().videoPrompt).toBe('模特穿跑鞋走路')
      expect(placed()).toEqual(frames)
      await back
      expect(placed()).toEqual(frames)
      expect(texts()).toEqual([])
      expect(controller.getState().selections.video).toMatchObject({ providerId: 'minimax', ratio: '9:16', amount: 10, resolution: '720p' })
      controller.video.setPrompt('跑鞋走路')
      await controller.video.submit()
      const [first, second] = fake.service.generateVideo.mock.calls.map(([input]) => input)
      expect(second).toEqual({ ...first, clientRequestId: expect.any(String), prompt: '跑鞋走路' })
    })

    it.each([
      ['the last one', 2, [1], [0], '尾帧的图片已经不在了，没有放回来。'],
      ['the first of two', 2, [0], [], '首帧的图片已经不在了，首帧和尾帧都没有放回来，请重新添加。'],
      ['the only one', 1, [0], [], '首帧的图片已经不在了，没有放回来。'],
    ] as const)('says which picture is no longer there: %s', async (_label, count, lost, left, text) => {
      const { controller, turn, frames, lose, placed, texts } = await refused(count)
      lose(...lost.map((index) => frames[index]))
      await controller.video.editAgain(turn.turnId)
      expect(placed()).toEqual(left.map((index) => frames[index]))
      expect(texts()).toEqual([text])
    })

    it('leaves alone what the customer changed while that was looked up', async () => {
      const { controller, turn, frames, lose, placed } = await refused(2)
      lose(frames[1])
      const back = controller.video.editAgain(turn.turnId)
      controller.video.removeFrame(frames[1])
      controller.video.removeFrame(frames[0])
      await back
      expect(placed()).toEqual([])
    })

    it('says so when the model of that time is gone', async () => {
      const { controller, fake, turn, texts } = await refused(1)
      fake.emit({ type: 'turn-changed', sessionRevision: 1, turn: { ...fake.turns[0], modelId: 'sold-out' } })
      await controller.video.editAgain(turn.turnId)
      expect(controller.getState().selections.video).toMatchObject({ providerId: 'grok', ratio: '9:16', amount: 10 })
      expect(texts()).toEqual(['原来的模型现在用不了，请看看下面选的是哪一个。'])
    })
  })

  it('knows whether the models are still being read', async () => {
    let answer = () => {}
    const opened = await open((fake) => {
      fake.service.getGenerationOptions.mockImplementationOnce(() => new Promise((resolve) => {
        answer = () => resolve(uiErr('READ_FAILED', '没有读到能用的模型，请检查网络后再试。'))
      }))
    })
    expect(opened.controller.getState().readingOptions).toBe(true)
    answer()
    await settleWork()
    expect(opened.controller.getState().readingOptions).toBe(false)
  })

  it('recovers a video-only read failure without losing the video draft or asking to generate it', async () => {
    const { fake, controller } = await open(({ service }) => {
      service.getOverview.mockResolvedValue(uiOk({
        features: { image: true, video: true, kit: false, upscale: false, cutout: false, prompts: false, templates: false, assistant: false, classicImport: false }, folderReady: true, maximumNodes: 500,
      }))
      service.getGenerationOptions.mockResolvedValue(uiOk(videoOptions))
    })
    controller.open('video')
    controller.video.setPrompt('慢慢旋转')
    controller.select('video', { providerId: 'grok', modelIds: {}, amount: 10, ratio: '9:16' })
    const { selections } = controller.getState()
    controller.setOnline(false)
    fake.service.getGenerationOptions.mockResolvedValueOnce(uiOk({ image: [], video: [], videoGroupsIncomplete: true, videoUnavailable: '没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。' }))
    await controller.checkFolder()
    expect(controller.getState().optionsFailure).toBe('video')
    controller.setOnline(true)
    await settleWork()
    expect(controller.getState()).toMatchObject({ options: videoOptions, videoPrompt: '慢慢旋转', selections })
    expect(controller.getState().optionsFailure).toBeUndefined()
    expect(fake.service.generateVideo).not.toHaveBeenCalled()
  })

  it('puts a clip on a board as a video that plays, and stores neither its cover nor its address', async () => {
    const { fake, controller, made, nodes } = await openVideo()
    const { outputId } = await made()
    await controller.video.addToBoard(outputId)
    await settleWork()
    const [node] = nodes()
    expect(node).toMatchObject({ kind: 'video', assetId: 'film', title: '视频', durationLabel: '0:05', width: 240, height: 427 })
    expect(controller.paintBoard(controller.getState().board!.history).present.nodes[0]).toMatchObject({ mediaUrl, previewUrl: 'data:image/png;base64,film' })
    expect(JSON.stringify([...fake.projects.values()][0].document)).not.toMatch(/xingmang-asset|data:/)
    await controller.board.exportPictures([])
    expect(fake.service.exportPictures).toHaveBeenLastCalledWith({ assetIds: ['film'] })
    await controller.video.download(outputId)
    expect(fake.service.exportPictures).toHaveBeenCalledTimes(2)
  })

  it('waits for an uncached vertical clip before putting it on a board and leaves a failed read retryable', async () => {
    const { fake, controller, nodes, texts } = await openVideo()
    controller.video.setPrompt('跑鞋')
    await controller.video.submit()
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'film' })
    fake.service.getAssetImage.mockResolvedValueOnce(uiErr('READ_FAILED', '这段视频暂时打不开，请重试。'))
    await controller.video.addToBoard(outputId)
    expect(texts()).toEqual(['这段视频暂时打不开，请重试。'])
    expect(shown(controller)).toEqual(['video', undefined])
    await controller.video.addToBoard(outputId)
    expect(nodes()).toMatchObject([{ kind: 'video', assetId: 'film', width: 240, height: 427, durationLabel: '0:05' }])
    expect(fake.service.getAssetImage).toHaveBeenCalledTimes(2)
    expect(fake.service.generateVideo).toHaveBeenCalledOnce()
  })

  it('does not put a slow clip on another board or pull the customer away from another page', async () => {
    const { fake, controller, nodes } = await openVideo()
    fake.assets.push(sampleAsset('film', { kind: 'video', width: 720, height: 1280, durationSeconds: 5.04 }))
    controller.open('assets')
    await settleWork()
    const read = fake.service.getAssetImage.getMockImplementation()!
    let finish = () => {}
    fake.service.getAssetImage.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { finish = resolve })
      return read(input)
    })
    const adding = controller.assets.addToBoard('film')
    await settleWork()
    controller.open('board')
    controller.open('all')
    finish()
    await adding
    expect(nodes()).toEqual([])
    expect(controller.getState().section).toBe('all')
    await controller.assets.addToBoard('film')
    expect(nodes()).toMatchObject([{ kind: 'video', assetId: 'film', width: 240, height: 427, durationLabel: '0:05' }])
  })

  it('explains missing video dimensions instead of storing a guessed shape', async () => {
    const { fake, controller, texts } = await openVideo()
    controller.video.setPrompt('海上日出')
    await controller.video.submit()
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'film' })
    // The library reports 1×1 if the MP4 has no measured size.
    fake.service.getAssetImage.mockResolvedValueOnce(uiOk({ assetId: 'film', dataUrl: 'data:film', width: 1, height: 1, video: { mediaUrl } }))
    await controller.video.addToBoard(outputId)
    expect(texts().at(-1)).toContain('视频的尺寸')
    expect(shown(controller)).toEqual(['video', undefined])
    expect(fake.service.createProject).not.toHaveBeenCalled()
  })

  it('uses the measured duration from the library and never guesses one from the requested length', async () => {
    const { fake, controller, nodes, texts } = await openVideo()
    fake.assets.push(sampleAsset('film', { kind: 'video', width: 720, height: 1280, durationSeconds: 7.1 }))
    controller.open('assets')
    await settleWork()
    fake.service.getAssetImage.mockImplementation(async ({ assetId }) => uiOk({
      assetId, dataUrl: 'data:film', width: 720, height: 1280, video: { mediaUrl },
    }))
    await controller.assets.addToBoard('film')
    expect(nodes()[0]).toMatchObject({ height: 427, durationLabel: '0:07' })
    expect(texts()).toEqual([])
    controller.open('video')
    controller.video.setPrompt('海上日出')
    await controller.video.submit()
    const { outputs: [{ outputId }] } = fake.settle(fake.turns[0].turnId, { status: 'done', assetId: 'other' })
    await controller.video.addToBoard(outputId)
    expect(nodes()[1].durationLabel).toBeUndefined()
    expect(texts()).toEqual(['已添加到画布，没能读到这段视频的时长。'])
  })

  it('gives the reason on the video page when no model at all could be read, and recovers from there', async () => {
    async function openUnread(video: boolean) {
      return open(({ service }) => {
        service.getGenerationOptions.mockResolvedValue(uiErr('READ_FAILED', '没有读到能用的模型，请检查网络后再试。'))
        service.getOverview.mockResolvedValue(uiOk({
          features: { image: true, video, kit: false, upscale: false, cutout: false, prompts: false, templates: false, assistant: false, classicImport: false }, folderReady: true, maximumNodes: 500,
        }))
      })
    }
    expect((await openUnread(false)).controller.getState().options).toEqual({ image: [], video: [] })
    const { fake, controller, texts } = await openUnread(true)
    expect(controller.getState().options).toEqual({ image: [], video: [], videoGroupsIncomplete: true, videoUnavailable: '没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。' })
    expect(texts()).toEqual([])
    fake.service.getGenerationOptions.mockResolvedValue(uiOk(videoOptions))
    controller.open('video')
    await settleWork()
    expect(controller.getState().options).toEqual(videoOptions)
    expect(controller.getState().selections).toEqual((await openVideo()).controller.getState().selections)
    // What is known already stays when a later question goes unanswered.
    fake.service.getGenerationOptions.mockResolvedValue(uiErr('READ_FAILED', '没有读到。'))
    controller.connect(fake.service)
    await settleWork()
    expect(controller.getState().options).toEqual(videoOptions)
  })

  it('asks for the models again when the page is opened once more, also from that page itself', async () => {
    const { fake, controller } = await openVideo()
    fake.service.getGenerationOptions.mockResolvedValue(uiOk({ image: [], video: [], videoGroupsIncomplete: true, videoUnavailable: '这句话怎么写都不影响重读。' }))
    controller.connect(fake.service)
    await settleWork()
    expect(controller.getState().options.videoUnavailable).toBe('这句话怎么写都不影响重读。')
    fake.service.getGenerationOptions.mockResolvedValue(uiOk(videoOptions))
    expect(controller.getState().section).toBe('video')
    controller.open('video')
    await settleWork()
    expect(controller.getState().options).toEqual(videoOptions)
  })
})
