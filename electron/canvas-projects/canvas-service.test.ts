import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GenerationNotSubmitted } from '../generation-desk'
import * as results from '../generation-results'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { plainVideo, removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { createCanvasLibrary } from './canvas-library'
import { canvasServiceFixture, dataOf, draw, hold, lastTurn, relayAnswer } from './canvas-service.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const missing = randomUUID()

describe('canvas service: previews after changing drives', () => {
  async function storeClip(f: Awaited<ReturnType<typeof canvasServiceFixture>>) {
    const folder = f.folder()
    const key = { projectId: randomUUID(), requestId: randomUUID() }
    const bytes = plainVideo(720, 1280, 4_000)
    const { objectId: assetId, relativePath } = await folder.change(async (root) => results.publishGenerationResult(
      folder, root, key, await results.stashGenerationResult(root, key, bytes, folder.assertCurrent),
    ))
    return { assetId, relativePath, bytes }
  }

  it.each(['solov', 'solov-api'] as const)('previews and plays a clip from the middle drive while the oldest is offline on %s', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const middle = path.join(f.base, 'B')
    const current = path.join(f.base, 'C')
    await f.moveDisk(f.mediaRoot, f.mediaRoot + '-offline')
    await f.inbox.mediaRoots.replaceLost(f.state.userId, middle)
    const { assetId, relativePath, bytes } = await storeClip(f)
    await f.moveDisk(middle, middle + '-offline')
    await f.inbox.mediaRoots.replaceLost(f.state.userId, current)
    await f.moveDisk(middle + '-offline', middle)
    const { service } = f.open()
    const index = path.join(f.account(current), 'objects', 'v1', assetId.slice(0, 2), assetId + '.json')
    expect(fs.existsSync(index)).toBe(false)
    expect(await f.folder().earlier()).toMatchObject({ absent: true, roots: [{ root: { directory: f.account(middle) } }] })
    const range = await createCanvasLibrary().readVideoRange(f.folder(), assetId, () => ({ start: 4, end: 11 }))
    expect(range.bytes).toEqual(bytes.subarray(4, 12))
    for (const size of ['thumbnail', 'preview'] as const) {
      expect(dataOf(await service.getAssetImage({ assetId, size }))).toMatchObject({
        assetId, width: 720, height: 1280, video: { mediaUrl: `xingmang-asset://canvas-video/${assetId}`, durationSeconds: 4 },
      })
      expect(f.videoCover).toHaveBeenLastCalledWith(path.join(f.account(middle), relativePath))
    }
    expect(fs.existsSync(index)).toBe(false)
    expect(f.relay).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'] as const)('names only the known media type when the only old drive is offline on %s', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const { assetId } = await storeClip(f)
    const library = createCanvasLibrary()
    const video = await library.measureVideo(f.folder(), assetId)
    const picture = await library.add(f.folder(), randomUUID(), await solidPng(8, 6), { title: '杯子', origin: 'imported' })
    await f.moveDisk(f.mediaRoot, f.mediaRoot + '-offline')
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新素材'))
    const { service } = f.open()
    const expectOffline = async (id: string, kind: string) => {
      expect.soft(await service.getAssetImage({ assetId: id, size: 'preview' })).toMatchObject({
        ok: false, error: { code: 'PICTURE_ELSEWHERE', customerMessage: `${kind}在原来的素材文件夹里，接上那块硬盘后再试。` },
      })
    }
    await expectOffline(assetId, '素材')
    await library.register(f.folder(), video, { title: '短片', origin: 'generated' })
    await library.register(f.folder(), { assetId: picture.assetId, width: picture.width, height: picture.height }, { title: '杯子', origin: 'imported' })
    await expectOffline(assetId, '视频')
    await expectOffline(picture.assetId, '图片')
    expect(f.videoCover).not.toHaveBeenCalled()
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('uses the index for an unlisted offline clip but never revives a deleted clip when the drive returns', async () => {
    const f = await canvasServiceFixture()
    const { assetId } = await storeClip(f)
    const current = path.join(f.base, '新素材')
    const offline = f.mediaRoot + '-offline'
    await f.moveDisk(f.mediaRoot, offline)
    await f.inbox.mediaRoots.replaceLost(f.state.userId, current)
    await f.moveDisk(offline, f.mediaRoot)
    // Signing in while the drive is connected brings back its index, not the clip itself.
    await f.switchAccount()
    const index = path.join(f.account(current), 'objects', 'v1', assetId.slice(0, 2), assetId + '.json')
    const row = JSON.parse(fs.readFileSync(index, 'utf8'))
    await f.moveDisk(f.mediaRoot, offline)
    const { service } = f.open()
    expect(dataOf(await service.listAssets({ limit: 9 })).assets).toEqual([])
    expect(await service.getAssetImage({ assetId, size: 'preview' })).toMatchObject({
      ok: false, error: { code: 'PICTURE_ELSEWHERE', customerMessage: '视频在原来的素材文件夹里，接上那块硬盘后再试。' },
    })
    fs.writeFileSync(index, JSON.stringify({ ...row, deleted: true }))
    await f.moveDisk(offline, f.mediaRoot)
    await f.switchAccount()
    expect((await f.folder().earlier()).absent).toBe(false)
    expect(await service.getAssetImage({ assetId, size: 'preview' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(f.videoCover).not.toHaveBeenCalled()
  })
})

describe('canvas service: shared library capacity', () => {
  function seed(fixture: Awaited<ReturnType<typeof canvasServiceFixture>>, remaining: number) {
    const directory = path.join(fixture.account(), 'projects', 'v1')
    fs.mkdirSync(directory, { recursive: true })
    const assets = Array.from({ length: 5_000 - remaining }, () => ({
      assetId: randomUUID(), title: '旧图', origin: 'generated', modelName: null, width: 8, height: 8,
      createdAt: new Date(fixture.now()).toISOString(), removedAt: null,
    }))
    fs.writeFileSync(path.join(directory, 'library.json'), JSON.stringify({ version: 1, assets }))
    return assets
  }

  it.each(['solov', 'solov-api'] as const)('checks distinct classic pictures before copying anything on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service } = fixture.open()
    const old = seed(fixture, 1)
    const classicId = randomUUID()
    const nodes = ['a', 'b', 'a'].map((assetId, index) => ({
      id: String(index), kind: 'image', position: { x: index, y: 0 }, data: { result: { kind: 'image', assetId } },
    }))
    fixture.classic.list.mockResolvedValue([{ id: classicId, updatedAt: new Date(fixture.now()).toISOString(), workflow: { nodes, edges: [] } }])
    expect(await service.importClassicProject({ classicId })).toMatchObject({
      ok: false, error: { code: 'LIMIT_REACHED', customerMessage: expect.stringContaining('只剩 1 个位置') },
    })
    expect(fixture.classic.readPicture).not.toHaveBeenCalled()
    expect(dataOf(await service.listProjects())).toEqual([])
    expect(dataOf(await service.listAssets({ limit: 1 })).capacity?.remaining).toBe(1)
    dataOf(await service.removeAsset({ assetId: old[0].assetId }))
    const { project, missingAssets } = dataOf(await service.importClassicProject({ classicId }))
    expect(missingAssets).toBe(0)
    expect(fixture.classic.readPicture).toHaveBeenCalledTimes(2)
    const opened = dataOf(await service.openProject({ projectId: project.projectId }))
    const pictures = opened.document.nodes.map(({ assetId }) => assetId)
    expect(pictures).toEqual([expect.any(String), expect.any(String), pictures[0]])
    expect(pictures[0]).not.toBe(pictures[1])
    expect(dataOf(await service.listAssets({ limit: 3 })).assets.map(({ assetId }) => assetId))
      .toEqual([pictures[1], pictures[0], old[1].assetId])
  })

  it.each(['solov', 'solov-api'] as const)('keeps running and queued slots out of uploads and reports real space on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host, events } = fixture.open()
    const old = seed(fixture, 5)
    const gate = hold<Response>()
    const bytes = await solidPng(8, 8)
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    try {
      dataOf(await service.generateImages(draw({ count: 4 })))
      await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(4))
      const queued = dataOf(await service.generateImages(draw()))
      expect(queued.outputs[0].status).toBe('queued')
      expect(dataOf(await service.listAssets({ limit: 1 })).capacity?.remaining).toBe(0)
      expect(events).toContainEqual({ type: 'assets-changed', sessionRevision: 1, capacity: { remaining: 0, limit: 5_000 } })
      fixture.dialogs.pickPictures.mockResolvedValue(['1', '2', '3', '4', '5'])
      expect(await service.importPictures({ source: 'files', multiple: true })).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
      expect(fixture.dialogs.readPicture).not.toHaveBeenCalled()
      expect(await service.importPictureBytes({ name: '手动.png', bytes })).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    } finally {
      gate.release(relayAnswer({ data: [{ b64_json: bytes.toString('base64') }] }))
      await fixture.idle(host)
    }
    expect(fixture.relay).toHaveBeenCalledTimes(5)
    const listed = dataOf(await service.listAssets({ limit: 6 }))
    expect(listed.assets[5].assetId).toBe(old[0].assetId)
    expect(listed.capacity?.remaining).toBe(0)
    expect(fixture.log).not.toHaveBeenCalledWith('canvas.turn.settle-failed', expect.anything())
  })

  it('releases only the cancelled slot and prevents an undo from taking a running slot', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const [removed] = seed(fixture, 4)
    dataOf(await service.removeAsset({ assetId: removed.assetId }))
    const gate = hold<Response>()
    const bytes = await solidPng(8, 8)
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    try {
      dataOf(await service.generateImages(draw({ count: 4 })))
      const queued = dataOf(await service.generateImages(draw()))
      expect(await service.restoreAsset({ assetId: removed.assetId })).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
      dataOf(await service.stopTurn({ turnId: queued.turnId }))
      expect(dataOf(await service.listAssets({ limit: 1 })).capacity?.remaining).toBe(1)
      dataOf(await service.restoreAsset({ assetId: removed.assetId }))
      expect(dataOf(await service.listAssets({ limit: 1 })).capacity?.remaining).toBe(0)
    } finally {
      gate.release(relayAnswer({ data: [{ b64_json: bytes.toString('base64') }] }))
      await fixture.idle(host)
    }
    expect(fixture.relay).toHaveBeenCalledTimes(4)
    expect(dataOf(await service.listAssets({ limit: 5 })).assets[4].assetId).toBe(removed.assetId)
  })

  it('rechecks a queued request before sending and still files paid results after space is freed', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    seed(fixture, 5)
    const gate = hold<Response>()
    const bytes = await solidPng(8, 8)
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    const input = draw()
    try {
      dataOf(await service.generateImages(draw({ count: 4 })))
      await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(4))
      expect(dataOf(await service.generateImages(input)).outputs[0].status).toBe('queued')
      // 另一份清单写回了已付费的旧作品，把剩余位置全部占满。
      seed(fixture, 0)
    } finally {
      gate.release(relayAnswer({ data: [{ b64_json: bytes.toString('base64') }] }))
      await fixture.idle(host)
    }
    expect(fixture.relay).toHaveBeenCalledTimes(4)
    const turns = dataOf(await service.listTurns({ place: 'image' }))
    expect(turns.find(({ turnId }) => turnId === input.clientRequestId)?.outputs[0]).toMatchObject({
      status: 'failed', charge: 'not-charged', customerMessage: expect.stringContaining('素材'),
    })
    const done = turns.find(({ turnId }) => turnId !== input.clientRequestId)!.outputs
    const { assets } = dataOf(await service.listAssets({ limit: 4 }))
    for (const { assetId } of assets) dataOf(await service.removeAsset({ assetId }))
    dataOf(await service.listTurns({ place: 'image' }))
    expect(new Set(dataOf(await service.listAssets({ limit: 4 })).assets.map(({ assetId }) => assetId)))
      .toEqual(new Set(done.map(({ assetId }) => assetId)))
    expect(fixture.relay).toHaveBeenCalledTimes(4)
  })
})

