import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as results from '../generation-results'
import { ChatGroupPreparationRequiredError } from '../chat-credential-coordinator'
import type { CanvasBoardDocument, CanvasGenerateKitInput } from '../ui-bridge/core/canvas-contract'
import { isCanvasBoardDocument } from './canvas-document'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { encodePng } from './canvas-pixels'
import { buildPictureFileName } from './canvas-service'
import { canvasServiceFixture, dataOf, draw, hold, lastTurn, relayAnswer } from './canvas-service.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const missing = randomUUID()

describe('canvas service: a board that is stored apart takes its records along', () => {
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })

  it('still knows after a restart what is unconfirmed, can check it, and asks before paying again', async () => {
    const fixture = await canvasServiceFixture()
    const first = fixture.open()
    const { projectId: from } = dataOf(await first.service.createProject({ name: '海报' }))
    fixture.relay.mockRejectedValueOnce(dropped())
    const { turnId } = dataOf(await first.service.generateImages(draw({ projectId: from })))
    await fixture.idle(first.host)
    const { projectId } = dataOf(await first.service.createProject({ name: '海报（刚才画的）', turnsFrom: from }))

    const { service, host } = fixture.open()
    const [turn] = dataOf(await service.listTurns({ place: 'board', projectId }))
    expect(turn).toMatchObject({ turnId, projectId, prompt: '一杯咖啡', outputs: [{ status: 'unconfirmed' }] })
    const [{ outputId }] = turn.outputs
    expect(dataOf(await service.checkOutput({ turnId, outputId, projectId })).outputs).toEqual([expect.objectContaining({ outputId, status: 'unconfirmed' })])
    const retry = draw({ projectId, retryOutputId: outputId })
    expect(await service.generateImages(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    dataOf(await service.generateImages({ ...retry, startNew: true }))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
    // 做过一次又没查清的，照样认得是同一格。
    const again = dataOf(await service.listTurns({ place: 'board', projectId })).at(-1)!
    expect(again.outputs).toEqual([expect.objectContaining({ status: 'done' })])
    expect(await service.generateImages(draw({ projectId, retryOutputId: again.outputs[0].outputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    // 原来那张的记录一条不少。
    expect(dataOf(await service.listTurns({ place: 'board', projectId: from })).map((item) => item.turnId)).toEqual([turnId])
  })

  it('shows a picture that was finished after the board was stored apart', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const { projectId: from } = dataOf(await service.createProject({}))
    const answer = hold<Response>()
    fixture.relay.mockReturnValueOnce(answer.promise)
    dataOf(await service.generateImages(draw({ projectId: from })))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalled())
    const { projectId } = dataOf(await service.createProject({ turnsFrom: from }))
    expect(dataOf(await service.listTurns({ place: 'board', projectId }))[0].outputs).toEqual([expect.objectContaining({ status: 'running' })])
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    const [{ outputs: [made] }] = dataOf(await service.listTurns({ place: 'board', projectId }))
    expect(made).toMatchObject({ status: 'done', assetId: expect.any(String) })
    expect(dataOf(await service.listAssets({ limit: 20 })).assets).toHaveLength(1)
  })

  it('makes no board when the records cannot be taken along, and simply an empty one when there are none', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const { projectId: from } = dataOf(await service.createProject({ name: '海报' }))
    const { projectId } = dataOf(await service.createProject({ name: '没画过图', turnsFrom: from }))
    expect(dataOf(await service.listTurns({ place: 'board', projectId }))).toEqual([])
    dataOf(await service.generateImages(draw({ projectId: from })))
    await fixture.idle(host)
    const file = path.join(fixture.account(), 'projects', 'v1', from, 'turns.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: 9 }))
    expect(await service.createProject({ name: '海报（刚才画的）', turnsFrom: from })).toMatchObject({ ok: false, error: { code: 'NEWER_VERSION' } })
    expect(dataOf(await service.listProjects()).map(({ name }) => name).sort()).toEqual(['没画过图', '海报'].sort())
  })
})

describe('canvas service: models', () => {
  it.each(['solov', 'solov-api'] as const)('keeps only price-confirmed images usable on %s and never caches that partial list', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const { service, host } = f.open()
    const credential = vi.spyOn(f.credentials, 'resolveCredential')
    const dedicated = siteId === 'solov' ? { image: true as const } : {}
    vi.mocked(f.modelSource.listGroups).mockResolvedValue([
      { name: '高', ratio: 2, ...dedicated }, { name: '缺', ratio: '0.5', ...dedicated }, { name: '低', ratio: 0.5, ...dedicated },
    ])
    let restored = false
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => {
      if (group === '缺' && !restored) throw new Error('quota exhausted')
      return group === '低' ? ['gpt-image-2'] : ['gemini-3.1-flash-image', 'gpt-image-2']
    })
    const partial = dataOf(await service.getGenerationOptions())
    expect(partial.image.flatMap(({ models }) => models.map(({ id }) => id))).toEqual(['gpt-image-2'])
    expect(partial.imageGroupsIncomplete).toBe(true)
    const gemini = draw({ modelId: 'gemini-3.1-flash-image' })
    expect(await service.generateImages(gemini)).toMatchObject({ ok: false, error: { code: 'IMAGE_GROUP_UNREAD' } })
    expect(credential).not.toHaveBeenCalled()
    expect(f.relay).not.toHaveBeenCalled()
    dataOf(await service.generateImages(draw()))
    await f.idle(host)
    expect(credential).toHaveBeenCalledExactlyOnceWith('低')
    restored = true
    const complete = dataOf(await service.getGenerationOptions())
    expect(complete.imageGroupsIncomplete).toBeUndefined()
    expect(complete.image.map(({ id }) => id)).toEqual(['openai', 'google'])
    expect(f.modelSource.listGroups).toHaveBeenCalledTimes(4)
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it.each([
    [1, '2', true], [0, 0, true], [1, 0.25, false], [1, 'unknown', false], [' ', 1, false], ['unknown', 4, false],
  ] as const)('compares a listed image group (%s) with one that went empty (%s)', async (ratio, missingRatio, usable) => {
    let time = Date.now()
    const f = await canvasServiceFixture({ now: () => time })
    let stopped = false
    vi.mocked(f.modelSource.listGroups).mockResolvedValue([{ name: '有', ratio }, { name: '缺', ratio: missingRatio }])
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => group === '缺' && stopped ? [] : ['gpt-image-2'])
    const { service } = f.open()
    expect(dataOf(await service.getGenerationOptions()).imageGroupsIncomplete).toBeUndefined()
    stopped = true
    time += 6 * 60_000
    const options = dataOf(await service.getGenerationOptions())
    expect(options.imageGroupsIncomplete).toBe(true)
    expect(options.image.map(({ id }) => id)).toEqual(usable ? ['openai'] : [])
    if (!usable) expect(await service.generateImages(draw())).toMatchObject({ ok: false, error: { code: 'IMAGE_GROUP_UNREAD' } })
    expect(f.relay).not.toHaveBeenCalled()
  })

  it.each([0.25, 1, 4, 'unknown'])('does not keep asking to read again for a group (%s) that never had an image model', async (ratio) => {
    const f = await canvasServiceFixture()
    vi.mocked(f.modelSource.listGroups).mockResolvedValue([{ name: '有', ratio: 1 }, { name: '停用', ratio }])
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => group === '有' ? ['gpt-image-2'] : [])
    const options = dataOf(await f.open().service.getGenerationOptions())
    expect(options.imageGroupsIncomplete).toBeUndefined()
    expect(options.image.map(({ id }) => id)).toEqual(['openai'])
  })

  it('still asks to read again when a dearer image group could not be read at all', async () => {
    const f = await canvasServiceFixture()
    vi.mocked(f.modelSource.listGroups).mockResolvedValue([{ name: '有', ratio: 1 }, { name: '坏', ratio: 2 }])
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => {
      if (group === '坏') throw new Error('offline')
      return ['gpt-image-2']
    })
    const options = dataOf(await f.open().service.getGenerationOptions())
    expect(options.imageGroupsIncomplete).toBe(true)
    expect(options.image.map(({ id }) => id)).toEqual(['openai'])
  })

  it('does not prepare a missing legacy group just to list a cheaper model', async () => {
    const f = await canvasServiceFixture({ siteId: 'solov-api' })
    const { service } = f.open()
    f.modelSource.prepareModels = vi.fn(async () => ['gpt-image-2'])
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => {
      if (group === '画图') throw new ChatGroupPreparationRequiredError()
      return ['gpt-image-2']
    })
    const options = dataOf(await service.getGenerationOptions())
    expect(options.image[0].models[0].id).toBe('gpt-image-2')
    expect(options.imageGroupsIncomplete).toBe(true)
    expect(f.modelSource.prepareModels).not.toHaveBeenCalled()
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('never probes general groups after an empty dedicated response', async () => {
    const { modelSource, open } = await canvasServiceFixture()
    vi.mocked(modelSource.listGroups).mockResolvedValue([
      { name: '普通', ratio: 1 }, { name: '空', ratio: 2, image: true }, { name: '无图', ratio: 1, image: true },
    ])
    vi.mocked(modelSource.listModels).mockImplementation(async (group) => {
      if (group === '空') return []
      return group === '普通' ? ['gpt-image-2'] : ['claude-sonnet-5']
    })
    expect(dataOf(await open().service.getGenerationOptions())).toMatchObject({ image: [], imageGroupsIncomplete: true })
    expect(modelSource.listModels).not.toHaveBeenCalledWith('普通')
  })

  it.each(['solov', 'solov-api'] as const)('never lists, caches or pays through a dearer image group after a partial read on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host } = fixture.open()
    const resolveCredential = vi.spyOn(fixture.credentials, 'resolveCredential')
    let online = false
    vi.mocked(fixture.modelSource.listModels).mockImplementation(async (group) => {
      if (!online && group === '画图便宜') throw new Error('offline')
      return ['gpt-image-2']
    })
    expect(dataOf(await service.getGenerationOptions())).toMatchObject({ image: [], imageGroupsIncomplete: true })
    expect(await service.generateImages(draw())).toMatchObject({
      ok: false, error: { code: 'IMAGE_GROUP_UNREAD', customerMessage: '有一组没读到，点一下重试。' },
    })
    expect(fixture.relay).not.toHaveBeenCalled()
    expect(resolveCredential).not.toHaveBeenCalled()
    online = true
    const options = dataOf(await service.getGenerationOptions())
    expect(options.image[0].models[0].id).toBe('gpt-image-2')
    expect(options.imageGroupsIncomplete).toBeUndefined()
    dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    expect(fixture.modelSource.listGroups).toHaveBeenCalledTimes(3)
    expect(resolveCredential).toHaveBeenCalledExactlyOnceWith('画图便宜')
  })

  it('never falls through to general groups when one dedicated image group is unread and the other is empty', async () => {
    const { modelSource, open } = await canvasServiceFixture()
    vi.mocked(modelSource.listGroups).mockResolvedValue([
      { name: '普通', ratio: 2 }, { name: '空', ratio: 1, image: true }, { name: '便宜', ratio: '0.5', image: true },
    ])
    vi.mocked(modelSource.listModels).mockImplementation(async (group) => {
      if (group === '便宜') throw new Error('offline')
      return group === '普通' ? ['gpt-image-2'] : []
    })
    expect(dataOf(await open().service.getGenerationOptions())).toMatchObject({ image: [], imageGroupsIncomplete: true })
    expect(modelSource.listModels).not.toHaveBeenCalledWith('普通')
  })

  it.each(['read', 'prepare'] as const)('stops before the first model request when the account changes during a group %s', async (action) => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const { modelSource, login } = fixture
    modelSource.prepareModels = vi.fn(async () => ['gpt-image-2'])
    vi.mocked(modelSource.listGroups).mockImplementationOnce(async () => {
      login.switching = true
      return [{ name: '画图', ratio: 1, image: true }]
    })
    const result = action === 'read' ? service.getGenerationOptions() : service.getGenerationOptions({ prepareForGeneration: true })
    await expect(result).rejects.toThrow('账号正在切换')
    expect(modelSource.listModels).not.toHaveBeenCalled()
    expect(modelSource.prepareModels).not.toHaveBeenCalled()
  })

  it('lists the drawing models of the account and picks the cheapest group for each', async () => {
    const fixture = await canvasServiceFixture()
    const resolveCredential = vi.spyOn(fixture.credentials, 'resolveCredential')
    const { service, host } = fixture.open()
    const { image, video } = dataOf(await service.getGenerationOptions())
    expect(image.map(({ id }) => id)).toEqual(['openai', 'google'])
    expect(video).toEqual([])
    await service.generateImages(draw())
    await fixture.idle(host)
    expect(fixture.modelSource.listGroups).toHaveBeenCalledTimes(1)
    expect(resolveCredential).toHaveBeenCalledExactlyOnceWith('画图便宜')
  })
})

