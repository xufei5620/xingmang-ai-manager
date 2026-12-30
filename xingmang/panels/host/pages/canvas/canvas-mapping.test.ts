import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { CanvasGenerationOptions, CanvasOutput, CanvasTurn } from '../../../../core/canvas-contract'
import { startHistory } from '../../../pages/canvas/board/board-history'
import {
  createBoardPainter, describeDay, describeDuration, latestKitOutputs, listVersions, pendingEdits, resolveChoice, resolveVideoShape, settleSelections, toCanvasEntries, toClassicBoards, toGenerationOutput, toGenerationTurns, toKitItems, toNodeResult,
  toCanvasAssets, toVideoTurns,
} from './canvas-mapping'
import { createCanvasPictures } from './canvas-pictures'

const now = new Date(2026, 11, 26, 10, 0)

it('does not request five thousand thumbnails when mapping the library for the viewer', () => {
  const picture = vi.fn(() => 'picture')
  const clip = vi.fn(() => undefined)
  const assets = Array.from({ length: 5_000 }, (_, index) => ({
    assetId: String(index), title: '日落', kind: 'image' as const, origin: 'generated' as const, width: 8, height: 8, createdAt: now.toISOString(),
  }))
  expect(toCanvasAssets(assets, '4999', picture, clip, now).at(-1)?.url).toBe('picture')
  expect(picture).toHaveBeenCalledExactlyOnceWith('4999', 'preview')
  expect(clip).not.toHaveBeenCalled()
})

const sampleOptions: CanvasGenerationOptions = {
  image: [
    { id: 'openai', name: 'OpenAI', logo: 'openai', models: [{ id: 'gpt-image-2', name: 'GPT Image 2', resolutions: ['1K', '2K'], tasks: ['image', 'edit', 'mask'] }] },
    { id: 'google', name: 'Google', logo: 'google', automaticRatio: true, models: [{ id: 'nano', name: 'Nano', resolutions: [], tasks: ['image', 'edit'] }] },
  ],
  video: [],
}

function turn(turnId: string, change: Partial<CanvasTurn> = {}): CanvasTurn {
  return { turnId, place: 'edit', createdAt: new Date(2026, 11, 26, 9, Number(turnId.replace(/\D/g, '')) || 0).toISOString(), prompt: '', modelId: 'gpt-image-2', modelName: 'GPT Image 2', referenceAssetIds: [], outputs: [], ...change }
}

