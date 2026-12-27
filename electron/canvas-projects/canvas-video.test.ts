import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasDomainEvent, CanvasGenerateVideoInput, CanvasOutput, CanvasTurn } from '../ui-bridge/core/canvas-contract'
import { plainVideo, removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { canvasServiceFixture, dataOf, hold, relayAnswer } from './canvas-service.test-support'
import type { CanvasServiceOptions } from './canvas-service'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const film = plainVideo()
const task = 'task-unit-1'

type Answer = Response | Promise<Response>
interface Relay {
  submit(): Answer
  poll(taskId: string): Answer
  content(taskId: string): Answer
}

const working = () => relayAnswer({ id: task, status: 'processing', progress: 30 })
const completed = (taskId = task) => relayAnswer({ id: taskId, status: 'completed' })
const clip = (bytes = film) => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4' } })

async function videoFixture(options: Partial<CanvasServiceOptions> & { readonly noVideoSender?: true; readonly siteId?: 'solov' | 'solov-api' } = {}) {
  const f = await canvasServiceFixture({ video: true, ...options })
  vi.mocked(f.modelSource.listGroups).mockResolvedValue([{ name: '画图', ratio: 1, image: true }, { name: '视频', ratio: 2 }, { name: '视频便宜', ratio: 0.5 }])
  vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => group === '画图' ? ['gpt-image-2'] : ['minimax-h3-base', 'grok-imagine-video', 'claude-sonnet-5'])
  const relay: Relay = { submit: () => relayAnswer({ id: task, status: 'queued' }), poll: completed, content: () => clip() }
  const sent: { readonly body: BodyInit | null | undefined; readonly headers: Headers }[] = []
  const seen = { polls: 0, downloads: 0 }
  f.relay.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input))
    if (init?.method === 'POST') {
      expect(pathname).toBe('/v1/videos')
      sent.push({ body: init.body, headers: new Headers(init.headers) })
      return relay.submit()
    }
    const [, taskId, content] = /^\/v1\/videos\/([^/]+)(\/content)?$/.exec(pathname) ?? []
    if (content) {
      seen.downloads += 1
      return relay.content(taskId)
    }
    seen.polls += 1
    return relay.poll(taskId)
  })
  const input = (extra: Partial<CanvasGenerateVideoInput> = {}): CanvasGenerateVideoInput => ({
    clientRequestId: randomUUID(), prompt: '跑鞋慢慢旋转', modelId: 'minimax-h3-base', ratio: '16:9', seconds: 5, ...extra,
  })
  return { ...f, answers: relay, sent, asked: seen, input }
}

type Opened = ReturnType<Awaited<ReturnType<typeof videoFixture>>['open']>

async function listed({ service }: Opened): Promise<readonly CanvasOutput[]> {
  return dataOf(await service.listTurns({ place: 'video' })).flatMap(({ outputs }) => outputs)
}

function statuses(events: readonly CanvasDomainEvent[]): string[] {
  return events.flatMap((event) => event.type === 'turn-changed' ? [event.turn.outputs[0].status] : [])
}