describe('canvas service: editing and kits', () => {
  it.each(['solov', 'solov-api'] as const)('allows a different edit after switching accounts and replacing the drive on %s', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const { service, host, desk, events } = f.open()
    const source = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    const originalProject = await desk.standaloneProject(f.state.userId)
    const reply = hold<Response>()
    f.relay.mockImplementationOnce(() => reply.promise)
    const first = {
      assetId: source.assetId, modelId: 'gpt-image-2', count: 1, clientRequestId: randomUUID(),
      recipe: { tool: 'background' as const, prompt: '换成蓝色' },
    }
    const old = dataOf(await service.editImage(first))
    await f.seen(() => expect(f.relay).toHaveBeenCalledOnce())
    await f.seen(() => expect(lastTurn(events).outputs[0].status).toBe('running'))
    await f.moveDisk(f.mediaRoot, path.join(f.base, '离线'))
    reply.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await f.idle(host)
    expect(desk.countUnsavedResults()).toBe(1)
    await f.switchAccount(8)
    dataOf(await service.importPictureBytes({ name: '茶壶', bytes: await solidPng(5, 5) }))
    expect(dataOf(await service.listTurns({ place: 'edit' }))).toEqual([])
    const restore = desk.restore
    const busy = vi.spyOn(desk, 'restore').mockImplementation((userId, key, request) => {
      if (key.requestId === old.outputs[0].outputId) return Promise.reject(new Error('busy'))
      return restore(userId, key, request)
    })
    await f.switchAccount(7)
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新盘'))
    const { assetId } = dataOf(await service.importPictureBytes({ name: '瓶子', bytes: await solidPng(30, 10) }))
    const next = { ...first, assetId, clientRequestId: randomUUID(), recipe: { tool: 'background' as const, prompt: '换成红色' } }
    const sent = dataOf(await service.editImage(next))
    await f.idle(host)
    expect(dataOf(await service.editImage(next))).toMatchObject({ turnId: sent.turnId, outputs: [{ status: 'done' }] })
    expect(await service.editImage({ ...next, clientRequestId: old.turnId })).toMatchObject({
      ok: false, error: { code: 'PREVIOUS_UNRESOLVED' },
    })
    const original = { turnId: old.turnId, outputId: old.outputs[0].outputId }
    const missing = { ok: false, error: { code: 'NOT_FOUND', customerMessage: expect.stringContaining('用量明细') } }
    expect(await service.checkOutput(original)).toMatchObject(missing)
    expect(await service.editImage({ ...next, clientRequestId: randomUUID(), retryOutputId: original.outputId, startNew: true })).toMatchObject(missing)
    expect((await desk.list(f.state.userId, originalProject)).requests).toEqual([])
    busy.mockRestore()
    expect(dataOf(await service.checkOutput(original))).toMatchObject({ turnId: old.turnId, outputs: [{ status: 'done' }] })
    expect(desk.countUnsavedResults()).toBe(0)
    expect(f.relay).toHaveBeenCalledTimes(2)
  })

  it.each(['solov', 'solov-api'] as const)('recovers each edit separately when only its sibling was registered on the new drive on %s', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const { service, host, desk } = f.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    const failed = vi.spyOn(results, 'stashGenerationResult').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    const { turnId, outputs } = dataOf(await service.editImage({
      assetId, modelId: 'gpt-image-2', count: 2, clientRequestId: randomUUID(), recipe: { tool: 'background', prompt: '换成蓝色' },
    }))
    await f.idle(host)
    failed.mockRestore()
    expect(desk.countUnsavedResults()).toBe(2)
    await f.moveDisk(f.mediaRoot, path.join(f.base, '离线'))
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新盘'))
    const restore = desk.restore
    const busy = vi.spyOn(desk, 'restore').mockImplementation((userId, key, request) => {
      if (key.requestId === outputs[0].outputId) return Promise.reject(new Error('busy'))
      return restore(userId, key, request)
    })
    const [listed] = dataOf(await service.listTurns({ place: 'edit' }))
    expect(listed.outputs[1]).toMatchObject({ outputId: outputs[1].outputId, status: 'unsaved' })
    busy.mockRestore()
    if (siteId === 'solov-api') {
      const [reopened] = dataOf(await service.listTurns({ place: 'edit' }))
      expect(reopened.outputs.map(({ status }) => status)).toEqual(['unsaved', 'unsaved'])
    }
    for (const [index, { outputId }] of outputs.entries()) {
      const checked = dataOf(await service.checkOutput({ turnId, outputId }))
      expect(checked.outputs[index]).toMatchObject({ outputId, status: 'done', assetId: expect.any(String) })
    }
    expect(desk.countUnsavedResults()).toBe(0)
    expect(f.relay).toHaveBeenCalledTimes(2)
  })

  it('does not let one unavailable edit hide another pending download on the new drive', async () => {
    const f = await canvasServiceFixture()
    const { service, host, desk } = f.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    f.relay.mockImplementation(async () => relayAnswer({ data: [{ url: 'https://files.example.test/picture' }] }))
    f.download.mockRejectedValue(new Error('offline'))
    const edits = []
    for (const prompt of ['蓝色', '红色']) {
      edits.push(dataOf(await service.editImage({
        assetId, modelId: 'gpt-image-2', count: 1, clientRequestId: randomUUID(), recipe: { tool: 'background', prompt },
      })))
      await f.idle(host)
    }
    await f.moveDisk(f.mediaRoot, path.join(f.base, '离线'))
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '替换盘'))
    vi.spyOn(desk, 'restore').mockRejectedValueOnce(new Error('busy'))
    const listed = dataOf(await service.listTurns({ place: 'edit' }))
    expect(listed).toContainEqual(expect.objectContaining({ turnId: edits[1].turnId }))
    const { turnId, outputs: [{ outputId }] } = edits[0]
    f.download.mockResolvedValue(await solidPng(32, 16))
    expect(dataOf(await service.checkOutput({ turnId, outputId })).outputs[0].status).toBe('done')
    expect(f.relay).toHaveBeenCalledTimes(2)
    expect(f.download).toHaveBeenCalledTimes(3)
  })

  it.each(['solov', 'solov-api'] as const)('saves an edit from memory when the drive with the original was replaced on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host, events, desk } = fixture.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    const failed = vi.spyOn(results, 'stashGenerationResult').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.editImage({
      assetId, modelId: 'gpt-image-2', count: 1, clientRequestId: randomUUID(),
      recipe: { tool: 'background', prompt: '换成蓝色' },
    }))
    await fixture.idle(host)
    failed.mockRestore()
    expect(lastTurn(events).outputs[0].status).toBe('unsaved')
    expect(desk.countUnsavedResults()).toBe(1)
    await fixture.moveDisk(fixture.mediaRoot, path.join(fixture.base, '不在原处的盘'))
    await fixture.inbox.mediaRoots.replaceLost(fixture.state.userId, path.join(fixture.base, '新盘'))
    expect(dataOf(await service.listTurns({ place: 'edit' }))).toMatchObject([{ turnId, outputs: [{ outputId, status: 'unsaved' }] }])
    const checked = dataOf(await service.checkOutput({ turnId, outputId }))
    expect(checked.outputs[0]).toMatchObject({ status: 'done', assetId: expect.any(String) })
    expect(dataOf(await service.listAssets({ limit: 10 })).assets).toMatchObject([{ assetId: checked.outputs[0].assetId, origin: 'edited' }])
    expect(desk.countUnsavedResults()).toBe(0)
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('sends a mask of the picture size and refuses an empty selection without sending', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const source = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    const base = { assetId: source.assetId, modelId: 'gpt-image-2', count: 1 }
    expect(await service.editImage({ ...base, clientRequestId: randomUUID(), recipe: { tool: 'mask', prompt: '换成蓝色', strokes: [] } }))
      .toMatchObject({ ok: false, error: { code: 'PICTURE_UNSUPPORTED' } })
    expect(fixture.relay).not.toHaveBeenCalled()
    const strokes = [{ tool: 'brush' as const, points: [[0.2, 0.5], [0.8, 0.5]] as const, width: 0.1 }]
    dataOf(await service.editImage({ ...base, clientRequestId: randomUUID(), recipe: { tool: 'mask', prompt: '换成蓝色', strokes } }))
    await fixture.idle(host)
    const form = fixture.relay.mock.calls[0][1]!.body as FormData
    const mask = Buffer.from(await (form.get('mask') as File).arrayBuffer())
    expect([mask.readUInt32BE(16), mask.readUInt32BE(20)]).toEqual([40, 20])
    expect(lastTurn(events)).toMatchObject({ place: 'edit', prompt: '换成蓝色' })
    expect(dataOf(await service.listAssets({ limit: 1 })).assets[0]).toMatchObject({ origin: 'edited' })
  })

  /** 文件很小、尺寸很大的图：真的画一张要占几百 MB，这里只改文件头。 */
  async function hugePng(width: number, height: number): Promise<Buffer> {
    const bytes = await solidPng(1, 1)
    bytes.writeUInt32BE(width, 16)
    bytes.writeUInt32BE(height, 20)
    return bytes
  }

  it('refuses a picture with too many pixels before taking memory, in plain words and without sending', async () => {
    const fixture = await canvasServiceFixture()
    const { service, events } = fixture.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '很大', bytes: await hugePng(9_000, 9_000) }))
    const customerMessage = '这张图片的尺寸太大了，请换一张小一点的。'
    const refused = { ok: false, error: { code: 'PICTURE_UNSUPPORTED', customerMessage } }
    const strokes = [{ tool: 'brush' as const, points: [[0.2, 0.5], [0.8, 0.5]] as const, width: 0.1 }]
    expect(await service.editImage({ assetId, modelId: 'gpt-image-2', count: 1, clientRequestId: randomUUID(), recipe: { tool: 'mask', prompt: '换成蓝色', strokes } }))
      .toMatchObject(refused)
    expect(await service.cropPicture({ assetId, box: { x: 0, y: 0, width: 10, height: 10 } })).toMatchObject(refused)
    const { workId } = dataOf(await service.cutoutPicture({ assetId }))
    await fixture.seen(() => expect(events).toContainEqual(expect.objectContaining({ type: 'local-work-finished', workId, customerMessage })))
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it('refuses to extend a thin picture into a huge one', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const bytes = await hugePng(1, 12_000)
    const { assetId } = dataOf(await service.importPictureBytes({ name: '细长', bytes }))
    fixture.decoded.set(bytes.toString('base64'), { width: 1, height: 12_000, rgba: new Uint8Array(48_000) })
    expect(await service.editImage({ assetId, modelId: 'gpt-image-2', count: 1, clientRequestId: randomUUID(), recipe: { tool: 'extend', prompt: '', sides: ['left', 'right'] } }))
      .toMatchObject({ ok: false, error: { code: 'PICTURE_UNSUPPORTED', customerMessage: '扩出来的图会太大，请换一张小一点的。' } })
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it('makes one request for each kit picture and labels which one it is', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const product = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    dataOf(await service.generateKit({ clientRequestId: randomUUID(), modelId: 'gpt-image-2', productAssetId: product.assetId, items: ['main', 'banner'] }))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
    expect(lastTurn(events).outputs.map(({ kitItem }) => kitItem)).toEqual(['main', 'banner'])
  })
})