describe('canvas service: generating pictures', () => {
  it('searches the whole library before paging, warns before capacity and refuses a batch that cannot fit before sending', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const directory = path.join(fixture.account(), 'projects', 'v1')
    fs.mkdirSync(directory, { recursive: true })
    const assets = Array.from({ length: 5_000 }, (_, index) => ({
      assetId: randomUUID(), title: index >= 4996 ? 'Sunset' : '白天', origin: 'generated', modelName: null, width: 8, height: 8,
      createdAt: new Date(fixture.now()).toISOString(), removedAt: index === 4998 ? new Date(fixture.now()).toISOString() : null,
      ...(index === 4997 ? {} : { kind: 'video' }),
    }))
    fs.writeFileSync(path.join(directory, 'library.json'), JSON.stringify({ version: 2, assets }))
    const input = { search: 'sunset', kind: 'video' as const, limit: 1 }
    const first = dataOf(await service.listAssets(input))
    expect(first.assets.map(({ assetId }) => assetId)).toEqual([assets[4996].assetId])
    expect(first).toMatchObject({ nextCursor: assets[4996].assetId, capacity: { remaining: 1, limit: 5_000 } })
    const last = dataOf(await service.listAssets({ ...input, cursor: first.nextCursor }))
    expect(last.assets.map(({ assetId }) => assetId)).toEqual([assets[4999].assetId])
    expect(last.nextCursor).toBeUndefined()
    expect(await service.generateImages(draw({ count: 2 }))).toMatchObject({ ok: false, error: { code: 'LIMIT_REACHED' } })
    expect(fixture.relay).not.toHaveBeenCalled()
    dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    expect(dataOf(await service.listAssets({ limit: 1 }))).toMatchObject({ capacity: { remaining: 0 } })
    expect(events).toContainEqual({ type: 'assets-changed', sessionRevision: 1, capacity: { remaining: 0, limit: 5_000 } })
    dataOf(await service.removeAsset({ assetId: assets[0].assetId }))
    dataOf(await service.removeAsset({ assetId: assets[1].assetId }))
    dataOf(await service.importPictureBytes({ name: '日落.png', bytes: await solidPng(4, 4) }))
    expect(events.at(-1)).toMatchObject({ type: 'assets-changed', capacity: { remaining: 1, limit: 5_000 } })
  })

  it('never calls an unanswered request free, never repeats it on its own, and blocks the retry until the customer insists', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const project = dataOf(await service.createProject({}))
    fixture.relay.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))
    await service.generateImages(draw({ projectId: project.projectId }))
    await fixture.idle(host)
    const { outputs: [output] } = lastTurn(events)
    expect(output).toMatchObject({ status: 'unconfirmed' })
    expect(output.customerMessage).toContain('可能已扣费')
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    const retry = draw({ projectId: project.projectId, retryOutputId: output.outputId })
    expect(await service.generateImages(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    dataOf(await service.generateImages({ ...retry, startNew: true }))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('sends once when two retries of the same picture arrive together, and lets a later one through again', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    fixture.relay.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))
    await service.generateImages(draw())
    await fixture.idle(host)
    const { outputs: [{ outputId: retryOutputId }] } = lastTurn(events)
    const answers = await Promise.all([1, 2].map(() => service.generateImages(draw({ retryOutputId, startNew: true }))))
    expect(answers.filter(({ ok }) => ok)).toHaveLength(1)
    expect(answers.find(({ ok }) => !ok)).toMatchObject({ error: { code: 'STILL_RUNNING' } })
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
    // 没登记成的要把编号放开，不然这一张永远「还在做」。
    expect(await service.generateImages(draw({ retryOutputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    dataOf(await service.generateImages(draw({ retryOutputId, startNew: true })))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(3)
  })

  it('shows an unanswered request after a restart and checking it sends nothing', async () => {
    const fixture = await canvasServiceFixture()
    const first = fixture.open()
    fixture.relay.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))
    const turn = dataOf(await first.service.generateImages(draw()))
    await fixture.idle(first.host)
    const again = fixture.open()
    const [listed] = dataOf(await again.service.listTurns({ place: 'image' }))
    expect(listed.outputs[0]).toMatchObject({ status: 'unconfirmed' })
    const checked = dataOf(await again.service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId }))
    expect(checked.outputs[0].status).toBe('unconfirmed')
    expect(checked.outputs[0].customerMessage).toMatch(/[一-鿿]/)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('keeps network authentication guidance and the correct image charge state after reopening', async () => {
    const f = await canvasServiceFixture()
    const { service, host } = f.open()
    f.relay.mockResolvedValueOnce(new Response(null, { status: 407 }))
      .mockResolvedValueOnce(new Response('<html>private</html>', { status: 403 }))
    dataOf(await service.generateImages(draw()))
    await f.idle(host)
    dataOf(await service.generateImages(draw()))
    await f.idle(host)
    const reopened = f.open().service
    const [blocked, unclear] = dataOf(await reopened.listTurns({ place: 'image' })).map((turn) => turn.outputs[0])
    expect(blocked).toMatchObject({ status: 'failed', charge: 'not-charged', customerMessage: expect.stringContaining('网络设置') })
    expect(unclear).toMatchObject({ status: 'unconfirmed', charge: 'unknown', customerMessage: expect.stringMatching(/网络设置.*可能已扣费.*不要急着重做/) })
    expect(await reopened.generateImages(draw({ retryOutputId: unclear.outputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(f.relay).toHaveBeenCalledTimes(2)
  })

  it('says nothing was charged only when the request never left', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    fixture.relay.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))
    await service.generateImages(draw())
    await fixture.idle(host)
    const { outputs: [output] } = lastTurn(events)
    if (output.status === 'failed') expect(output.charge).toBe('not-charged')
    else expect(output.status).toBe('unconfirmed')
  })

  it.each([
    [402, {}, '这个模型暂时用不了'],
    [403, { message: '订阅额度不足', code: 'insufficient_user_quota' }, '订阅额度暂不可用'],
    [403, { message: '用户额度不足', code: 'upstream_error' }, '这个模型暂时用不了'],
    [400, { message: relayQuotaFailureMessages.balance }, '生图请求未被接受'],
    [429, { message: '上游渠道额度不足', code: 'insufficient_quota' }, '这个模型暂时用不了'],
  ] as const)('keeps the image failure reason without a top-up action for HTTP %s %j', async (status, error, reason) => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error }, status))
    await service.generateImages(draw())
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'failed', charge: 'unknown', customerMessage: expect.stringContaining(reason) })
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('does not infer a wallet refusal from a message before dispatch', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events, desk } = fixture.open()
    vi.spyOn(desk, 'generate').mockRejectedValueOnce(new GenerationNotSubmitted(relayQuotaFailureMessages.balance))
    await service.generateImages(draw())
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'failed', charge: 'not-charged', customerMessage: '这次没有发出去。' })
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it('keeps the balance and safety answers apart and leaves the charge to the usage page', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '用户额度不足, 剩余额度: ＄0.00', code: 'insufficient_user_quota' } }, 403))
    await service.generateImages(draw())
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'insufficient-balance', charge: 'unknown' })
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: 'Your request was rejected by the safety system', code: 'moderation_blocked' } }, 400))
    await service.generateImages(draw())
    await fixture.idle(host)
    const { outputs: [output] } = lastTurn(events)
    expect(output.status).toBe('rejected')
    expect(output.charge).toBe('unknown')
    expect(output.customerMessage).not.toMatch(/safety|rejected/)
  })

  it('asks before paying again for a failed picture with an unknown charge', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    for (const code of [400, 429]) {
      fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '尺寸不支持' } }, code))
      await service.generateImages(draw())
      await fixture.idle(host)
      const { outputs: [refused] } = lastTurn(events)
      expect(refused).toMatchObject({ status: 'failed', charge: 'unknown' })
      fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
      const retry = draw({ retryOutputId: refused.outputId })
      const sent = fixture.relay.mock.calls.length
      expect(await service.generateImages(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
      expect(fixture.relay).toHaveBeenCalledTimes(sent)
      dataOf(await service.generateImages({ ...retry, startNew: true }))
      await fixture.idle(host)
      expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'done' })
    }
    expect(fixture.relay).toHaveBeenCalledTimes(4)
  })

  it('keeps a refusal and asks about a failed picture if the billing record is missing', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    for (const code of ['moderation_blocked', 'invalid_size']) {
      fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '拒绝生成', code } }, 400))
      dataOf(await service.generateImages(draw()))
      await fixture.idle(host)
    }
    const next = fixture.open()
    vi.spyOn(next.desk, 'list').mockResolvedValue({ requests: [], damaged: 0 })
    const listed = dataOf(await next.service.listTurns({ place: 'image' }))
    expect(listed.map(({ outputs }) => outputs[0])).toMatchObject([
      { status: 'rejected', charge: 'unknown' }, { status: 'failed', charge: 'unknown' },
    ])
    const retry = draw({ retryOutputId: listed[1].outputs[0].outputId })
    expect(await next.service.generateImages(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('retries a failed picture directly when a full refund was confirmed', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, desk, events } = fixture.open()
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '尺寸不支持' } }, 400))
    dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    const [{ outputId }] = lastTurn(events).outputs
    const projectId = await desk.standaloneProject(7)
    await desk.settle(7, { projectId, requestId: outputId }, { checkedAt: '2026-12-26T00:10:00.000Z', debitQuota: 50, refundQuota: 50 }, { source: 'wallet', micros: 0, ended: true })
    expect(dataOf(await service.listTurns({ place: 'image' }))[0].outputs[0]).toMatchObject({ status: 'failed', charge: 'not-charged' })
    fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    dataOf(await service.generateImages(draw({ retryOutputId: outputId })))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0].status).toBe('done')
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('asks before retrying a failed board slot after reopening and sends only the confirmed retry', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const { projectId } = dataOf(await service.createProject({}))
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '尺寸不支持' } }, 400))
    dataOf(await service.generateImages(draw({ projectId })))
    await fixture.idle(host)
    const [refused] = lastTurn(events).outputs
    expect(refused).toMatchObject({ status: 'failed', charge: 'unknown' })
    const next = fixture.open()
    const retry = draw({ projectId, retryOutputId: refused.outputId })
    expect(await next.service.generateImages(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fixture.relay).toHaveBeenCalledOnce()
    fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    dataOf(await next.service.generateImages({ ...retry, startNew: true }))
    await fixture.idle(next.host)
    expect(lastTurn(next.events).outputs[0].status).toBe('done')
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('recognizes a refused edit and asks before repeating an unverified edit', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) }))
    const input = { assetId, modelId: 'gpt-image-2', count: 1, clientRequestId: randomUUID(), recipe: { tool: 'background' as const, prompt: '换成蓝色' } }
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '图片内容审核未通过' } }, 400))
    dataOf(await service.editImage(input))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'rejected', charge: 'unknown' })
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '尺寸不支持' } }, 400))
    dataOf(await service.editImage({ ...input, clientRequestId: randomUUID() }))
    await fixture.idle(host)
    const [failed] = lastTurn(events).outputs
    expect(failed).toMatchObject({ status: 'failed', charge: 'unknown' })
    expect(await service.editImage({ ...input, clientRequestId: randomUUID(), retryOutputId: failed.outputId }))
      .toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('stops only what is still waiting in line', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const gate = hold<Response>()
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    await service.generateImages(draw({ count: 4 }))
    const queued = dataOf(await service.generateImages(draw()))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(4))
    for (const again of [{}, { startNew: true as const }]) {
      expect(await service.generateImages(draw({ retryOutputId: queued.outputs[0].outputId, ...again }))).toMatchObject({ ok: false, error: { code: 'STILL_RUNNING' } })
    }
    expect(dataOf(await service.stopTurn({ turnId: queued.turnId })).outputs[0].outputId).toBe(queued.outputs[0].outputId)
    await fixture.seen(() => expect(lastTurn(events)).toMatchObject({ turnId: queued.turnId, outputs: [{ status: 'failed', charge: 'not-charged' }] }))
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(4)
    expect(dataOf(await service.listTurns({ place: 'image' }))[0].outputs.map(({ status }) => status)).toEqual(['done', 'done', 'done', 'done'])
  })

  it.each(['board', 'kit'] as const)('cancels just one queued %s picture without sending it or stopping its siblings', async (place) => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const gate = hold<Response>()
    const picture = await solidPng(40, 20)
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    dataOf(await service.generateImages(draw({ count: 3 })))
    const turn = place === 'board'
      ? dataOf(await service.generateImages(draw({ projectId: dataOf(await service.createProject({})).projectId, count: 3 })))
      : dataOf(await service.generateKit({
        clientRequestId: randomUUID(), modelId: 'gpt-image-2', items: ['main', 'poster', 'banner'],
        productAssetId: dataOf(await service.importPictureBytes({ name: '杯子', bytes: picture })).assetId,
      }))
    const { turnId, projectId, outputs } = turn
    const target = { turnId, projectId, outputId: outputs[1].outputId }
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(4))
    const foreign = await service.stopTurn({ ...target, outputId: missing })
    const stopped = dataOf(await service.stopTurn(target))
    const started = dataOf(await service.stopTurn({ ...target, outputId: outputs[0].outputId }))
    gate.release(relayAnswer({ data: [{ b64_json: picture.toString('base64') }] }))
    await fixture.idle(host)
    const [result] = dataOf(await service.listTurns({ place, projectId }))
    expect(fixture.relay).toHaveBeenCalledTimes(5)
    expect(outputs.map(({ status }) => status)).toEqual(['running', 'queued', 'queued'])
    expect(foreign).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(started.outputs[0].status).toBe('running')
    expect(stopped.outputs[1]).toMatchObject({ status: 'failed', charge: 'not-charged', cancelled: true })
    expect(result.outputs).toMatchObject([{ status: 'done' }, { status: 'failed', charge: 'not-charged', cancelled: true }, { status: 'done' }])
  })

  it.each([
    ['board', 'solov', 2], ['board', 'solov-api', 3], ['kit', 'solov', 2],
  ] as const)('keeps all cancellations across a late %s read and a restart on %s with %i queued pictures', async (place, siteId, count) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host, desk } = fixture.open()
    const gate = hold<Response>()
    const picture = await solidPng(40, 20)
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    dataOf(await service.generateImages(draw({ count: 4 })))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(4))
    const { turnId, projectId, outputs } = place === 'board'
      ? dataOf(await service.generateImages(draw({ projectId: dataOf(await service.createProject({})).projectId, count })))
      : dataOf(await service.generateKit({
        clientRequestId: randomUUID(), modelId: 'gpt-image-2', items: ['main', 'poster'],
        productAssetId: dataOf(await service.importPictureBytes({ name: '杯子', bytes: picture })).assetId,
      }))
    expect(outputs.map((output) => output.status)).toEqual(Array(count).fill('queued'))
    const reading = hold<void>()
    const release = hold<void>()
    const list = desk.list.bind(desk)
    vi.spyOn(desk, 'list').mockImplementationOnce(async (...args) => {
      const facts = await list(...args)
      reading.release()
      await release.promise
      return facts
    })
    const before = service.listTurns({ place, projectId })
    await reading.promise
    const replies = await Promise.all(outputs.map(({ outputId }) => service.stopTurn({ projectId, turnId, outputId })))
    release.release()
    const [late] = dataOf(await before)
    gate.release(relayAnswer({ data: [{ b64_json: picture.toString('base64') }] }))
    await fixture.idle(host)
    const [reopened] = dataOf(await fixture.open().service.listTurns({ place, projectId }))
    const expected = outputs.map(({ outputId }) => ({ outputId, status: 'failed', charge: 'not-charged', cancelled: true }))
    expect(fixture.relay).toHaveBeenCalledTimes(4)
    expect(reopened.outputs).toMatchObject(expected)
    expect(late.outputs).toMatchObject(expected)
    replies.forEach((reply, index) => expect(dataOf(reply).outputs[index]).toMatchObject(expected[index]))
  })

  it('remembers a queued cancellation on both the board and the copy it was stopped from', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const { projectId } = dataOf(await service.createProject({}))
    const gate = hold<Response>()
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    dataOf(await service.generateImages(draw({ count: 4 })))
    const { turnId, outputs: [target] } = dataOf(await service.generateImages(draw({ projectId })))
    const copy = dataOf(await service.createProject({ turnsFrom: projectId }))
    const stopped = dataOf(await service.stopTurn({ turnId, projectId: copy.projectId, outputId: target.outputId }))
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(4)
    const again = fixture.open().service
    for (const id of [projectId, copy.projectId]) {
      const [turn] = dataOf(await again.listTurns({ place: 'board', projectId: id }))
      expect(turn.outputs[0]).toMatchObject({ outputId: target.outputId, status: 'failed', charge: 'not-charged', cancelled: true })
    }
    expect(stopped.outputs[0].cancelled).toBe(true)
  })

  it('drops the answer from the screen when the account changed while it was on its way', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const gate = hold<Response>()
    fixture.relay.mockImplementationOnce(() => gate.promise)
    await service.generateImages(draw())
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    await fixture.seen(() => expect(lastTurn(events).outputs[0].status).toBe('running'))
    await fixture.switchAccount(8)
    const before = events.length
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(events).toHaveLength(before)
    expect(dataOf(await service.listTurns({ place: 'image' }))).toEqual([])
    expect(dataOf(await service.listAssets({ limit: 20 })).assets).toEqual([])
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('still reports the result when the same person was signed in again meanwhile', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const gate = hold<Response>()
    fixture.relay.mockImplementationOnce(() => gate.promise)
    await service.generateImages(draw())
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    await fixture.switchAccount()
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0].status).not.toBe('running')
    expect(events.at(-1)).toMatchObject({ sessionRevision: fixture.state.revision })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it.each([
    { name: 'reports it when nobody new signed in', userId: 7, reported: true },
    { name: 'keeps it from someone else', userId: 8, reported: false },
  ])('holds a result that arrives while the login is changing and $name', async ({ userId, reported }) => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const gate = hold<Response>()
    fixture.relay.mockImplementationOnce(() => gate.promise)
    await service.generateImages(draw())
    await fixture.seen(() => expect(lastTurn(events).outputs[0].status).toBe('running'))
    const before = events.length
    fixture.login.switching = true
    host.stop()
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(events).toHaveLength(before)
    if (userId !== 7) await fixture.switchAccount(userId)
    fixture.login.switching = false
    await host.transitionSettled()
    if (reported) expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'done', assetId: expect.any(String) })
    else expect(events).toHaveLength(before)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('tells the page that local work was cut short when the login did not change after all', async () => {
    const fixture = await canvasServiceFixture({
      upscale: (_bytes, _size, _factor, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }) }),
    })
    const { service, host, events } = fixture.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '杯子.png', bytes: await fixture.picture(20, 10) }))
    const { workId } = dataOf(await service.upscalePicture({ assetId, factor: 2 }))
    expect(host.activeWork()).toEqual({ paid: 0, local: 1, videos: 0, unwritten: 0 })
    fixture.login.switching = true
    host.stop()
    await fixture.idle(host)
    fixture.login.switching = false
    await host.transitionSettled()
    expect(events.at(-1)).toEqual({ type: 'local-work-finished', sessionRevision: fixture.state.revision, workId, customerMessage: '刚才没有做完，请再试一次。' })
  })

  it('does not send what was still waiting in line when the account changed', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const gate = hold<Response>()
    fixture.relay.mockImplementation(async () => (await gate.promise).clone())
    await service.generateImages(draw({ count: 4 }))
    await service.generateImages(draw())
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(4))
    await fixture.switchAccount(8)
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(4)
    await fixture.switchAccount(7)
    const [first, second] = dataOf(await service.listTurns({ place: 'image' }))
    expect(first.outputs.every(({ status }) => status === 'done' || status === 'unconfirmed' || status === 'unsaved')).toBe(true)
    expect(second.outputs[0]).toMatchObject({ status: 'failed', charge: 'not-charged' })
  })

  it('sends the references in the order they were given and refuses one that is not there', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const product = dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(10, 10, [1, 2, 3, 255]) }))
    const style = dataOf(await service.importPictureBytes({ name: '风格', bytes: await solidPng(10, 10, [9, 9, 9, 255]) }))
    expect(await service.generateImages(draw({ referenceAssetIds: [missing] }))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    dataOf(await service.generateImages(draw({ referenceAssetIds: [product.assetId, style.assetId] })))
    await fixture.idle(host)
    const [[url, init]] = fixture.relay.mock.calls
    expect(String(url)).toContain('/images/edits')
    const pictures = [...(init!.body as FormData).entries()].filter(([, value]) => typeof value !== 'string').map(([, value]) => value as File)
    const contents = await Promise.all(pictures.map(async (picture) => Buffer.from(await picture.arrayBuffer())))
    expect(contents[0].equals(await solidPng(10, 10, [1, 2, 3, 255]))).toBe(true)
    expect(contents[1].equals(await solidPng(10, 10, [9, 9, 9, 255]))).toBe(true)
  })

  it('keeps the shape of the first reference when no ratio was chosen', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const { assetId } = dataOf(await service.importPictureBytes({ name: '横的', bytes: await solidPng(32, 16) }))
    const turn = dataOf(await service.generateImages(draw({ ratio: undefined, referenceAssetIds: [assetId] })))
    expect(turn.ratio).toBeUndefined()
    await fixture.idle(host)
    const [width, height] = String((fixture.relay.mock.calls[0][1]!.body as FormData).get('size')).split('x').map(Number)
    expect(width / height).toBeCloseTo(2, 1)
  })

  it('refuses an unknown model or ratio before anything is registered', async () => {
    const fixture = await canvasServiceFixture()
    const { service } = fixture.open()
    expect(await service.generateImages(draw({ modelId: 'gpt-image-99' }))).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    expect(await service.generateImages(draw({ ratio: '7:5' }))).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    expect(dataOf(await service.listTurns({ place: 'image' }))).toEqual([])
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'] as const)('keeps every good picture in one reply and retries only its missing downloads on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host, events, desk } = fixture.open()
    const urls = ['one', 'two', 'three'].map((name) => `https://files.example.test/${name}?signature=private-download`)
    fixture.relay.mockResolvedValueOnce(relayAnswer({
      data: [...urls.map((url) => ({ url })), { b64_json: (await solidPng(12, 12)).toString('base64') }],
    }))
    fixture.download.mockResolvedValueOnce(await solidPng(9, 9))
      .mockRejectedValueOnce(new Error(urls[1]))
      .mockRejectedValueOnce(new Error(urls[2]))
      .mockRejectedValueOnce(new Error(urls[1]))
      .mockResolvedValueOnce(await solidPng(11, 11))
      .mockResolvedValueOnce(await solidPng(10, 10))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    const assets = async () => dataOf(await service.listAssets({ limit: 10 })).assets
    expect(JSON.parse(String(fixture.relay.mock.calls[0][1]!.body))).toMatchObject({ n: 1 })
    expect(lastTurn(events).outputs).toMatchObject([{ outputId, status: 'unsaved', customerMessage: expect.stringMatching(/已保存 2 张.*自动再取.*先别退出/) }])
    expect(fixture.download.mock.calls.flat()).toEqual(urls)
    const first = await assets()
    expect(first.map(({ width }) => width).sort((a, b) => a - b)).toEqual([9, 12])
    expect(desk.countUnsavedResults()).toBe(1)
    expect(await service.generateImages(draw({ retryOutputId: outputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    const check = async () => dataOf(await service.checkOutput({ turnId, outputId })).outputs[0]
    const twice = await Promise.all([check(), check()])
    expect(twice.map(({ status }) => status)).toEqual(['unsaved', 'unsaved'])
    expect((await assets()).map(({ width }) => width).sort((a, b) => a - b)).toEqual([9, 11, 12])
    expect(await check()).toMatchObject({ outputId, status: 'done', assetId: first.find(({ width }) => width === 9)!.assetId })
    expect((await assets()).map(({ width }) => width).sort((a, b) => a - b)).toEqual([9, 10, 11, 12])
    expect(fixture.download.mock.calls.flat()).toEqual([...urls, urls[1], urls[2], urls[1]])
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    expect(desk.countUnsavedResults()).toBe(0)
    expect(JSON.stringify([events, twice, fixture.log.mock.calls])).not.toContain('private-download')
    for (const name of fs.readdirSync(fixture.base, { recursive: true })) {
      const file = path.join(fixture.base, String(name))
      if (fs.statSync(file).isFile()) expect(fs.readFileSync(file).includes('private-download')).toBe(false)
    }
  })

  it('keeps the saved picture visible when the other address expires, including after restart', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const url = 'https://files.example.test/expired'
    fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }, { url }] }))
    fixture.download.mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(Object.assign(new Error('expired'), { code: 'AI_IMAGE_DOWNLOAD_FAILED', httpStatus: 410 }))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    const { assetId } = dataOf(await service.listAssets({ limit: 10 })).assets[0]
    const partial = { outputId, status: 'unconfirmed', assetId, customerMessage: expect.stringMatching(/已保存 1 张.*核对/) }
    expect(dataOf(await service.checkOutput({ turnId, outputId })).outputs[0]).toMatchObject(partial)
    const reopened = fixture.open().service
    expect(dataOf(await reopened.checkOutput({ turnId, outputId })).outputs[0]).toMatchObject(partial)
    expect(dataOf(await reopened.listAssets({ limit: 10 })).assets).toMatchObject([{ assetId }])
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    expect(fixture.download).toHaveBeenCalledTimes(2)
  })

  it('keeps a finished picture that could not be written, then stores it without paying again', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const publish = vi.spyOn(results, 'publishGenerationResult').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    const turn = dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'unsaved' })
    publish.mockRestore()
    const checked = dataOf(await service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId }))
    expect(checked.outputs[0]).toMatchObject({ status: 'done' })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('says the picture is made and paid for each time it still cannot be written, never that no result was found', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const publish = vi.spyOn(results, 'publishGenerationResult').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    const turn = dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    const said = { status: 'unsaved', customerMessage: '图片没有存下来。已经生成并扣费，重新保存不会再扣。' }
    expect(lastTurn(events).outputs[0]).toMatchObject(said)
    expect(dataOf(await service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId })).outputs[0]).toMatchObject(said)
    publish.mockRestore()
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('does not leave a round on running when the drive goes away before the answer', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const gate = hold<Response>()
    fixture.relay.mockImplementationOnce(() => gate.promise)
    const turn = dataOf(await service.generateImages(draw()))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    await fixture.seen(() => expect(lastTurn(events).outputs[0].status).toBe('running'))
    const away = `${fixture.account()}-away`
    await fixture.moveDisk(fixture.account(), away)
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'unconfirmed' })
    await fixture.moveDisk(away, fixture.account())
    const checked = dataOf(await service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId }))
    expect(checked.outputs[0]).toMatchObject({ status: 'done' })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })
})