describe('canvas video', () => {
  it('is switched off: no models are asked for, nothing is sent and nothing earlier is fetched', async () => {
    const f = await videoFixture({ video: undefined })
    const { service, host } = f.open()
    expect(dataOf(await service.getOverview()).features.video).toBe(false)
    expect(dataOf(await service.getGenerationOptions())).toMatchObject({ video: [] })
    expect(f.modelSource.listModels).toHaveBeenCalledTimes(1)
    expect(await service.generateVideo(f.input())).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    await host.resumeVideos()
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('sends one clip once, waits for it and stores it among the own works', async () => {
    const f = await videoFixture()
    f.answers.poll = () => f.asked.polls < 3 ? working() : completed()
    const opened = f.open()
    const { service, host, events } = opened
    const input = f.input({ resolution: '720p', seconds: 10 })
    const turn = dataOf(await service.generateVideo(input))
    expect(turn).toMatchObject({
      turnId: input.clientRequestId, place: 'video', modelName: 'MiniMax H3 Base', ratio: '16:9', resolution: '720p', referenceAssetIds: [], video: { seconds: 10 },
    })
    // The group is only for fetching. It is no business of the window.
    expect(turn.video).toEqual({ seconds: 10 })
    // The same click once more is the same clip.
    expect(dataOf(await service.generateVideo(input)).turnId).toBe(turn.turnId)
    await f.idle(host)
    expect(f.sent).toHaveLength(1)
    expect(JSON.parse(String(f.sent[0].body))).toEqual({
      model: 'minimax-h3-base', mode: 't2va', resolution: '720p', prompt: '跑鞋慢慢旋转', seconds: '10', aspect_ratio: '16:9', prompt_optimization: false,
    })
    expect(f.asked).toEqual({ polls: 3, downloads: 1 })
    // Never "outcome unclear" on the way.
    expect(statuses(events)).not.toContain('unconfirmed')
    const [output] = await listed(opened)
    expect(output).toMatchObject({ status: 'done', assetId: expect.any(String) })
    const { assets } = dataOf(await service.listAssets({ limit: 9 }))
    expect(assets).toEqual([expect.objectContaining({
      assetId: output.assetId, kind: 'video', title: '跑鞋慢慢旋转', origin: 'generated', modelName: 'MiniMax H3 Base', width: 1280, height: 720, durationSeconds: 5,
    })])
    const file = path.join(f.account(), 'assets', 'v1')
    const [stored] = fs.readdirSync(file, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.mp4'))
    expect(fs.readFileSync(path.join(file, stored))).toEqual(film)
    expect(f.limiter.acquire).not.toHaveBeenCalled()
  })

  it('uses the cheapest group and one or two pictures as the first and the last frame', async () => {
    const f = await videoFixture()
    const { service, host } = f.open()
    const first = dataOf(await service.importPictureBytes({ name: '首.png', bytes: await solidPng(16, 9) }))
    const last = dataOf(await service.importPictureBytes({ name: '尾.png', bytes: await solidPng(16, 9, [0, 0, 255, 255]) }))
    const both = dataOf(await service.generateVideo(f.input({ firstFrameAssetId: first.assetId, lastFrameAssetId: last.assetId })))
    expect(both).toMatchObject({
      referenceAssetIds: [first.assetId, last.assetId], resolution: '480p', video: { seconds: 5, firstFrameAssetId: first.assetId, lastFrameAssetId: last.assetId },
    })
    await f.idle(host)
    const form = f.sent[0].body as FormData
    expect(form.get('mode')).toBe('fl2va')
    expect(form.getAll('images')).toHaveLength(2)
    dataOf(await service.generateVideo(f.input({ firstFrameAssetId: first.assetId })))
    await f.idle(host)
    expect((f.sent[1].body as FormData).get('mode')).toBe('i2va')
    dataOf(await service.generateVideo(f.input({ modelId: 'grok-imagine-video', ratio: '9:16', firstFrameAssetId: first.assetId })))
    await f.idle(host)
    expect(JSON.parse(String(f.sent[2].body))).toMatchObject({
      model: 'grok-imagine-video', seconds: '5', width: 720, height: 1280, image: expect.stringMatching(/^data:image\/png;base64,/),
    })
    // Grok takes no last frame. That is said before anything is sent.
    expect(await service.generateVideo(f.input({ modelId: 'grok-imagine-video', firstFrameAssetId: first.assetId, lastFrameAssetId: last.assetId })))
      .toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    expect(f.sent).toHaveLength(3)
    expect(new Set(f.readKey.mock.calls.map(([, group]) => group))).toEqual(new Set(['视频便宜']))
  })

  it('goes on after a restart by asking for the same clip, never by sending it again', async () => {
    const f = await videoFixture()
    f.answers.poll = working
    const before = f.open()
    dataOf(await before.service.generateVideo(f.input()))
    await f.seen(() => expect(f.asked.polls).toBeGreaterThan(1))
    before.host.stop()
    await f.idle(before.host)
    const { polls } = f.asked
    f.answers.poll = completed
    const after = f.open()
    expect(await listed(after)).toMatchObject([{ status: 'unconfirmed', customerMessage: expect.stringContaining('不要急着重做') }])
    expect(f.asked.polls).toBe(polls)
    // Signing in, waking up and coming online all ask at once. It is still one fetch.
    await Promise.all([after.host.resumeVideos(), after.host.resumeVideos(), after.host.resumeVideos()])
    await f.idle(after.host)
    expect(await listed(after)).toMatchObject([{ status: 'done' }])
    expect(f.asked).toEqual({ polls: polls + 1, downloads: 1 })
    expect(f.sent).toHaveLength(1)
    expect(dataOf(await after.service.listAssets({ limit: 9 })).assets).toHaveLength(1)
    await after.host.resumeVideos()
    expect(after.host.activeWork().videos).toBe(0)
    expect(f.asked.downloads).toBe(1)
  })

  it('goes on in the same window when quitting was called off, and asks nothing in between', async () => {
    const f = await videoFixture()
    f.answers.poll = working
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.asked.polls).toBeGreaterThan(1))
    opened.host.stop()
    await f.idle(opened.host)
    const { polls } = f.asked
    const [{ outputId }] = await listed(opened)
    const [turn] = dataOf(await opened.service.listTurns({ place: 'video' }))
    // Even the customer's own click starts nothing while everything stands still.
    dataOf(await opened.service.checkOutput({ turnId: turn.turnId, outputId }))
    expect(f.asked.polls).toBe(polls)
    f.answers.poll = completed
    await opened.host.resumeVideos()
    await f.idle(opened.host)
    expect(statuses(opened.events).at(-1)).toBe('done')
    expect(f.sent).toHaveLength(1)
  })

  it('takes the servers word that a clip failed, without calling it free', async () => {
    const f = await videoFixture()
    f.answers.poll = () => relayAnswer({ id: task, status: 'failed', error: { message: 'upstream exploded' } })
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [output] = await listed(opened)
    expect(output).toEqual({ outputId: output.outputId, status: 'failed', charge: 'unknown' })
    const again = f.open()
    await again.host.resumeVideos()
    await f.idle(again.host)
    expect(f.asked).toEqual({ polls: 1, downloads: 0 })
    // It is over, so making it once more needs no extra question.
    f.answers.poll = completed
    dataOf(await again.service.generateVideo(f.input({ retryOutputId: output.outputId })))
    await f.idle(again.host)
    expect(f.sent).toHaveLength(2)
  })

  it.each([
    ['a status it does not know', () => relayAnswer({ id: task, status: 'exploded' })],
    ['a refused question', () => relayAnswer({ error: { message: 'gone' } }, 404)],
    ['another task', () => relayAnswer({ id: 'someone-else', status: 'completed' })],
  ])('keeps the clip open on %s and asks before paying twice', async (_label, poll) => {
    const f = await videoFixture()
    f.answers.poll = poll
    const opened = f.open()
    const turn = dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [output] = await listed(opened)
    expect(output.status).toBe('unconfirmed')
    const said = opened.events.flatMap((event) => event.type === 'turn-changed' ? [event.turn.outputs[0]] : []).at(-1)
    expect(said).toMatchObject({ status: 'unconfirmed', customerMessage: expect.stringContaining('服务端可能还在做') })
    const retry = f.input({ retryOutputId: output.outputId })
    expect(await opened.service.generateVideo(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(f.sent).toHaveLength(1)
    // Checking only asks again.
    f.answers.poll = completed
    const checked = dataOf(await opened.service.checkOutput({ turnId: turn.turnId, outputId: output.outputId }))
    expect(checked.outputs[0].status).toBe('running')
    expect(await opened.service.generateVideo(retry)).toMatchObject({ ok: false, error: { code: 'STILL_RUNNING' } })
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(f.sent).toHaveLength(1)
  })

  it('stays unclear when the answer to the order itself was lost, and says where to look', async () => {
    const f = await videoFixture()
    f.answers.submit = () => relayAnswer({ error: { message: 'bad gateway' } }, 502)
    const opened = f.open()
    const turn = dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [{ outputId, status }] = await listed(opened)
    expect(status).toBe('unconfirmed')
    dataOf(await opened.service.checkOutput({ turnId: turn.turnId, outputId }))
    await f.idle(opened.host)
    expect(opened.events.flatMap((event) => event.type === 'turn-changed' ? [event.turn.outputs[0].customerMessage] : []).at(-1)).toContain('用量明细')
    expect(f.sent).toHaveLength(1)
    expect(f.asked).toEqual({ polls: 0, downloads: 0 })
  })

  it('tells a refused order from one that never went out', async () => {
    const f = await videoFixture()
    const opened = f.open()
    f.answers.submit = () => relayAnswer({ error: { message: '内容未通过安全审核' } }, 400)
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    f.answers.submit = () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('no such host'), { code: 'ENOTFOUND' }) }) }
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [refused, unsent] = await listed(opened)
    expect(refused).toMatchObject({ status: 'rejected', charge: 'unknown' })
    expect(unsent).toMatchObject({ status: 'failed', charge: 'not-charged' })
    expect(f.asked).toEqual({ polls: 0, downloads: 0 })
  })

  it('sends nothing when the disk could not take the clip', async () => {
    const f = await videoFixture()
    f.readSpace.mockResolvedValue({ availableBytes: 1024, totalBytes: 1024 ** 4, measuredPath: f.userData, deviceId: null })
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'failed', charge: 'not-charged', customerMessage: expect.stringContaining('空间') }])
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('fetches a clip again when the download broke off, without a second order', async () => {
    const f = await videoFixture()
    f.answers.content = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(film.subarray(0, 40)))
        controller.error(new Error('line dropped'))
      },
    }), { headers: { 'content-type': 'video/mp4' } })
    const opened = f.open()
    const turn = dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [output] = await listed(opened)
    expect(output).toMatchObject({ status: 'unsaved', customerMessage: expect.stringContaining('视频已经做好') })
    expect(fs.readdirSync(path.join(f.account(), 'stash'), { recursive: true, encoding: 'utf8' }).filter((name) => /\.(?:mp4|part)/.test(name))).toEqual([])
    f.answers.content = () => clip()
    dataOf(await opened.service.checkOutput({ turnId: turn.turnId, outputId: output.outputId }))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(f.sent).toHaveLength(1)
  })

  it('keeps a clip with the person who paid for it', async () => {
    const f = await videoFixture()
    f.answers.poll = working
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.asked.polls).toBeGreaterThan(0))
    f.login.switching = true
    opened.host.stop()
    opened.host.forget()
    await f.switchAccount(8)
    f.login.switching = false
    f.answers.poll = completed
    await opened.host.transitionSettled()
    await opened.host.resumeVideos()
    await f.idle(opened.host)
    expect(await listed(opened)).toEqual([])
    expect(f.asked.downloads).toBe(0)
    expect(dataOf(await opened.service.listAssets({ limit: 9 })).assets).toEqual([])
    await f.switchAccount(7)
    await opened.host.resumeVideos()
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(f.sent).toHaveLength(1)
  })

  it('goes on waiting when the same person signed in again meanwhile', async () => {
    const f = await videoFixture()
    f.answers.poll = working
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.asked.polls).toBeGreaterThan(0))
    await f.switchAccount()
    f.answers.poll = completed
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(f.sent).toHaveLength(1)
  })

  it('asks about at most two clips at a time', async () => {
    const f = await videoFixture()
    let next = 0
    f.answers.submit = () => relayAnswer({ id: `task-${next += 1}`, status: 'queued' })
    const gate = hold<null>()
    const busy = { now: 0, most: 0 }
    f.answers.poll = async (taskId) => {
      busy.now += 1
      busy.most = Math.max(busy.most, busy.now)
      await gate.promise
      busy.now -= 1
      return completed(taskId)
    }
    const opened = f.open()
    for (let index = 0; index < 4; index += 1) dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.sent).toHaveLength(4))
    await f.seen(() => expect(busy.now).toBe(2))
    gate.release(null)
    await f.idle(opened.host)
    expect(busy.most).toBe(2)
    expect((await listed(opened)).map(({ status }) => status)).toEqual(['done', 'done', 'done', 'done'])
  })

  it('needs the key that is already on this computer and never asks for a new one', async () => {
    const f = await videoFixture()
    f.readKey.mockResolvedValue(undefined)
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'unconfirmed' }])
    expect(opened.events.flatMap((event) => event.type === 'turn-changed' ? [event.turn.outputs[0].customerMessage] : []).at(-1)).toContain('密钥')
    expect(f.asked).toEqual({ polls: 0, downloads: 0 })
  })

  it('says why there is no model instead of offering a button that must fail', async () => {
    const old = await videoFixture({ noVideoSender: true, siteId: 'solov-api' })
    const { service } = old.open()
    expect(dataOf(await service.getGenerationOptions())).toMatchObject({ video: [], videoUnavailable: '当前账号暂时不能生成视频。' })
    expect(await service.generateVideo(old.input())).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE', customerMessage: '当前账号暂时不能生成视频。' } })
    // Asking a group of the old site for its models would make a key there.
    expect(old.modelSource.listModels).toHaveBeenCalledTimes(1)

    const f = await videoFixture()
    vi.mocked(f.modelSource.listModels).mockResolvedValue(['gpt-image-2', 'minimax-h3-pro', 'sora-2'])
    expect(dataOf(await f.open().service.getGenerationOptions())).toMatchObject({ video: [], videoUnavailable: '当前账号没有能用的视频模型。' })
    expect(await f.open().service.generateVideo(f.input({ modelId: 'sora-2' }))).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('shows a cover, saves copies of the file itself and still hides a video that was put away', async () => {
    const f = await videoFixture()
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [{ assetId }] = dataOf(await opened.service.listAssets({ limit: 9 })).assets
    expect(dataOf(await opened.service.getAssetImage({ assetId, size: 'thumbnail' }))).toEqual({
      assetId, dataUrl: `data:image/jpeg;base64,${Buffer.from('cover').toString('base64')}`, width: 1280, height: 720,
      video: { mediaUrl: `xingmang-asset://canvas-video/${assetId}`, durationSeconds: 5 },
    })
    const source = f.videoCover.mock.calls[0][0]
    expect(fs.readFileSync(source)).toEqual(film)
    f.videoCover.mockResolvedValueOnce(null)
    expect(dataOf(await opened.service.getAssetImage({ assetId, size: 'preview' }))).toMatchObject({ dataUrl: expect.stringMatching(/^data:image\/gif;/), width: 1280, height: 720 })
    // Known by now: the system is not asked for the same cover again.
    dataOf(await opened.service.getAssetImage({ assetId, size: 'thumbnail' }))
    expect(f.videoCover).toHaveBeenCalledTimes(2)

    f.dialogs.pickSavePath.mockResolvedValueOnce('D:/out.mp4')
    expect(dataOf(await opened.service.exportPictures({ assetIds: [assetId] }))).toEqual({ saved: 1, failed: 0 })
    expect(f.dialogs.pickSavePath).toHaveBeenLastCalledWith('跑鞋慢慢旋转.mp4')
    expect(f.dialogs.copyVideo).toHaveBeenCalledExactlyOnceWith(source, 'D:/out.mp4')
    const picture = dataOf(await opened.service.importPictureBytes({ name: '杯子.png', bytes: await solidPng(4, 4) }))
    f.dialogs.pickSaveFolder.mockResolvedValueOnce('D:/works')
    expect(dataOf(await opened.service.exportPictures({ assetIds: [assetId, picture.assetId] }))).toEqual({ saved: 2, failed: 0 })
    expect(f.dialogs.addVideo).toHaveBeenCalledExactlyOnceWith('D:/works', '跑鞋慢慢旋转.mp4', source)
    expect(f.dialogs.addPicture).toHaveBeenCalledOnce()
    // Nothing that works on pictures takes it for one.
    expect(await opened.service.cropPicture({ assetId, box: { x: 0, y: 0, width: 1, height: 1 } })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    dataOf(await opened.service.removeAsset({ assetId }))
    expect(dataOf(await opened.service.listAssets({ limit: 9 })).assets.map(({ kind }) => kind)).toEqual(['image'])
  })

  it('lists a clip that was stored just before the program ended', async () => {
    const f = await videoFixture()
    const before = f.open()
    let turn: CanvasTurn | null = null
    before.service.subscribe((event) => { if (event.type === 'turn-changed') turn = event.turn })
    dataOf(await before.service.generateVideo(f.input()))
    await f.idle(before.host)
    expect(turn).toMatchObject({ outputs: [{ status: 'done' }] })
    const folder = path.join(f.account(), 'projects', 'v1')
    fs.rmSync(path.join(folder, 'library.json'))
    const turns = JSON.parse(fs.readFileSync(path.join(folder, 'turns-video.json'), 'utf8'))
    turns.turns[0].outputs[0].settled = false
    fs.writeFileSync(path.join(folder, 'turns-video.json'), JSON.stringify(turns))
    const after = f.open()
    await after.host.resumeVideos()
    expect(dataOf(await after.service.listAssets({ limit: 9 })).assets).toMatchObject([{ kind: 'video' }])
    expect(f.asked.downloads).toBe(1)
  })
})