describe('canvas service: asking before a kit picture is paid for twice', () => {
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })

  async function kitFixture() {
    const fixture = await canvasServiceFixture()
    const opened = fixture.open()
    const product = dataOf(await opened.service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    const kit = (items: CanvasGenerateKitInput['items'], extra: Partial<CanvasGenerateKitInput> = {}): CanvasGenerateKitInput => (
      { clientRequestId: randomUUID(), modelId: 'gpt-image-2', productAssetId: product.assetId, items, ...extra }
    )
    return { fixture, ...opened, product, kit }
  }

  const unresolved = { ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } }

  it('sends nothing while the last one is unconfirmed, also for a mixed choice and after a restart', async () => {
    const { fixture, service, host, events, kit } = await kitFixture()
    fixture.relay.mockRejectedValueOnce(dropped())
    dataOf(await service.generateKit(kit(['main'])))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'unconfirmed', kitItem: 'main' })
    expect(await service.generateKit(kit(['main']))).toMatchObject(unresolved)
    expect(await service.generateKit(kit(['poster', 'main']))).toMatchObject(unresolved)
    const again = fixture.open()
    expect(await again.service.generateKit(kit(['main']))).toMatchObject(unresolved)
    expect(await again.service.generateKit(kit(['main', 'poster']))).toMatchObject(unresolved)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    expect(dataOf(await again.service.listTurns({ place: 'kit' }))).toHaveLength(1)
    dataOf(await again.service.generateKit(kit(['main', 'poster'], { startNew: true })))
    await fixture.idle(again.host)
    expect(fixture.relay).toHaveBeenCalledTimes(3)
  })

  it('still asks when the last one is filed under the number of another media folder', async () => {
    const { fixture, service, host, kit } = await kitFixture()
    fixture.relay.mockRejectedValueOnce(dropped())
    dataOf(await service.generateKit(kit(['main'])))
    await fixture.idle(host)
    // 搬回原来的文件夹以后，记录合在一起，编号用的是后来那块盘的（media-root-move.ts）。
    const standalone = path.join(fixture.account(), 'requests', 'standalone.json')
    fs.writeFileSync(standalone, JSON.stringify({ ...JSON.parse(fs.readFileSync(standalone, 'utf8')), projectId: randomUUID() }) + '\n')
    const again = fixture.open()
    expect(await again.service.generateKit(kit(['main']))).toMatchObject(unresolved)
    expect(await again.service.generateKit(kit(['poster', 'main']))).toMatchObject(unresolved)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    dataOf(await again.service.generateKit(kit(['poster'])))
    await fixture.idle(again.host)
    dataOf(await again.service.generateKit(kit(['main'], { startNew: true })))
    await fixture.idle(again.host)
    expect(fixture.relay).toHaveBeenCalledTimes(3)
  })

  it('recognises the same product picture when it was picked again', async () => {
    const { fixture, service, host, kit } = await kitFixture()
    fixture.relay.mockRejectedValueOnce(dropped())
    dataOf(await service.generateKit(kit(['main'])))
    await fixture.idle(host)
    const { assetId: productAssetId } = dataOf(await service.importPictureBytes({ name: '又选了一遍', bytes: await solidPng(40, 20) }))
    expect(await service.generateKit(kit(['main'], { productAssetId }))).toMatchObject(unresolved)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('asks as well when the last one was paid for but could not be stored', async () => {
    const { fixture, service, host, events, kit } = await kitFixture()
    const publish = vi.spyOn(results, 'publishGenerationResult').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    const turn = dataOf(await service.generateKit(kit(['main'])))
    await fixture.idle(host)
    publish.mockRestore()
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'unsaved' })
    expect(await service.generateKit(kit(['main']))).toMatchObject(unresolved)
    expect(dataOf(await service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId })).outputs[0]).toMatchObject({ status: 'done' })
    dataOf(await service.generateKit(kit(['main'])))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('does not ask for another picture kind, another product or after a finished one', async () => {
    const { fixture, service, host, kit } = await kitFixture()
    dataOf(await service.generateKit(kit(['banner'])))
    await fixture.idle(host)
    dataOf(await service.generateKit(kit(['banner'])))
    await fixture.idle(host)
    fixture.relay.mockRejectedValueOnce(dropped())
    dataOf(await service.generateKit(kit(['main'])))
    await fixture.idle(host)
    dataOf(await service.generateKit(kit(['poster'])))
    const { assetId: productAssetId } = dataOf(await service.importPictureBytes({ name: '盘子', bytes: await solidPng(20, 40) }))
    dataOf(await service.generateKit(kit(['main'], { productAssetId })))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(5)
  })

  it('sends once when two clicks for the same picture arrive together', async () => {
    const { fixture, service, host, kit } = await kitFixture()
    const answers = await Promise.all([service.generateKit(kit(['main'])), service.generateKit(kit(['main', 'poster']))])
    expect(answers.filter(({ ok }) => ok)).toHaveLength(1)
    expect(answers.find(({ ok }) => !ok)).toMatchObject({ error: { code: 'STILL_RUNNING' } })
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(answers[0].ok ? 1 : 2)
  })
})

