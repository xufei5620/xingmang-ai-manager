import { describe, expect, it, vi } from 'vitest'
import type { CanvasAssetSummary, CanvasGenerationOptions } from '../../../../core/canvas-contract'
import { uiOk } from '../../../../core/common'
import { createCanvasController } from './canvas-controller'
import type { CanvasApi } from './canvas-mapping'
import { canvasOf, hasCanvasDraft, showCanvas } from './kept-canvas'

function picture(assetId: string): CanvasAssetSummary {
  return { assetId, kind: 'image', title: '咖啡', origin: 'generated', width: 800, height: 400, createdAt: '2026-12-20T02:00:00.000Z' }
}

async function open() {
  let count = 0
  const features = { image: true, video: true, kit: true, upscale: true, cutout: true, prompts: false, templates: true, assistant: false, classicImport: false }
  const service: Partial<CanvasApi> = {
    subscribe: () => () => undefined,
    getOverview: async () => uiOk({ features, folderReady: true, maximumNodes: 500 }),
    getGenerationOptions: async () => uiOk<CanvasGenerationOptions>({
      image: [],
      video: [{ id: 'minimax', name: 'MiniMax', logo: 'minimax', lastFrame: true, models: [{ id: 'minimax-h3-base', name: 'H3 Base', resolutions: ['720p'], tasks: ['video'] }] }],
    }),
    listProjects: async () => uiOk([]),
    listTemplates: async () => uiOk([]),
    listTurns: async () => uiOk([]),
    importPictures: async () => uiOk({ assets: [picture(String(count += 1))], skipped: 0 }),
    getAssetImage: async ({ assetId }) => uiOk({ assetId, dataUrl: 'data:image/png;base64,AA==', width: 800, height: 400 }),
    cropPicture: vi.fn<CanvasApi['cropPicture']>(async () => uiOk(picture('cropped'))),
    generateImages: vi.fn<CanvasApi['generateImages']>(),
    generateVideo: vi.fn<CanvasApi['generateVideo']>(),
  }
  const controller = createCanvasController({ notify: vi.fn() })
  async function connect() {
    const previous = controller.getState().options
    const stop = controller.connect({ ...service } as CanvasApi)
    await vi.waitFor(() => expect(controller.getState().options).not.toBe(previous))
    return stop
  }
  const disconnect = await connect()
  return { controller, service, disconnect, connect }
}

describe('canvas drafts kept for the same account', () => {
  it.each(['image', 'video'] as const)('keeps a %s prompt by itself and forgets it when cleared', (kind) => {
    const scope = {}
    const controller = createCanvasController({ notify: vi.fn() })
    const leave = showCanvas(scope, controller)
    controller[kind].setPrompt('  一杯咖啡  ')
    leave()
    expect(canvasOf(scope)).toBe(controller)
    expect(hasCanvasDraft(scope)).toBe(true)
    controller[kind].setPrompt('')
    expect(hasCanvasDraft(scope)).toBe(false)
    expect(canvasOf(scope)).toBeUndefined()
  })

  it('keeps image text and references across a page change and a renewed login without sending anything', async () => {
    const { controller, service, disconnect, connect } = await open()
    const scope = {}
    const leave = showCanvas(scope, controller)
    controller.open('image')
    controller.image.setPrompt('  一杯咖啡  ')
    await controller.image.addReference()
    const { references } = controller.getState()
    expect(references).toHaveLength(1)
    controller.open('all')
    leave()
    disconnect()
    expect(canvasOf(scope)).toBe(controller)
    expect(canvasOf({})).toBeUndefined()
    expect(hasCanvasDraft(scope)).toBe(true)
    expect(hasCanvasDraft({})).toBe(false)
    const hide = showCanvas(scope, controller)
    const stop = await connect()
    expect(controller.getState()).toMatchObject({ section: 'all', prompt: '  一杯咖啡  ', references })
    controller.image.setPrompt('')
    expect(hasCanvasDraft(scope)).toBe(true)
    controller.image.removeReference(references[0].assetId)
    expect(hasCanvasDraft(scope)).toBe(false)
    expect(service.generateImages).not.toHaveBeenCalled()
    hide()
    stop()
    expect(canvasOf(scope)).toBeUndefined()
  })

  it('keeps the crop and its source version without calling it an unsaved board', async () => {
    const { controller, service, disconnect, connect } = await open()
    const scope = {}
    const leave = showCanvas(scope, controller)
    controller.edit.open('cup', 'crop')
    await controller.edit.crop({ x: 0, y: 0, width: 100, height: 100 })
    const { edit } = controller.getState()
    expect(edit.currentId).not.toBe('cup')
    leave()
    disconnect()
    expect(canvasOf(scope)).toBe(controller)
    expect(controller.countUnsaved()).toBe(0)
    expect(hasCanvasDraft(scope)).toBe(true)
    const hide = showCanvas(scope, controller)
    const stop = await connect()
    expect(controller.getState()).toMatchObject({ section: 'edit', edit })
    controller.edit.recrop()
    expect(controller.getState().edit.currentId).toBe('cup')
    expect(service.cropPicture).toHaveBeenCalledOnce()
    hide()
    stop()
  })

  it('remembers the current subpage without treating navigation alone as a draft', async () => {
    const { controller, disconnect } = await open()
    const scope = {}
    const leave = showCanvas(scope, controller)
    controller.open('templates')
    leave()
    disconnect()
    expect(canvasOf(scope)?.getState().section).toBe('templates')
    expect(hasCanvasDraft(scope)).toBe(false)
  })

  it('keeps the video prompt and both frames through a renewed login, without submitting', async () => {
    const { controller, service, disconnect, connect } = await open()
    controller.open('video')
    const scope = {}
    const leave = showCanvas(scope, controller)
    controller.video.setPrompt('  向右移动  ')
    await controller.video.addFrame()
    await controller.video.addFrame()
    const { frames } = controller.getState()
    expect(frames).toHaveLength(2)
    leave()
    disconnect()
    expect(canvasOf(scope)).toBe(controller)
    const hide = showCanvas(scope, controller)
    const stop = await connect()
    expect(controller.getState()).toMatchObject({ section: 'video', videoPrompt: '  向右移动  ', frames })
    controller.video.setPrompt('')
    expect(hasCanvasDraft(scope)).toBe(true)
    for (const { assetId } of frames) controller.video.removeFrame(assetId)
    expect(hasCanvasDraft(scope)).toBe(false)
    expect(service.generateVideo).not.toHaveBeenCalled()
    hide()
    stop()
  })
})