describe('canvas mapping', () => {
  it('shows the saved portion of an incomplete multi-picture reply without offering a new order', () => {
    const customerMessage = '已保存 2 张图片，可在「我的素材」查看。'
    for (const status of ['unsaved', 'unconfirmed'] as const) {
      expect(toGenerationOutput({ outputId: 'o', status, assetId: 'first', customerMessage }, () => undefined))
        .toEqual({ id: 'o', status, message: customerMessage })
    }
  })

  it('keeps the charge check instructions on a picture that could not be saved or recovered', () => {
    const customerMessage = '没找到图，扣费还没确认。请稍后再查，或到用量明细核对。'
    const output: CanvasOutput = { outputId: 'lost', status: 'unconfirmed', charge: 'unknown', customerMessage }
    expect(toGenerationOutput(output, () => undefined)).toEqual({ id: 'lost', status: 'unconfirmed', message: customerMessage })
    expect(toNodeResult(output)).toMatchObject({ state: 'unconfirmed', failureMessage: customerMessage })
    const waiting = { ...output, charge: undefined }
    expect(toGenerationOutput(waiting, () => undefined)).toEqual({ id: 'lost', status: 'unconfirmed' })
    expect(toNodeResult(waiting).failureMessage).toBeUndefined()
  })

  it('never claims something was not charged unless the main process said so', () => {
    const output = (change: Partial<CanvasOutput>): CanvasOutput => ({ outputId: 'o', status: 'failed', ...change })
    expect(toNodeResult(output({}))).toEqual({ state: 'failed', charge: 'unknown' })
    expect(toNodeResult(output({ charge: 'not-charged' }))).toEqual({ state: 'failed', charge: 'not-charged' })
    expect(toNodeResult(output({ status: 'insufficient-balance' }))).toEqual({ state: 'failed', charge: 'unknown' })
    expect(toNodeResult(output({ status: 'insufficient-balance', charge: 'not-charged' }))).toEqual({ state: 'failed', charge: 'not-charged' })
    expect(toNodeResult(output({ status: 'unsaved' })).state).toBe('unconfirmed')
    const picture = () => undefined
    expect(toGenerationOutput(output({ customerMessage: '没有做出来。' }), picture)).toEqual({ id: 'o', status: 'failed', charge: 'unknown', message: '没有做出来' })
    expect(toGenerationOutput(output({ status: 'done', assetId: 'x' }), picture)).toMatchObject({ status: 'done', url: expect.stringMatching(/^data:image\/gif/) })
  })

  it('asks for sharp pictures only for the latest turns', () => {
    const picture = vi.fn((assetId: string | undefined, size = 'thumbnail') => `${size}:${assetId}`)
    const outputs = [{ outputId: 'o', status: 'done' as const, assetId: 'x' }]
    const urls = toGenerationTurns(Array.from({ length: 8 }, (_, index) => turn(`t${index}`, { outputs })), picture).map(({ outputs: [output] }) => output.status === 'done' ? output.url : '')
    expect(urls).toEqual(['thumbnail:x', 'thumbnail:x', ...Array.from({ length: 6 }, () => 'preview:x')])
  })

  it('writes days the way people say them', () => {
    expect(describeDay(new Date(2026, 11, 26, 9, 59, 30).toISOString(), now)).toBe('刚刚')
    expect(describeDay(new Date(2026, 11, 26, 8, 5).toISOString(), now)).toBe('今天 08:05')
    expect(describeDay(new Date(2026, 11, 25, 23, 59).toISOString(), now)).toBe('昨天')
    expect(describeDay(new Date(2026, 11, 20).toISOString(), now)).toBe('12 月 20 日')
    expect(describeDay(new Date(2025, 4, 3).toISOString(), now)).toBe('2025 年 5 月 3 日')
  })

  it('loads only the covers on screen', () => {
    const picture = vi.fn((assetId: string | undefined) => assetId)
    const project = { createdAt: now.toISOString(), updatedAt: now.toISOString(), nodeCount: 1 }
    const entries = toCanvasEntries(
      [{ ...project, projectId: 'a', name: '甲', coverAssetId: 'x' }, { ...project, projectId: 'b', name: '乙', coverAssetId: 'y' }],
      picture, now, 1,
    )
    expect(entries.map(({ id, coverUrl }) => [id, coverUrl])).toEqual([['a', 'x'], ['b', undefined]])
    expect(picture).toHaveBeenCalledOnce()
  })

  it('offers only the old boards that were not copied yet', () => {
    const old = { updatedAt: new Date(2026, 10, 3).toISOString(), nodeCount: 18 }
    expect(toClassicBoards([{ ...old, classicId: '1', name: '旧甲' }, { ...old, classicId: '2', name: '旧乙', importedProjectId: 'a' }], now))
      .toEqual([{ id: '1', name: '旧甲', nodeCount: 18, editedLabel: '11 月 3 日' }])
  })

  it('keeps a choice that is still offered and otherwise starts with one picture', () => {
    const first = settleSelections(sampleOptions)
    expect(first.image).toMatchObject({ providerId: 'openai', amount: 1, ratio: '1:1', resolution: '1K' })
    const chosen = settleSelections(sampleOptions, { ...first, image: { ...first.image, providerId: 'google', amount: 4 } })
    expect(chosen.image).toMatchObject({ providerId: 'google', amount: 4, resolution: undefined })
    expect(settleSelections({ image: sampleOptions.image.slice(0, 1), video: [] }, chosen).image).toMatchObject({ providerId: 'openai', amount: 4 })
    expect(resolveChoice(sampleOptions.image, 'image', chosen.image)).toEqual({ modelId: 'nano', count: 4 })
    expect(resolveChoice(sampleOptions.image, 'image', first.image)).toEqual({ modelId: 'gpt-image-2', count: 1, ratio: '1:1', resolution: '1K' })
    expect(resolveChoice(sampleOptions.image, 'mask', { ...first.mask, providerId: 'google' })).toBeNull()
    expect(resolveChoice([], 'image', first.image)).toBeNull()
  })

  it('keeps every other choice across random size clicks while the chosen provider is missing', () => {
    const initial = settleSelections(sampleOptions)
    const chosen = settleSelections(sampleOptions, { ...initial, image: { ...initial.image, providerId: 'google' } })
    const click = fc.oneof(fc.record({ amount: fc.constantFrom(1, 2, 4) }), fc.record({ ratio: fc.constantFrom('1:1', '3:4', '9:16') }))
    fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(), click), { minLength: 1 }), (steps) => {
      let selections = chosen
      let expected = chosen.image
      for (const [partial, change] of steps) {
        const options: CanvasGenerationOptions = { image: partial ? [sampleOptions.image[0]] : [], video: [], imageGroupsIncomplete: true }
        expected = { ...expected, ...change }
        selections = settleSelections(options, { ...selections, image: { ...selections.image, ...change } })
        expect(selections.image).toEqual(expected)
        expect(resolveChoice(options.image, 'image', selections.image)).toBeNull()
      }
      expect(settleSelections(sampleOptions, selections).image).toEqual(expected)
    }))
  })

  it('follows a picture through every edit made from it, newest first', () => {
    const done = (assetId: string): CanvasOutput => ({ outputId: assetId, status: 'done', assetId })
    const turns = [
      turn('t1', { referenceAssetIds: ['cup'], outputs: [done('blue'), { outputId: 'old-failure', status: 'failed', charge: 'unknown' }] }),
      turn('t2', { referenceAssetIds: ['other'], outputs: [done('elsewhere')] }),
      turn('t3', { referenceAssetIds: ['cut'], outputs: [{ outputId: 'unsure', status: 'unconfirmed' }, { outputId: 'failed', status: 'failed', charge: 'unknown' }] }),
    ]
    const versions = listVersions('cup', turns, [{ fromId: 'blue', assetId: 'cut', createdAt: new Date(2026, 11, 26, 9, 2).toISOString() }])
    expect(versions.map(({ assetId }) => assetId)).toEqual(['cut', 'blue', 'cup'])
    expect(pendingEdits(turns, versions).map(({ outputId }) => outputId)).toEqual(['unsure', 'failed'])
  })

  it('takes the newest of each kit picture made from the same product', () => {
    const kit = (id: string, product: string, output: Partial<CanvasOutput>) => turn(id, { place: 'kit', referenceAssetIds: [product], outputs: [{ outputId: id, status: 'done', kitItem: 'main', ...output }] })
    const latest = latestKitOutputs([kit('t1', 'cup', {}), kit('t2', 'cup', { status: 'running' }), kit('t3', 'shoe', {})], 'cup')
    expect([...latest.values()].map(({ outputId }) => outputId)).toEqual(['t2'])
  })

  it('keeps an earlier kit picture that is still unclear within reach under the newer one', () => {
    const kit = (id: string, status: CanvasOutput['status'], product = 'cup') => turn(id, { place: 'kit', referenceAssetIds: [product], outputs: [{ outputId: id, status, kitItem: 'main' }] })
    const [main, poster] = toKitItems([kit('t1', 'unconfirmed'), kit('t2', 'failed'), kit('t3', 'unsaved'), kit('t4', 'unconfirmed', 'shoe'), kit('t5', 'done')], 'cup', () => undefined)
    expect(main).toMatchObject({ id: 'main', output: { id: 't5', status: 'done' }, earlierIds: ['t1', 't3'] })
    expect(poster).toEqual({ id: 'poster' })
    expect(toKitItems([kit('t1', 'unconfirmed')], 'cup', () => undefined)[0]).toEqual({ id: 'main', output: { id: 't1', status: 'unconfirmed' } })
  })

  it('keeps checked receipts in the original product and slot and never offers a second check for them', () => {
    const kit = (id: string, output: Partial<CanvasOutput>, product = 'cup') => turn(id, {
      place: 'kit', referenceAssetIds: [product], outputs: [{ outputId: id, status: 'failed', kitItem: 'main', ...output }],
    })
    const turns = [
      kit('t1', { charge: 'charged' }),
      kit('t2', { charge: 'not-charged' }),
      kit('t3', { charge: 'refunded' }),
      kit('t4', { charge: 'not-charged', chargeChecked: true }),
      kit('t5', { status: 'unconfirmed' }),
      kit('t6', { status: 'unsaved' }),
      kit('t7', { charge: 'charged' }, 'shoe'),
      kit('t8', { status: 'done', assetId: 'new' }),
    ]
    const [main, poster] = toKitItems(turns, 'cup', (id) => id)
    expect(main.output).toEqual({ id: 't8', status: 'done', url: 'new' })
    expect(main.earlierIds).toEqual(['t5', 't6'])
    expect(main.earlierAttempts).toMatchObject([
      { id: 't1', attempt: 1, charge: 'charged' },
      { id: 't3', attempt: 3, charge: 'refunded' },
      { id: 't4', attempt: 4, charge: 'not-charged' },
      { id: 't5', attempt: 5, status: 'unconfirmed' },
      { id: 't6', attempt: 6, status: 'unsaved' },
    ])
    expect(poster).toEqual({ id: 'poster' })
  })

  it('hands the board the very same nodes until something about them changes', () => {
    const urls = new Map([['x', 'one']])
    const paint = createBoardPainter((assetId) => urls.get(assetId ?? ''), () => undefined, () => undefined)
    const node = { id: 'a', kind: 'image' as const, title: '', x: 0, y: 0, width: 1, height: 1 }
    const history = startHistory({ nodes: [{ ...node, assetId: 'x' }, { ...node, id: 'b', assetId: 'y' }], edges: [] })
    const first = paint(history)
    expect(first.present.nodes.map(({ previewUrl }) => previewUrl)).toEqual(['one', undefined])
    expect(paint(history)).toBe(first)
    urls.set('y', 'two')
    const second = paint(history)
    expect(second.present.nodes[0]).toBe(first.present.nodes[0])
    expect(second.present.nodes[1].previewUrl).toBe('two')
  })
})