describe('canvas service: local work', () => {
  it.each(['cutout', 'upscale'] as const)('reports the stored %s picture once without sending a request', async (operation) => {
    function subject(backgroundAlpha: number) {
      const rgba = Buffer.alloc(5 * 3 * 4, Buffer.from([255, 255, 255, backgroundAlpha]))
      rgba.set([255, 0, 0, 255], (5 + 2) * 4)
      return { width: 5, height: 3, rgba }
    }
    const enlarged = await solidPng(10, 6)
    const fixture = await canvasServiceFixture({ upscale: async () => enlarged })
    const { service, host, events } = fixture.open()
    const pixels = subject(255)
    const bytes = await encodePng(pixels)
    fixture.decoded.set(bytes.toString('base64'), pixels)
    const source = dataOf(await service.importPictureBytes({ name: '杯子.png', bytes }))
    const { workId } = dataOf(operation === 'cutout'
      ? await service.cutoutPicture({ assetId: source.assetId })
      : await service.upscalePicture({ assetId: source.assetId, factor: 2 }))
    await fixture.idle(host)

    const { assets } = dataOf(await service.listAssets({ limit: 20 }))
    expect(assets).toHaveLength(2)
    expect(assets).toContainEqual(source)
    const [asset] = assets.filter(({ assetId }) => assetId !== source.assetId)
    const expected = operation === 'cutout' ? { title: '杯子 抠图', width: 5, height: 3 } : { title: '杯子 放大 2 倍', width: 10, height: 6 }
    expect(asset).toMatchObject({ kind: 'image', origin: 'local', ...expected })
    expect(events.filter(({ type }) => type === 'local-work-finished')).toEqual([{
      type: 'local-work-finished', sessionRevision: fixture.state.revision, workId, asset,
    }])
    const image = dataOf(await service.getAssetImage({ assetId: asset.assetId, size: 'preview' }))
    const result = operation === 'cutout' ? await encodePng(subject(0)) : enlarged
    expect(image.dataUrl).toBe(`data:image/png;base64,${result.toString('base64')}`)
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it('crops, cuts out and reports each local job once, without a request', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const source = dataOf(await service.importPictureBytes({ name: '杯子.png', bytes: await fixture.picture(20, 10) }))
    const cropped = dataOf(await service.cropPicture({ assetId: source.assetId, box: { x: 0, y: 0, width: 10, height: 10 } }))
    expect(cropped).toMatchObject({ width: 10, height: 10, origin: 'local' })
    const { workId } = dataOf(await service.cutoutPicture({ assetId: source.assetId }))
    await fixture.idle(host)
    const finished = events.filter(({ type }) => type === 'local-work-finished')
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ workId })
    expect(await service.upscalePicture({ assetId: source.assetId, factor: 2 })).toMatchObject({ ok: false })
    expect(dataOf(await service.getOverview()).features.upscale).toBe(false)
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it('stores the enlarged picture and drops it when the account changed meanwhile', async () => {
    const gate = hold<Buffer>()
    const started = hold<void>()
    const upscale = vi.fn(() => {
      started.release()
      return gate.promise
    })
    const fixture = await canvasServiceFixture({ upscale })
    const { service, host, events } = fixture.open()
    const source = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(20, 10) }))
    dataOf(await service.upscalePicture({ assetId: source.assetId, factor: 4 }))
    await started.promise
    expect(upscale).toHaveBeenCalledWith(expect.any(Buffer), { width: 20, height: 10 }, 4, expect.any(AbortSignal))
    await fixture.switchAccount(8)
    const before = events.length
    gate.release(await solidPng(80, 40))
    await fixture.idle(host)
    expect(events).toHaveLength(before)
    expect(dataOf(await service.listAssets({ limit: 20 })).assets).toEqual([])
  })
})

describe('canvas service: pictures in and out', () => {
  it('imports from a dialog and says nothing when the customer closed it', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    expect(await service.importPictures({ source: 'files', multiple: true })).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    fixture.dialogs.pickPictures.mockResolvedValue(['a.png', 'b.png'])
    const { assets, skipped } = dataOf(await service.importPictures({ source: 'files', multiple: true }))
    expect({ titles: assets.map(({ title }) => title), skipped }).toEqual({ titles: ['a', 'b'], skipped: 0 })
    expect(await service.importPictures({ source: 'clipboard', multiple: false })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await service.importPictureBytes({ name: 'x', bytes: Buffer.from('not a picture') })).toMatchObject({ ok: false, error: { code: 'PICTURE_UNSUPPORTED' } })
  })

  it('counts the picked pictures that could not be taken in, and fails when none could', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    fixture.dialogs.readPicture.mockImplementation(async (filePath) => ({ name: filePath, bytes: filePath === 'b.png' ? await solidPng(6, 4) : Buffer.from('not a picture') }))
    fixture.dialogs.pickPictures.mockResolvedValue(['a.gif', 'b.png', 'c.txt'])
    expect(dataOf(await service.importPictures({ source: 'files', multiple: true }))).toMatchObject({
      assets: [{ title: 'b' }], skipped: 2, skippedReason: '“a.gif”等 2 张打不开。',
    })
    fixture.dialogs.pickPictures.mockResolvedValue(['b.png', 'c.txt'])
    expect(dataOf(await service.importPictures({ source: 'files', multiple: true })).skippedReason).toBe('“c.txt”打不开，请换成 PNG、JPG 或 WebP 再试。')
    fixture.dialogs.pickPictures.mockResolvedValue(['a.gif'])
    const customerMessage = '“a.gif”打不开，请换成 PNG、JPG 或 WebP 再试。'
    expect(await service.importPictures({ source: 'files', multiple: true })).toMatchObject({ ok: false, error: { code: 'PICTURE_UNSUPPORTED', customerMessage } })
    expect(await service.importPictureBytes({ name: 'a.gif', bytes: Buffer.from('not a picture') })).toMatchObject({ ok: false, error: { customerMessage } })
  })

  it('goes on after a picture that could not be stored and says how many are there', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const assetIds: string[] = []
    for (const name of ['一', '二', '三']) assetIds.push(dataOf(await service.importPictureBytes({ name, bytes: await solidPng(20, 10) })).assetId)
    fixture.dialogs.pickSaveFolder.mockResolvedValue('C:/unit')
    fixture.dialogs.addPicture.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('in use'))
    expect(dataOf(await service.exportPictures({ assetIds: [...assetIds, missing] }))).toEqual({ saved: 2, failed: 2 })
    expect(fixture.dialogs.addPicture.mock.calls.map(([, name]) => name)).toEqual(['一.png', '二.png', '三.png'])
    fixture.dialogs.addPicture.mockRejectedValue(new Error('full'))
    expect(await service.exportPictures({ assetIds })).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED' } })
  })

  it('exports one with a save dialog and several into a folder', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const first = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(20, 10) }))
    const second = dataOf(await service.importPictureBytes({ name: '盘子', bytes: await solidPng(10, 20) }))
    fixture.dialogs.pickSavePath.mockResolvedValue('C:/unit/out.png')
    expect(dataOf(await service.exportPictures({ assetIds: [first.assetId] }))).toEqual({ saved: 1, failed: 0 })
    expect(fixture.dialogs.pickSavePath).toHaveBeenCalledWith('杯子.png')
    fixture.dialogs.pickSaveFolder.mockResolvedValue('C:/unit')
    expect(dataOf(await service.exportPictures({ assetIds: [first.assetId, second.assetId] }))).toEqual({ saved: 2, failed: 0 })
    expect(fixture.dialogs.addPicture.mock.calls.map(([, name]) => name)).toEqual(['杯子.png', '盘子.png'])
  })

  it('hands small pictures over as they are and shrinks the big ones', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const small = dataOf(await service.importPictureBytes({ name: '小', bytes: await solidPng(20, 10) }))
    const large = dataOf(await service.importPictureBytes({ name: '大', bytes: await solidPng(900, 600) }))
    expect(dataOf(await service.getAssetImage({ assetId: small.assetId, size: 'thumbnail' }))).toMatchObject({ width: 20, dataUrl: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(dataOf(await service.getAssetImage({ assetId: large.assetId, size: 'thumbnail' }))).toMatchObject({ width: 900, height: 600, dataUrl: 'data:image/jpeg;base64,c21hbGw=' })
    expect(dataOf(await service.getAssetImage({ assetId: large.assetId, size: 'preview' })).dataUrl).toMatch(/^data:image\/png/)
  })

  it('makes a file name every system accepts', () => {
    expect(buildPictureFileName('a/b:c?', 'png')).toBe('a b c.png')
    expect(buildPictureFileName('CON', 'jpg')).toBe('图片.jpg')
    expect(buildPictureFileName('..', 'webp')).toBe('图片.webp')
    for (const title of ['con.txt', 'Nul .backup', 'lpt1.a.b', 'COM¹']) expect(buildPictureFileName(title, 'png')).toBe('图片.png')
    for (const title of ['console.log', '杯子.con', 'com10']) expect(buildPictureFileName(title, 'png')).toBe(`${title}.png`)
  })
})