describe('canvas pictures', () => {
  const image = (assetId: string) => ({ assetId, dataUrl: `data:${assetId}`, width: 1, height: 1 })

  it('asks for each picture once, three at a time, and tells the page once for a burst', async () => {
    vi.useFakeTimers()
    try {
      const waiting: (() => void)[] = []
      const changed = vi.fn()
      const fetchImage = vi.fn((assetId: string) => new Promise<ReturnType<typeof image>>((resolve) => { waiting.push(() => resolve(image(assetId))) }))
      const pictures = createCanvasPictures(fetchImage, changed)
      for (const id of ['a', 'b', 'c', 'd', 'a']) expect(pictures.get(id, 'thumbnail')).toBeUndefined()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImage).toHaveBeenCalledTimes(3)
      for (const answer of waiting.splice(0)) answer()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImage).toHaveBeenCalledTimes(4)
      waiting[0]()
      await vi.advanceTimersByTimeAsync(50)
      expect(changed).toHaveBeenCalledOnce()
      expect(pictures.get('d', 'thumbnail')).toEqual(image('d'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('distinguishes a finished thumbnail read with no usable data from a pending read', async () => {
    const fetchImage = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ customerMessage: '暂时无法显示。' })
      .mockResolvedValueOnce(image('a'))
    const pictures = createCanvasPictures(fetchImage, () => undefined)
    const pending = pictures.load('a', 'thumbnail')
    expect(pictures.problem('a')).toBeUndefined()
    await pending
    expect(pictures.problem('a')).toBe('unreadable')
    await pictures.load('a', 'thumbnail')
    expect(pictures.problem('a')).toBe('unreadable')
    await pictures.load('a', 'thumbnail')
    expect(pictures.problem('a')).toBeUndefined()
    expect(pictures.get('a', 'thumbnail')).toEqual(image('a'))
  })

  it('does not keep asking for a picture that is gone until told to try again', async () => {
    const fetchImage = vi.fn(async () => null)
    const pictures = createCanvasPictures(fetchImage, () => undefined)
    expect(await pictures.load('a', 'preview')).toBeNull()
    pictures.get('a', 'preview')
    expect(fetchImage).toHaveBeenCalledOnce()
    pictures.retryMissing()
    pictures.get('a', 'preview')
    await Promise.resolve()
    expect(fetchImage).toHaveBeenCalledTimes(2)
  })
  it('shows pictures by itself once the drive they stayed on is back, asking for only one of them until then', async () => {
    vi.useFakeTimers()
    try {
      let connected = false
      const ids = ['a', 'b', 'c']
      const fetchImage = vi.fn(async (assetId: string) => connected ? image(assetId) : { problem: 'elsewhere' as const, customerMessage: '请接回硬盘。' })
      // 跟真的一样：每说一次变了，界面就再画一遍。
      const draw = () => ids.map((id) => pictures.get(id, 'thumbnail')?.dataUrl)
      const pictures = createCanvasPictures(fetchImage, () => void draw())
      draw()
      await vi.advanceTimersByTimeAsync(100)
      expect(ids.map(pictures.problem)).toEqual(['elsewhere', 'elsewhere', 'elsewhere'])
      expect(fetchImage).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fetchImage).toHaveBeenCalledTimes(4)
      // 一直没接上，越看越少。
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fetchImage).toHaveBeenCalledTimes(4)
      connected = true
      await vi.advanceTimersByTimeAsync(31_000)
      expect(draw()).toEqual(['data:a', 'data:b', 'data:c'])
      expect(ids.map(pictures.problem)).toEqual([undefined, undefined, undefined])
      expect(fetchImage).toHaveBeenCalledTimes(7)
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(fetchImage).toHaveBeenCalledTimes(7)
    } finally {
      vi.useRealTimers()
    }
  })

  it('looks at once when the customer comes back to the window, and not at all for pictures that are nowhere', async () => {
    let connected = false
    const fetchImage = vi.fn(async (assetId: string) => assetId === 'gone'
      ? { problem: 'missing' as const, customerMessage: '图片没有找到。' }
      : connected ? image(assetId) : { problem: 'elsewhere' as const, customerMessage: '请接回硬盘。' })
    const pictures = createCanvasPictures(fetchImage, () => undefined)
    await pictures.load('gone', 'thumbnail')
    pictures.get('gone', 'thumbnail')
    pictures.lookAgain()
    expect(fetchImage).toHaveBeenCalledOnce()
    expect(pictures.problem('gone')).toBe('missing')
    await pictures.load('a', 'thumbnail')
    pictures.get('a', 'thumbnail')
    connected = true
    pictures.lookAgain()
    await vi.waitFor(() => expect(pictures.get('a', 'thumbnail')).toEqual(image('a')))
    expect(fetchImage).toHaveBeenCalledTimes(3)
  })
})