describe('canvas service: boards, templates and the classic canvas', () => {
  const document: CanvasBoardDocument = {
    nodes: [{ id: 'a', kind: 'text', title: '文字', x: 0, y: 0, width: 200, height: 80, text: '你好', state: 'running', operationId: missing }], edges: [],
  }

  it('creates, saves, renames, deletes and restores a board and announces the list only when it changed', async () => {
    const fixture = await canvasServiceFixture()
    const { service, events } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ name: '海报' }))
    const listChanges = () => events.filter(({ type }) => type === 'projects-changed').length
    expect(listChanges()).toBe(1)
    const kept = { ...document, nodes: [{ ...document.nodes[0], state: 'failed' as const }] }
    dataOf(await service.saveProject({ projectId, baseRevision: revision, document: kept }))
    expect(listChanges()).toBe(1)
    dataOf(await service.renameProject({ projectId, name: '新海报' }))
    dataOf(await service.deleteProject({ projectId }))
    expect(dataOf(await service.listProjects())).toEqual([])
    dataOf(await service.restoreProject({ projectId }))
    expect(dataOf(await service.listProjects())).toMatchObject([{ projectId, name: '新海报' }])
    expect(dataOf(await fixture.open().service.openProject({ projectId }))).toMatchObject({ name: '新海报', document: kept })
    expect(await service.openProject({ projectId: missing })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', retryable: false } })
  })

  it('saves an edited board with a newer backup and keeps both earlier files byte for byte', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({}))
    const directory = path.join(fixture.account(), 'projects', 'v1', projectId)
    const file = path.join(directory, 'project.json')
    const before = fs.readFileSync(file)
    const newer = '{"version":7,"title":"另一版"}'
    fs.writeFileSync(file + '.bak', newer)
    dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
    expect(dataOf(await fixture.open().service.openProject({ projectId })).document).toEqual(document)
    expect(fs.readFileSync(file + '.bak')).toEqual(before)
    const aside = fs.readdirSync(directory).filter((name) => name.startsWith('project.json.newer-'))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(path.join(directory, aside[0]), 'utf8')).toBe(newer)
  })

  it.each([
    ['solov', '2.0'], ['solov-api', '2.0'], ['solov', '2e0'], ['solov-api', '2e0'],
  ] as const)('preserves both prompt files on %s with a broken body after version %s', async (siteId, version) => {
    const f = await canvasServiceFixture({ siteId })
    const { service } = f.open()
    const file = path.join(f.account(), 'projects', 'v1', 'prompts.json')
    const prompt = { title: '我的', text: '甲', category: '我的' }
    dataOf(await service.savePrompt(prompt))
    dataOf(await service.savePrompt({ ...prompt, text: '乙\n下一行' }))
    const backup = fs.readFileSync(file + '.bak')
    const newer = fs.readFileSync(file, 'utf8').replace('"version":1', '"version":' + version)
    const broken = newer.replace('\\n', '\\q')
    expect(() => JSON.parse(broken)).toThrow()
    const update = { ok: false, error: { code: 'NEWER_VERSION' } }
    for (const text of [newer, broken]) {
      fs.writeFileSync(file, text)
      expect(await service.listPrompts()).toMatchObject(update)
      expect(await service.savePrompt({ ...prompt, text: '丙' })).toMatchObject(update)
      expect(fs.readFileSync(file, 'utf8')).toBe(text)
      expect(fs.readFileSync(file + '.bak')).toEqual(backup)
    }
  })

  it.each(['solov', 'solov-api'] as const)('protects the newer prompt shelf when a damaged escape breaks JSON parsing on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service } = fixture.open()
    const file = path.join(fixture.account(), 'projects', 'v1', 'prompts.json')
    const prompt = { title: '我的', text: '甲', category: '我的' }
    dataOf(await service.savePrompt(prompt))
    dataOf(await service.savePrompt({ ...prompt, text: '乙\n下一行' }))
    const backup = fs.readFileSync(file + '.bak')
    const newer = Buffer.from(fs.readFileSync(file, 'utf8').replace('"version":1', '"version":2'))
    const escape = newer.indexOf('\\n')
    expect(escape).toBeGreaterThan(0)
    newer[escape + 1] = 0xff
    expect(() => JSON.parse(newer.toString('utf8'))).toThrow()
    fs.writeFileSync(file, newer)
    const reopened = fixture.open().service
    const update = { ok: false, error: { code: 'NEWER_VERSION' } }
    for (const text of ['丙', '丁']) {
      expect(await reopened.listPrompts()).toMatchObject(update)
      expect(await reopened.savePrompt({ ...prompt, text })).toMatchObject(update)
      expect(fs.readFileSync(file)).toEqual(newer)
      expect(fs.readFileSync(file + '.bak')).toEqual(backup)
    }
  })

  it.each(['solov', 'solov-api'] as const)('keeps a newer prompt shelf and its previous copy intact despite broken text on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service } = fixture.open()
    const file = path.join(fixture.account(), 'projects', 'v1', 'prompts.json')
    const prompt = { title: '我的', text: '第一条', category: '我的' }
    dataOf(await service.savePrompt(prompt))
    dataOf(await service.savePrompt({ ...prompt, text: '第二条' }))
    const backup = fs.readFileSync(file + '.bak')
    const newer = Buffer.from(fs.readFileSync(file, 'utf8').replace('"version":1', '"version":2'))
    const start = newer.indexOf('第二条')
    expect(start).toBeGreaterThan(0)
    newer[start + 2] = 0xff
    fs.writeFileSync(file, newer)

    const reopened = fixture.open().service
    const update = { ok: false, error: { code: 'NEWER_VERSION' } }
    expect(await reopened.savePrompt({ ...prompt, text: '第三条' })).toMatchObject(update)
    expect(await reopened.listPrompts()).toMatchObject(update)
    expect(fs.readFileSync(file)).toEqual(newer)
    expect(fs.readFileSync(file + '.bak')).toEqual(backup)
  })

  it.each([
    ['EACCES', '权限', '{"version":2}'],
    ['EBUSY', '占用', '{'],
    ['EROFS', '只读', '{"version":2}'],
    ['EIO', '改名', '{'],
  ])('stops with a safe explanation when moving a prompt backup fails with %s', async (code, reason, backup) => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const file = path.join(fixture.account(), 'projects', 'v1', 'prompts.json')
    const input = { title: '我的', text: '之前的', category: '我的' }
    dataOf(await service.savePrompt(input))
    const before = fs.readFileSync(file)
    fs.writeFileSync(file + '.bak', backup)
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('private path ' + file), { code })
    })
    const next = { ...input, text: '新输入' }
    const result = await service.savePrompt(next)
    expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED', retryable: true, customerMessage: expect.stringContaining(reason) } })
    if (!result.ok) expect(result.error.customerMessage).not.toMatch(/硬盘空间|private path|prompts\.json/)
    expect(fs.readFileSync(file)).toEqual(before)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(backup)
    rename.mockRestore()
    expect(dataOf(await service.savePrompt(next)).text).toBe(next.text)
  })

  it('never writes over another copy that was changed exactly as many times, and goes on after the same one was only renamed or put away', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ name: '海报' }))
    const draw = (text: string): CanvasBoardDocument => ({ nodes: [{ ...document.nodes[0], text }], edges: [] })
    const first = dataOf(await service.saveProject({ projectId, baseRevision: revision, document: draw('手上的') }))
    expect(dataOf(await service.renameProject({ projectId, name: '新海报' })).revision).toBe(first.revision)
    dataOf(await service.deleteProject({ projectId }))
    // 收起来的时候不往里写。
    expect(await service.saveProject({ projectId, baseRevision: first.revision, document: draw('late') })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    dataOf(await service.restoreProject({ projectId }))
    fixture.state.time += 60_000
    expect(dataOf(await service.openProject({ projectId })).revision).toBe(first.revision)
    const second = dataOf(await service.saveProject({ projectId, baseRevision: first.revision, document: draw('又画一笔') }))
    // 文件里记的还是改过几次：新建、存、改名、删、拿回来、存。
    const file = path.join(fixture.account(), 'projects', 'v1', projectId, 'project.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(stored.revision).toBe(6)

    // 换到以前备份的文件夹：同一张、同样改过这么多次，画的是别的。
    const backup = JSON.stringify({ ...stored, document: draw('备份里画的') })
    fs.writeFileSync(file, backup)
    expect(await service.saveProject({ projectId, baseRevision: second.revision, document: draw('late') })).toMatchObject({ ok: false, error: { code: 'CHANGED_ELSEWHERE' } })
    expect(fs.readFileSync(file, 'utf8')).toBe(backup)
  })

  it('goes on storing a board that was opened from its previous copy because the latest is damaged', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ name: '海报' }))
    const draw = (text: string): CanvasBoardDocument => ({ nodes: [{ ...document.nodes[0], text }], edges: [] })
    const first = dataOf(await service.saveProject({ projectId, baseRevision: revision, document: draw('上一份') }))
    dataOf(await service.saveProject({ projectId, baseRevision: first.revision, document: draw('最新的') }))
    fs.writeFileSync(path.join(fixture.account(), 'projects', 'v1', projectId, 'project.json'), '{"version":1,')
    const opened = dataOf(await service.openProject({ projectId }))
    expect(opened).toMatchObject({ restoredFromBackup: true, revision: first.revision, document: draw('上一份') })
    let base = opened.revision
    for (const text of ['接着画', '再画', '还画']) base = dataOf(await service.saveProject({ projectId, baseRevision: base, document: draw(text) })).revision
    expect(dataOf(await service.openProject({ projectId }))).toMatchObject({ revision: base, document: draw('还画') })
  })

  it('writes one copy and one template for overlapping requests, then accepts a fresh request', async () => {
    const fixture = await canvasServiceFixture()
    const { service, events } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ name: '海报' }))
    dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
    const copy = () => service.duplicateProject({ projectId })
    const save = () => service.saveTemplate({ projectId, name: '我的海报' })
    const [copied, repeatedCopy, saved, repeatedSave] = await Promise.all([copy(), copy(), save(), save()])
    const busy = { ok: false, error: { code: 'STILL_RUNNING' } }
    expect(dataOf(await service.listProjects())).toHaveLength(2)
    expect(dataOf(await service.listTemplates())).toHaveLength(1)
    expect(repeatedCopy).toMatchObject(busy)
    expect(repeatedSave).toMatchObject(busy)
    const { templateId } = dataOf(saved)
    const use = () => service.useTemplate({ templateId })
    const [used, repeatedUse] = await Promise.all([use(), use()])
    expect(repeatedUse).toMatchObject(busy)
    expect(dataOf(await service.listProjects())).toHaveLength(3)
    expect(events.filter(({ type }) => type === 'projects-changed')).toHaveLength(3)
    expect(dataOf(await copy()).projectId).not.toBe(dataOf(copied).projectId)
    expect(dataOf(await save()).templateId).not.toBe(templateId)
    expect(dataOf(await use()).projectId).not.toBe(dataOf(used).projectId)
  })

  it('releases a failed template and keeps a pending request separate from another account', async () => {
    const gate = hold<void>()
    const open = vi.fn(async () => ({ title: '官方海报', document }))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(async () => { await gate.promise; return { title: '上一位的海报', document } })
    const fixture = await canvasServiceFixture({ templates: { list: async () => [], open } })
    const { service } = fixture.open()
    const use = () => service.useTemplate({ templateId: 'poster' })
    expect(await use()).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED' } })
    const previous = use()
    await fixture.switchAccount(8)
    const current = use()
    gate.release()
    await expect(previous).rejects.toThrow('账号正在切换')
    expect(dataOf(await current).name).toBe('官方海报')
    expect(dataOf(await service.listProjects())).toMatchObject([{ name: '官方海报' }])
  })

  it('saves a template without the running parts and opens a new board from it', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ name: '海报' }))
    dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
    const { templateId } = dataOf(await service.saveTemplate({ projectId, name: '我的海报' }))
    const used = dataOf(await service.useTemplate({ templateId }))
    expect(used.projectId).not.toBe(projectId)
    expect(used.document.nodes[0]).toMatchObject({ text: '你好' })
    expect(used.document.nodes[0].operationId).toBeUndefined()
    expect(dataOf(await service.listTemplates())).toMatchObject([{ templateId, origin: 'mine', title: '我的海报' }])
    dataOf(await service.deleteTemplate({ templateId }))
    expect(dataOf(await service.listTemplates())).toEqual([])
  })

  it('copies a classic canvas, keeps the original, and tells what did not come along', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const classicId = randomUUID()
    const node = (id: string, kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, kind, position: { x: 10, y: 20 }, data, ...extra })
    fixture.classic.list.mockResolvedValue([{
      id: classicId, updatedAt: '2026-10-01T00:00:00.000Z',
      workflow: {
        schemaVersion: 2, name: '老画布',
        nodes: [
          node('g', 'group', { prompt: '一组' }, { width: 600, height: 400 }),
          node('t', 'text', { prompt: '描述' }, { parentId: 'g' }),
          node('p', 'image-generate', { prompt: '画', result: { kind: 'image', assetId: 'kept', width: 100, height: 200 } }),
          node('q', 'image', { prompt: '', result: { kind: 'image', assetId: 'gone', width: 100, height: 100 } }),
          node('v', 'video', { prompt: '动', result: { kind: 'video', assetId: 'movie' } }),
          node('x', 'video-merge', { prompt: '' }),
        ],
        edges: [{ id: '1', source: 't', target: 'p' }, { id: '2', source: 'p', target: 'v' }, { id: '3', source: 't', target: 'p' }],
      },
    }])
    fixture.classic.readPicture.mockImplementation(async (_userId, _projectId, assetId) => {
      if (assetId === 'gone') throw new Error('missing')
      return solidPng(7, 5)
    })
    const before = JSON.stringify(await fixture.classic.list(7))
    expect(dataOf(await service.listClassicProjects())).toEqual([{ classicId, name: '老画布', updatedAt: '2026-10-01T00:00:00.000Z', nodeCount: 6 }])
    const { project, skippedNodes, missingAssets } = dataOf(await service.importClassicProject({ classicId }))
    expect({ skippedNodes, missingAssets, nodeCount: project.nodeCount }).toEqual({ skippedNodes: 2, missingAssets: 1, nodeCount: 4 })
    const opened = dataOf(await service.openProject({ projectId: project.projectId }))
    expect(isCanvasBoardDocument(opened.document)).toBe(true)
    expect(opened.document.nodes.find(({ text }) => text === '描述')).toMatchObject({ x: 20, y: 40, groupId: 'n1' })
    expect(opened.document.nodes.filter(({ kind }) => kind === 'image').map(({ assetId }) => assetId !== undefined)).toEqual([true, false])
    expect(opened.document.edges).toHaveLength(1)
    expect(dataOf(await service.listClassicProjects())[0].importedProjectId).toBe(project.projectId)
    expect(JSON.stringify(await fixture.classic.list(7))).toBe(before)
  })
})