describe('canvas mapping, video', () => {
  it('writes how long a clip is the way players do', () => {
    expect([0.2, 5.04, 9.6, 61].map(describeDuration)).toEqual(['0:01', '0:05', '0:10', '1:01'])
  })

  it('takes only a shape the main program knows, never the nearest one', () => {
    expect(resolveVideoShape('9:16', 10)).toEqual({ ratio: '9:16', seconds: 10 })
    expect(resolveVideoShape('4:3', 10)).toBeNull()
    expect(resolveVideoShape('16:9', 6)).toBeNull()
    expect(resolveVideoShape(undefined, 5)).toBeNull()
  })

  it('shows a clip with its cover and address once it is made, and what it was made from', () => {
    const turn: CanvasTurn = {
      turnId: 't', place: 'video', createdAt: '2026-12-26T02:00:00.000Z', prompt: '跑鞋', modelId: 'm', modelName: 'MiniMax H3 Base', ratio: '16:9', referenceAssetIds: ['first'],
      video: { seconds: 10, firstFrameAssetId: 'first' }, outputs: [{ outputId: 'o', status: 'done', assetId: 'film' }],
    }
    const clip = (assetId: string | undefined) => assetId === 'film' ? { mediaUrl: 'xingmang-asset://canvas-video/film', durationSeconds: 9.6 } : undefined
    expect(toVideoTurns([turn], (assetId) => assetId && `picture-${assetId}`, clip)).toEqual([{
      id: 't', prompt: '跑鞋', detail: 'MiniMax H3 Base，10 秒', posterUrl: 'picture-film', videoUrl: 'xingmang-asset://canvas-video/film', durationLabel: '0:10',
      firstFrameUrl: 'picture-first', output: { id: 'o', status: 'done', url: 'picture-film' },
    }])
    const [failed] = toVideoTurns([{ ...turn, outputs: [{ outputId: 'o', status: 'failed', charge: 'unknown' }] }], () => undefined, clip)
    expect(failed.posterUrl).toBeUndefined()
    expect(failed.output).toEqual({ id: 'o', status: 'failed', charge: 'unknown', message: undefined })
  })
})