describe('canvas service: copying a classic canvas once', () => {
  it('hands a second call that comes meanwhile the same new canvas', async () => {
    const fixture = await canvasServiceFixture()
    const { service, events } = fixture.open()
    const classicId = randomUUID()
    fixture.classic.list.mockResolvedValue([{
      id: classicId, updatedAt: '2026-10-01T00:00:00.000Z',
      workflow: { schemaVersion: 2, name: '老画布', nodes: [{ id: 'p', kind: 'image', position: { x: 0, y: 0 }, data: { prompt: '', result: { kind: 'image', assetId: 'kept', width: 7, height: 5 } } }], edges: [] },
    }])
    const gate = hold<Buffer>()
    const started = hold<void>()
    fixture.classic.readPicture.mockImplementationOnce(() => {
      started.release()
      return gate.promise
    })
    const calls = [service.importClassicProject({ classicId }), service.importClassicProject({ classicId })]
    await started.promise
    gate.release(await solidPng(7, 5))
    const [first, second] = (await Promise.all(calls)).map(dataOf)
    expect(second).toEqual(first)
    expect(fixture.classic.readPicture).toHaveBeenCalledTimes(1)
    expect(dataOf(await service.listProjects())).toHaveLength(1)
    expect(events.filter(({ type }) => type === 'projects-changed')).toHaveLength(1)
    // 导入完再点是客户又要一份，照样给。
    expect(dataOf(await service.importClassicProject({ classicId })).project.projectId).not.toBe(first.project.projectId)
  })
})

describe('canvas service: account and folder', () => {
  it('rejects work that started before an account switch with the shared wording', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const gate = hold<readonly string[]>()
    fixture.dialogs.pickPictures.mockImplementationOnce(() => gate.promise)
    const pending = service.importPictures({ source: 'files', multiple: true })
    await fixture.switchAccount(8)
    gate.release(['a.png'])
    await expect(pending).rejects.toThrow('账号正在切换')
    expect(dataOf(await service.listAssets({ limit: 20 })).assets).toEqual([])
  })

  it('reports a folder that cannot be used instead of an empty library', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    await service.createProject({ name: '海报' })
    const moved = `${fixture.account()}-away`
    fs.renameSync(fixture.account(), moved)
    expect(dataOf(await service.getOverview()).folderReady).toBe(false)
    expect(await service.listProjects()).toMatchObject({ ok: false, error: { code: 'FOLDER_NOT_READY', retryable: true } })
    fs.renameSync(moved, fixture.account())
    expect(dataOf(await service.listProjects())).toHaveLength(1)
  })

  it('says that the folder is being moved instead of calling it unusable, and saves once the move is over', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ name: '海报' }))
    const transaction = path.join(fixture.userData, 'media-roots', 'v1', 'xm-account', 'user-7', 'transaction.json')
    fs.writeFileSync(transaction, '{}')
    const save = () => service.saveProject({ projectId, baseRevision: revision, document: { nodes: [], edges: [] } })
    expect(await save()).toMatchObject({
      ok: false, error: { code: 'FOLDER_NOT_READY', retryable: true, customerMessage: '正在更换素材文件夹，请稍等。一直没换好的，请到「设置 › 数据隐私」看一下。' },
    })
    fs.unlinkSync(transaction)
    dataOf(await save())
    fs.renameSync(fixture.account(), `${fixture.account()}-away`)
    expect(await save()).toMatchObject({ ok: false, error: { customerMessage: '素材文件夹还不能用，请到「设置 › 数据隐私」看一下。' } })
  })

  it('leaves no listener behind after it is disposed', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    host.dispose()
    dataOf(await service.createProject({}))
    expect(events).toEqual([])
    expect(host.activeCount()).toBe(0)
  })
})
