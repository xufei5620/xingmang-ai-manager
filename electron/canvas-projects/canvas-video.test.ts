import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as recoveryFiles from '../recovery-files'
import * as safeLocalData from '../safe-local-data'
import type { CanvasDomainEvent, CanvasGenerateVideoInput, CanvasOutput, CanvasTurn } from '../ui-bridge/core/canvas-contract'
import { until } from '../until.test-support'
import { addPictureToFolder, addVideoToFolder, copyPickedVideo } from './canvas-files'
import { plainVideo, removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { canvasServiceFixture, dataOf, hold, relayAnswer } from './canvas-service.test-support'
import type { CanvasServiceOptions } from './canvas-service'
import { outputMessages } from './canvas-turns'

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

type Fixture = Awaited<ReturnType<typeof videoFixture>>
type Opened = ReturnType<Awaited<ReturnType<typeof videoFixture>>['open']>

async function listed({ service }: Opened): Promise<readonly CanvasOutput[]> {
  return dataOf(await service.listTurns({ place: 'video' })).flatMap(({ outputs }) => outputs)
}

/** Every record or work under a folder, without the previous versions kept beside them. */
function found(directory: string, part = ''): string[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.parentPath.includes(part)).map(({ name }) => name)
}

/** Windows refuses while a record in there is still open for a moment. */
function replug(from: string, to: string): Promise<void> {
  return until(() => fs.promises.rename(from, to))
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

  it.each([
    ['a length', { seconds: 7 }, '时长'],
    ['a shape', { ratio: '4:3' }, '比例'],
    ['a sharpness', { resolution: '4k' }, '清晰度'],
  ])('refuses %s that the model does not take, before anything is sent or written down', async (_label, extra, word) => {
    const f = await videoFixture()
    const opened = f.open()
    const input = { ...f.input(), ...extra } as CanvasGenerateVideoInput
    expect(await opened.service.generateVideo(input)).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE', customerMessage: expect.stringContaining(word) } })
    expect(f.relay).not.toHaveBeenCalled()
    expect(await listed(opened)).toEqual([])
    expect(fs.existsSync(path.join(f.userData, 'budget'))).toBe(false)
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
    expect(await listed(after)).toMatchObject([{ status: 'unconfirmed', customerMessage: '发出去了，但还没有拿到视频，可能已扣费。请先点「查询结果」，不要急着重做。' }])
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

  it.each([
    ['submission', { code: 'content_policy_violation' }],
    ['submission', { message: 'prompt rejected by moderation' }],
    ['polling', { code: 'moderation_blocked', message: 'untrusted diagnostic' }],
    ['polling', { message: '内容审核未通过' }],
  ] as const)('keeps a video moderation refusal during %s after reopening (%j)', async (when, error) => {
    const f = await videoFixture()
    if (when === 'submission') f.answers.submit = () => relayAnswer({ error }, 400)
    else f.answers.poll = () => relayAnswer({ id: task, status: 'failed', error })
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    expect(statuses(opened.events).at(-1)).toBe('rejected')
    for (const page of [opened, f.open()]) {
      const [output] = await listed(page)
      expect(output).toMatchObject({ status: 'rejected', charge: 'unknown' })
      expect(output.customerMessage).not.toMatch(/untrusted|moderation|content_policy/)
    }
    expect(f.asked.downloads).toBe(0)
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
    // It is over, but nobody has proven that it cost nothing: making it once more is asked about first.
    f.answers.poll = completed
    const retry = f.input({ retryOutputId: output.outputId })
    expect(await again.service.generateVideo(retry)).toMatchObject({
      ok: false, error: { code: 'PREVIOUS_UNRESOLVED', customerMessage: expect.stringContaining('可能已经扣费') },
    })
    expect(f.sent).toHaveLength(1)
    dataOf(await again.service.generateVideo({ ...retry, startNew: true }))
    await f.idle(again.host)
    expect(f.sent).toHaveLength(2)
  })

  it('asks nothing about a failed clip once its refund is proven', async () => {
    const f = await videoFixture()
    f.answers.poll = () => relayAnswer({ id: task, status: 'failed' })
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [{ outputId }] = await listed(opened)
    const projectId = await opened.desk.standaloneProject(7)
    await opened.desk.settle(7, { projectId, requestId: outputId }, { checkedAt: '2026-12-26T00:10:00.000Z', debitQuota: 50, refundQuota: 50 }, { source: 'wallet', micros: 0, ended: true })
    expect(await listed(opened)).toMatchObject([{ status: 'failed', charge: 'not-charged' }])
    f.answers.poll = completed
    dataOf(await opened.service.generateVideo(f.input({ retryOutputId: outputId })))
    await f.idle(opened.host)
    expect(f.sent).toHaveLength(2)
  })

  it.each([
    ['a status it does not know', () => relayAnswer({ id: task, status: 'exploded' }), '还没有取到视频，服务端可能还在做。请稍后再点「查询结果」，不要重做。'],
    ['a refused question', () => relayAnswer({ error: { message: 'gone' } }, 404), '服务端不让查这段视频了，可能是取它的密钥停用了，也可能是它的记录过期了。请到用量明细核对，不要急着重做；需要时联系客服。'],
    ['another task', () => relayAnswer({ id: 'someone-else', status: 'completed' }), '还没有取到视频，服务端可能还在做。请稍后再点「查询结果」，不要重做。'],
  ])('keeps the clip open on %s and asks before paying twice', async (_label, poll, customerMessage) => {
    const f = await videoFixture()
    f.answers.poll = poll
    const opened = f.open()
    const turn = dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [output] = await listed(opened)
    expect(output.status).toBe('unconfirmed')
    const said = opened.events.flatMap((event) => event.type === 'turn-changed' ? [event.turn.outputs[0]] : []).at(-1)
    expect(said).toMatchObject({ status: 'unconfirmed', customerMessage })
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

  it('keeps network authentication guidance and the correct video charge state after reopening', async () => {
    const f = await videoFixture()
    const { service, host } = f.open()
    f.answers.submit = () => new Response(null, { status: 407 })
    dataOf(await service.generateVideo(f.input()))
    await f.idle(host)
    f.answers.submit = () => new Response('<html>private</html>', { status: 200 })
    dataOf(await service.generateVideo(f.input()))
    await f.idle(host)
    const [blocked, unclear] = await listed(f.open())
    expect(blocked).toMatchObject({ status: 'failed', charge: 'not-charged', customerMessage: expect.stringContaining('网络设置') })
    expect(unclear).toMatchObject({ status: 'unconfirmed', charge: 'unknown', customerMessage: expect.stringMatching(/网络设置.*可能已扣费.*不要急着重做/) })
    expect(f.sent).toHaveLength(2)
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
    expect(output).toMatchObject({ status: 'unsaved', customerMessage: '视频已经做好，还没有存进素材文件夹。请点「重新保存」，不会再扣费。' })
    expect(fs.readdirSync(path.join(f.account(), 'stash'), { recursive: true, encoding: 'utf8' }).filter((name) => /\.(?:mp4|part)/.test(name))).toEqual([])
    f.answers.content = () => clip()
    dataOf(await opened.service.checkOutput({ turnId: turn.turnId, outputId: output.outputId }))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(f.sent).toHaveLength(1)
  })

  it('lets go of a finished clip that could not be written, so that it can be fetched again', async () => {
    const f = await videoFixture()
    const collect = vi.spyOn(f.videoSender, 'collect')
    const write = vi.spyOn(recoveryFiles, 'streamRecoveryVideoPart').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    const opened = f.open()
    const turn = dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [output] = await listed(opened)
    expect(output).toMatchObject({ status: 'unsaved' })
    expect(write).toHaveBeenCalledOnce()
    // Nobody came to take it: that attempt is over at once, not when half an hour has passed.
    expect(collect.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true])
    expect(f.asked).toEqual({ polls: 1, downloads: 0 })
    dataOf(await opened.service.checkOutput({ turnId: turn.turnId, outputId: output.outputId }))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(f.asked).toEqual({ polls: 2, downloads: 1 })
    expect(f.sent).toHaveLength(1)
  })

  it('has the number of an order that is on its way written down before the account changes', async () => {
    const f = await videoFixture()
    const answer = hold<Response>()
    f.answers.submit = () => answer.promise
    f.answers.poll = working
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.sent).toHaveLength(1))
    opened.host.stop()
    let answered = false
    const waiting = opened.host.ordersAnswered().then(() => { answered = true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(answered).toBe(false)
    answer.release(relayAnswer({ id: task, status: 'queued' }))
    await waiting
    f.login.switching = true
    opened.host.forget()
    await f.switchAccount(8)
    f.login.switching = false
    await opened.host.transitionSettled()
    await opened.host.resumeVideos()
    expect(await listed(opened)).toEqual([])
    f.answers.poll = completed
    // Even after a restart, when nothing is left in memory.
    await f.switchAccount(7)
    const after = f.open()
    await after.host.resumeVideos()
    await f.idle(after.host)
    expect(await listed(after)).toMatchObject([{ status: 'done' }])
    expect(f.sent).toHaveLength(1)
  })

  it('still finds the clip when the answer came only after someone else had signed in', async () => {
    const f = await videoFixture()
    const answer = hold<Response>()
    f.answers.submit = () => answer.promise
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.sent).toHaveLength(1))
    f.login.switching = true
    opened.host.stop()
    opened.host.forget()
    await f.switchAccount(8)
    f.login.switching = false
    await opened.host.transitionSettled()
    expect(await listed(opened)).toEqual([])
    answer.release(relayAnswer({ id: task, status: 'queued' }))
    await opened.host.ordersAnswered()
    expect(f.asked).toEqual({ polls: 0, downloads: 0 })
    // Quitting now would lose it, and says so.
    expect(opened.desk.countUnsavedResults()).toBe(1)
    await f.switchAccount(7)
    await opened.host.resumeVideos()
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'done' }])
    expect(opened.desk.countUnsavedResults()).toBe(0)
    expect(f.sent).toHaveLength(1)
  })

  describe('when the media folder changes while a clip is being made', () => {
    async function ordered() {
      const f = await videoFixture()
      f.answers.poll = working
      const opened = f.open()
      dataOf(await opened.service.generateVideo(f.input()))
      await f.seen(() => expect(f.asked.polls).toBeGreaterThan(1))
      const other = path.join(f.base, '另一块盘', '素材')
      const clips = (root: string): number => found(path.join(f.account(root), 'assets')).filter((name) => name.endsWith('.mp4')).length
      /** One charge, one clip in the folder in use, one line on the page. */
      async function once(root: string, page = opened): Promise<void> {
        await f.idle(page.host)
        expect(await listed(page)).toMatchObject([{ status: 'done' }])
        expect(dataOf(await page.service.listAssets({ limit: 9 })).assets).toHaveLength(1)
        expect(clips(root)).toBe(1)
        expect(found(path.join(f.account(root), 'requests', 'v1'))).toHaveLength(1)
        expect(found(path.join(f.userData, 'budget', 'v1'), 'entries')).toHaveLength(1)
        expect(f.sent).toHaveLength(1)
        expect(f.asked.downloads).toBe(1)
      }
      return { f, opened, other, clips, once }
    }

    it('stores it in the new one after a move', async () => {
      const { f, other, clips, once } = await ordered()
      await f.inbox.mediaRoots.move(7, other)
      f.answers.poll = completed
      await once(other)
      expect(clips(f.mediaRoot)).toBe(0)
    })

    it('stores it in the first one after a move there and back', async () => {
      const { f, other, clips, once } = await ordered()
      await f.inbox.mediaRoots.move(7, other)
      await f.inbox.mediaRoots.move(7, f.mediaRoot)
      f.answers.poll = completed
      await once(f.mediaRoot)
      expect(clips(other)).toBe(0)
    })

    it('waits for a disk that is gone, then stores it in the folder that took its place, and in one place only when the old disk returns', async () => {
      const { f, opened, other, clips, once } = await ordered()
      const unplugged = path.join(f.base, '拔下来的盘')
      await replug(f.mediaRoot, unplugged)
      f.answers.poll = completed
      const { polls } = f.asked
      await f.seen(() => expect(f.asked.polls).toBeGreaterThan(polls))
      // Finished, and nowhere to put it: not given up, and nothing is downloaded yet.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(opened.host.activeWork().videos).toBe(1)
      expect(f.asked.downloads).toBe(0)
      await f.inbox.mediaRoots.replaceLost(7, other)
      await once(other)

      await replug(unplugged, f.mediaRoot)
      await f.switchAccount()
      expect(clips(f.mediaRoot)).toBe(0)
      await f.inbox.mediaRoots.move(7, f.mediaRoot)
      await opened.host.resumeVideos()
      await once(f.mediaRoot)
    })
  })

  describe('when the disk of the media folder is gone and nothing is left in memory', () => {
    const spares = (f: Fixture): string[] => found(path.join(f.userData, 'canvas-videos', 'v1'))

    async function startAgain(f: Fixture, opened: Opened): Promise<Opened> {
      opened.host.dispose()
      const next = f.open()
      await next.host.resumeVideos()
      return next
    }
    async function signInAgain(f: Fixture, opened: Opened, userId?: number): Promise<Opened> {
      f.login.switching = true
      opened.host.stop()
      await opened.host.ordersAnswered()
      opened.host.forget()
      await f.switchAccount(userId)
      f.login.switching = false
      await opened.host.transitionSettled()
      await opened.host.resumeVideos()
      return opened
    }
    /** The order is accepted, the clip is still being made, and the disk is pulled out. */
    async function lost(options: Parameters<typeof videoFixture>[0] = {}) {
      const f = await videoFixture(options)
      f.answers.poll = working
      const opened = f.open()
      const turn = dataOf(await opened.service.generateVideo(f.input({ seconds: 10 })))
      await f.seen(() => expect(f.asked.polls).toBeGreaterThan(1))
      const unplugged = path.join(f.base, '拔下来的盘')
      const other = path.join(f.base, '另一块盘', '素材')
      const clips = (root: string): number => found(path.join(f.account(root), 'assets')).filter((name) => name.endsWith('.mp4')).length
      return { f, opened, turn, unplugged, other, clips, pull: () => replug(f.mediaRoot, unplugged) }
    }

    it.each([
      ['the app was started again', startAgain],
      ['the same person signed in again', signInAgain],
    ])('finds the paid clip after %s and a new folder was chosen, once and without a second order', async (_label, meanwhile) => {
      const { f, opened, turn, unplugged, other, clips, pull } = await lost()
      await pull()
      const page = await meanwhile(f, opened)
      expect(page.host.activeWork().videos).toBe(1)
      await f.inbox.mediaRoots.replaceLost(7, other)
      // It is on the page while it is still being made, not only once it is there.
      expect(await listed(page)).toMatchObject([{ outputId: turn.outputs[0].outputId, status: 'running' }])
      f.answers.poll = completed
      await f.idle(page.host)
      const [again] = dataOf(await page.service.listTurns({ place: 'video' }))
      expect(again).toMatchObject({ turnId: turn.turnId, modelName: 'MiniMax H3 Base', video: { seconds: 10 }, outputs: [{ status: 'done' }] })
      expect(f.sent).toHaveLength(1)
      expect(f.asked.downloads).toBe(1)
      expect(clips(other)).toBe(1)
      expect(found(path.join(f.userData, 'budget', 'v1'), 'entries')).toHaveLength(1)
      expect(spares(f)).toEqual([])

      // The old disk comes back and is used again: still one clip, one record of the charge and one line on the page.
      await replug(unplugged, f.mediaRoot)
      await f.switchAccount()
      await f.inbox.mediaRoots.move(7, f.mediaRoot)
      await page.host.resumeVideos()
      await f.idle(page.host)
      expect(await listed(page)).toMatchObject([{ status: 'done' }])
      expect(dataOf(await page.service.listAssets({ limit: 9 })).assets).toHaveLength(1)
      expect(clips(f.mediaRoot)).toBe(1)
      expect(found(path.join(f.account(), 'requests', 'v1'))).toHaveLength(1)
      expect(found(path.join(f.userData, 'budget', 'v1'), 'entries')).toHaveLength(1)
      expect(f.sent).toHaveLength(1)
    })

    it('goes on by itself when the same disk is plugged in again after a restart, with one clip', async () => {
      const { f, opened, unplugged, clips, pull } = await lost()
      await pull()
      const page = await startAgain(f, opened)
      f.answers.poll = completed
      await replug(unplugged, f.mediaRoot)
      await f.idle(page.host)
      expect(await listed(page)).toMatchObject([{ status: 'done' }])
      expect(clips(f.mediaRoot)).toBe(1)
      expect(f.sent).toHaveLength(1)
      expect(spares(f)).toEqual([])
    })

    it('knows the task number that the media folder would not take, even after quitting', async () => {
      const f = await videoFixture()
      const opened = f.open()
      const answer = hold<Response>()
      f.answers.submit = () => answer.promise
      dataOf(await opened.service.generateVideo(f.input()))
      await f.seen(() => expect(f.sent).toHaveLength(1))
      // The disk is away in the very moment the number comes, and back after the restart.
      const unplugged = path.join(f.base, '拔下来的盘')
      await replug(f.mediaRoot, unplugged)
      answer.release(relayAnswer({ id: task, status: 'queued' }))
      await opened.host.ordersAnswered()
      expect(opened.desk.countUnsavedResults()).toBe(1)
      opened.host.dispose()
      // Everything of the first run is over before the disk is back: nothing in memory can write the number down any more.
      await f.idle(opened.host)
      await replug(unplugged, f.mediaRoot)
      const page = f.open()
      await page.host.resumeVideos()
      await f.idle(page.host)
      expect(await listed(page)).toMatchObject([{ status: 'done' }])
      expect(f.sent).toHaveLength(1)
      expect(spares(f)).toEqual([])
    })

    it('keeps no description and no key in it, and drops it once the server says that the clip came to nothing', async () => {
      const { f, opened } = await lost()
      const [name] = spares(f)
      const [folder] = fs.readdirSync(path.join(f.userData, 'canvas-videos', 'v1'), { recursive: true, encoding: 'utf8' }).filter((entry) => entry.endsWith('user-7'))
      const text = fs.readFileSync(path.join(f.userData, 'canvas-videos', 'v1', folder, name), 'utf8')
      expect(text).toContain(task)
      expect(text).not.toContain('跑鞋')
      expect(text).not.toContain('sk-unit-test')
      expect(Object.keys(JSON.parse(text)).sort()).toEqual(['gatewayRequestId', 'siteId', 'taskId', 'turn', 'userId', 'version'])
      f.answers.poll = () => relayAnswer({ id: task, status: 'failed', error: { message: 'x' } })
      await f.idle(opened.host)
      expect(await listed(opened)).toMatchObject([{ status: 'failed', charge: 'unknown' }])
      expect(spares(f)).toEqual([])
    })

    describe.each([
      ['is gone', (file: string) => fs.rmSync(file)],
      ['cannot be read', (file: string) => fs.writeFileSync(file, '{"version":1,')],
    ])('and its entry in the ledger %s', (_label, spoil) => {
      const entryOf = (f: Fixture): string => {
        const ledger = path.join(f.userData, 'budget', 'v1')
        const [entry, ...others] = fs.readdirSync(ledger, { recursive: true, encoding: 'utf8' }).filter((file) => file.includes('entries') && file.endsWith('.json'))
        expect(others).toEqual([])
        return path.join(ledger, entry)
      }

      it.each(['before', 'after'])('never calls the accepted clip unsent, and asks before paying again: folder chosen %s the restart', async (when) => {
        const { f, opened, turn, other, pull } = await lost()
        const { outputId } = turn.outputs[0]
        await pull()
        opened.host.dispose()
        await f.idle(opened.host)
        spoil(entryOf(f))
        if (when === 'before') await f.inbox.mediaRoots.replaceLost(7, other)
        let page = await startAgain(f, opened)
        if (when === 'after') await f.inbox.mediaRoots.replaceLost(7, other)
        f.answers.poll = completed
        await f.idle(page.host)
        const accepted = { outputId, status: 'unconfirmed', customerMessage: outputMessages.unconfirmedVideo }
        expect(await listed(page)).toMatchObject([accepted])
        page = await startAgain(f, page)
        await f.idle(page.host)
        expect(await listed(page)).toMatchObject([accepted])
        expect(await listed(page)).toMatchObject([accepted])

        // Looked up: without its entry nothing can be stored, so nothing is downloaded either.
        dataOf(await page.service.checkOutput({ turnId: turn.turnId, outputId }))
        await f.idle(page.host)
        expect(await listed(page)).toMatchObject([accepted])
        expect(f.asked.downloads).toBe(0)

        const retry = f.input({ retryOutputId: outputId })
        expect(await page.service.generateVideo(retry)).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
        expect(f.sent).toHaveLength(1)
        expect(spares(f)).toEqual([`${outputId}.json`])

        f.answers.submit = () => relayAnswer({ id: 'task-unit-2', status: 'queued' })
        dataOf(await page.service.generateVideo({ ...retry, startNew: true }))
        await f.idle(page.host)
        expect(f.sent).toHaveLength(2)
        expect((await listed(page)).map(({ status }) => status).sort()).toEqual(['done', 'unconfirmed'])
        expect(spares(f)).toEqual([`${outputId}.json`])
      })
    })

    it('shows it to nobody else and asks nothing for them', async () => {
      const { f, opened, other, pull } = await lost()
      await pull()
      await signInAgain(f, opened, 8)
      const { polls } = f.asked
      f.answers.poll = completed
      expect(await listed(opened)).toEqual([])
      await opened.host.resumeVideos()
      await f.idle(opened.host)
      expect(f.asked).toEqual({ polls, downloads: 0 })
      expect(spares(f)).toHaveLength(1)
      await signInAgain(f, opened, 7)
      await f.inbox.mediaRoots.replaceLost(7, other)
      await f.idle(opened.host)
      expect(await listed(opened)).toMatchObject([{ status: 'done' }])
      expect(f.sent).toHaveLength(1)
    })

    it('keeps it in memory while the system disk is full, says so before quitting, and writes it later', async () => {
      const real = safeLocalData.writeAtomicSafeUtf8File
      const full = vi.spyOn(safeLocalData, 'writeAtomicSafeUtf8File').mockImplementation(async (file, ...rest) => {
        if (file.includes('canvas-videos')) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
        return real(file, ...rest)
      })
      const { f, opened, other, pull } = await lost()
      expect(spares(f)).toEqual([])
      expect(opened.host.activeWork().unwritten).toBe(1)
      await pull()
      // Only in memory, and still enough for the same person signing in again.
      await signInAgain(f, opened)
      expect(opened.host.activeWork()).toMatchObject({ videos: 1, unwritten: 1 })
      full.mockRestore()
      await opened.host.resumeVideos()
      expect(spares(f)).toHaveLength(1)
      expect(opened.host.activeWork().unwritten).toBe(0)
      await f.inbox.mediaRoots.replaceLost(7, other)
      f.answers.poll = completed
      await f.idle(opened.host)
      expect(await listed(opened)).toMatchObject([{ status: 'done' }])
      expect(f.sent).toHaveLength(1)
      expect(spares(f)).toEqual([])
    })

    it.each([
      ['damaged', () => '{"version":1,'],
      ['written by a newer version', (text: string) => text.replace('"version":1', '"version":2')],
      ['copied from someone else', (text: string) => text.replace('"userId":"7"', '"userId":"8"')],
    ])('leaves one that is %s where it is, notes it once and works on', async (_label, change) => {
      const { f, opened, other, pull } = await lost()
      const folder = path.join(f.userData, 'canvas-videos', 'v1')
      const [file] = fs.readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((entry) => entry.endsWith('.json')).map((entry) => path.join(folder, entry))
      await pull()
      // The run that is over looks at it too, and would note it as well.
      opened.host.dispose()
      await f.idle(opened.host)
      const text = change(fs.readFileSync(file, 'utf8'))
      fs.writeFileSync(file, text)
      const page = await startAgain(f, opened)
      await f.inbox.mediaRoots.replaceLost(7, other)
      expect(await listed(page)).toEqual([])
      f.answers.submit = () => relayAnswer({ id: 'task-unit-2', status: 'queued' })
      f.answers.poll = completed
      dataOf(await page.service.generateVideo(f.input()))
      await f.idle(page.host)
      expect(await listed(page)).toMatchObject([{ status: 'done' }])
      expect(fs.readFileSync(file, 'utf8')).toBe(text)
      expect(f.log.mock.calls.filter(([event]) => event === 'canvas.video.spare-unreadable')).toHaveLength(1)
    })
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

  it('stops instead of trying for ever when the folder of the program itself is gone', async () => {
    const f = await videoFixture()
    f.answers.poll = working
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.seen(() => expect(f.asked.polls).toBeGreaterThan(1))
    await replug(f.userData, `${f.userData}-gone`)
    await f.idle(opened.host)
    expect(f.asked.downloads).toBe(0)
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

  it('goes on fetching once the media drive is connected after the start', async () => {
    const f = await videoFixture()
    f.answers.poll = () => relayAnswer({ id: task, status: 'in_progress' })
    const first = f.open()
    dataOf(await first.service.generateVideo(f.input()))
    await f.seen(() => expect(f.asked.polls).toBeGreaterThan(0))
    first.host.dispose()
    const away = path.join(f.base, '拔走的盘')
    await f.moveDisk(f.mediaRoot, away)
    f.answers.poll = completed
    await f.switchAccount(7).catch(() => undefined)
    const opened = f.open()
    await opened.host.resumeVideos()
    expect(f.asked.downloads).toBe(0)
    await f.moveDisk(away, f.mediaRoot)
    await f.stored(async () => expect(await listed(opened)).toMatchObject([{ status: 'done', assetId: expect.any(String) }]))
    expect(f.sent).toHaveLength(1)
  })

  it('sends nothing when the key that collects the clip did not stay on this computer', async () => {
    const f = await videoFixture()
    f.readKey.mockResolvedValue(undefined)
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'failed', charge: 'not-charged', customerMessage: expect.stringContaining('没有提交，也没有扣费') }])
    expect(f.sent).toEqual([])
  })

  it('needs the key that is already on this computer and never asks for a new one', async () => {
    const f = await videoFixture()
    f.readKey.mockResolvedValue(undefined).mockResolvedValueOnce('sk-unit-test')
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([{ status: 'unconfirmed' }])
    expect(opened.events.flatMap((event) => event.type === 'turn-changed' ? [event.turn.outputs[0].customerMessage] : []).at(-1)).toContain('密钥')
    expect(f.asked).toEqual({ polls: 0, downloads: 0 })
  })

  it('keeps a verified video when the only dedicated image group fails', async () => {
    const f = await videoFixture()
    const { service } = f.open()
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => {
      if (group === '画图') throw new Error('offline')
      return ['gpt-image-2', 'minimax-h3-base']
    })
    const options = dataOf(await service.getGenerationOptions())
    expect(options).toMatchObject({ image: [], imageGroupsIncomplete: true, videoGroupsIncomplete: true })
    expect(options.video[0].models[0].id).toBe('minimax-h3-base')
    expect(options.videoUnavailable).toBeUndefined()
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('keeps a cheaper video usable when another group is unread and never offers the pricier model', async () => {
    const f = await videoFixture()
    const { service, host } = f.open()
    vi.mocked(f.modelSource.listGroups).mockResolvedValue([
      { name: '画图', ratio: 1, image: true }, { name: '视频', ratio: 2 }, { name: '视频便宜', ratio: 0.5 }, { name: '聊天', ratio: 1 },
    ])
    const list = vi.mocked(f.modelSource.listModels)
    list.mockImplementation(async (group) => {
      if (group === '聊天') throw new Error('offline')
      if (group === '画图') return ['gpt-image-2']
      return group === '视频便宜' ? ['minimax-h3-base'] : ['grok-imagine-video']
    })
    const partial = dataOf(await service.getGenerationOptions())
    expect(partial.image[0].models[0].id).toBe('gpt-image-2')
    expect(partial.videoGroupsIncomplete).toBe(true)
    expect(partial.videoUnavailable).toBeUndefined()
    expect(partial.video.flatMap(({ models }) => models.map(({ id }) => id))).toEqual(['minimax-h3-base'])
    expect(await service.generateVideo(f.input({ modelId: 'grok-imagine-video' }))).toMatchObject({ ok: false, error: { code: 'VIDEO_GROUP_UNREAD' } })
    expect(f.relay).not.toHaveBeenCalled()
    dataOf(await service.generateVideo(f.input()))
    await f.idle(host)
    expect(f.sent).toHaveLength(1)
    expect(new Set(f.readKey.mock.calls.map(([, group]) => group))).toEqual(new Set(['视频便宜']))
    expect(list.mock.calls.filter(([name]) => name === '聊天')).toHaveLength(3)
  })

  it('keeps pictures available but does not place a video order through a dearer group after a partial read', async () => {
    const f = await videoFixture()
    const { service } = f.open()
    const list = vi.mocked(f.modelSource.listModels)
    const normal = list.getMockImplementation()!
    list.mockImplementation(async (group) => {
      if (group === '视频便宜') throw new Error('offline')
      return normal(group)
    })
    const options = dataOf(await service.getGenerationOptions())
    expect(options.image[0].models[0].id).toBe('gpt-image-2')
    expect(options).toMatchObject({ video: [], videoGroupsIncomplete: true, videoUnavailable: '有一组没读到，点一下重试。' })
    expect(await service.generateVideo(f.input())).toMatchObject({ ok: false, error: { code: 'VIDEO_GROUP_UNREAD' } })
    expect(f.relay).not.toHaveBeenCalled()
    list.mockImplementation(normal)
    expect(dataOf(await service.getGenerationOptions()).video[0].models[0].id).toBe('minimax-h3-base')
    expect(f.relay).not.toHaveBeenCalled()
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
    const { service: signedIn } = f.open()
    expect(dataOf(await signedIn.getGenerationOptions())).toMatchObject({ video: [], videoUnavailable: '当前账号没有能用的视频模型。' })
    expect(await f.open().service.generateVideo(f.input({ modelId: 'sora-2' }))).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })

    // The picture models are still remembered, the video ones cannot be read.
    // Nothing on that page can be pressed again, so it names the way back in.
    vi.mocked(f.modelSource.listModels).mockRejectedValue(new Error('offline'))
    expect(dataOf(await signedIn.getGenerationOptions())).toMatchObject({ video: [], videoGroupsIncomplete: true, videoUnavailable: '没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。' })
    expect(await signedIn.generateVideo(f.input())).toMatchObject({ ok: false, error: { code: 'READ_FAILED', customerMessage: '没有读到能用的视频模型，请检查网络后再试。' } })
    expect(f.relay).not.toHaveBeenCalled()
  })

  it('says "not read" while the video group cannot be read, and "none" only once every group was', async () => {
    const f = await videoFixture()
    const answers: { video: readonly string[] | Error } = { video: new Error('模型查询失败，服务返回 500') }
    vi.mocked(f.modelSource.listGroups).mockResolvedValue([{ name: '画图', ratio: 1, image: true }, { name: '视频', ratio: 2 }])
    vi.mocked(f.modelSource.listModels).mockImplementation(async (group) => {
      if (group === '画图') return ['gpt-image-2']
      if (answers.video instanceof Error) throw answers.video
      return answers.video
    })
    const { service } = f.open()
    expect(dataOf(await service.getGenerationOptions())).toMatchObject({ video: [], videoGroupsIncomplete: true, videoUnavailable: '没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。' })
    answers.video = ['claude-sonnet-5']
    const empty = dataOf(await service.getGenerationOptions())
    expect(empty).toMatchObject({ video: [], videoUnavailable: '当前账号没有能用的视频模型。' })
    expect(empty.videoGroupsIncomplete).toBeUndefined()
    answers.video = ['minimax-h3-base']
    const options = dataOf(await service.getGenerationOptions())
    expect(options.video.map(({ id }) => id)).toEqual(['minimax'])
    expect(options).not.toHaveProperty('videoUnavailable')
  })

  it.each([
    ['a refused description', 400, '内容未通过安全审核', 'rejected'],
    ['a refused order', 400, '首帧图片数量超出限制', 'failed'],
    ['too many at once', 429, '视频并发已满', 'failed'],
  ])('asks before paying again after %s: nothing goes out until the answer, and then one order', async (_label, code, message, status) => {
    const f = await videoFixture()
    f.answers.submit = () => relayAnswer({ error: { message } }, code)
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [output] = await listed(opened)
    expect(output).toMatchObject({ status, charge: 'unknown' })
    f.answers.submit = () => relayAnswer({ id: task, status: 'queued' })
    // The same after a restart: the page still says that it may have been charged.
    const again = f.open()
    for (const page of [opened, again]) {
      expect(await page.service.generateVideo(f.input({ retryOutputId: output.outputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    }
    expect(f.sent).toHaveLength(1)
    dataOf(await again.service.generateVideo(f.input({ retryOutputId: output.outputId, startNew: true })))
    await f.idle(again.host)
    expect(f.sent).toHaveLength(2)
    expect(await listed(again)).toMatchObject([{ status, charge: 'unknown' }, { status: 'done' }])
  })

  it('does not ask about a refused clip that is proven to have cost nothing, nor about one that never went out', async () => {
    const f = await videoFixture()
    f.answers.submit = () => relayAnswer({ error: { message: '首帧图片数量超出限制' } }, 400)
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [{ outputId }] = await listed(opened)
    await opened.desk.settle(7, { projectId: await opened.desk.standaloneProject(7), requestId: outputId }, { checkedAt: '2026-12-26T00:10:00.000Z', debitQuota: 0, refundQuota: 0 }, { source: 'wallet', micros: 0, ended: true })
    expect(await listed(opened)).toMatchObject([{ status: 'failed', charge: 'not-charged' }])
    f.answers.submit = () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('no such host'), { code: 'ENOTFOUND' }) }) }
    dataOf(await opened.service.generateVideo(f.input({ retryOutputId: outputId })))
    await f.idle(opened.host)
    const unsent = (await listed(opened)).at(-1)!
    expect(unsent).toMatchObject({ status: 'failed', charge: 'not-charged' })
    f.answers.submit = () => relayAnswer({ id: task, status: 'queued' })
    dataOf(await opened.service.generateVideo(f.input({ retryOutputId: unsent.outputId })))
    await f.idle(opened.host)
    expect((await listed(opened)).at(-1)).toMatchObject({ status: 'done' })
  })

  it('calls a clip that is gone from the folder a video, not a picture', async () => {
    const f = await videoFixture()
    const opened = f.open()
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    const [{ assetId }] = dataOf(await opened.service.listAssets({ limit: 9 })).assets
    const picture = dataOf(await opened.service.importPictureBytes({ name: '杯子.png', bytes: await solidPng(4, 4) }))
    const folder = path.join(f.account(), 'assets', 'v1')
    for (const name of fs.readdirSync(folder, { recursive: true, encoding: 'utf8' })) if (/\.(mp4|png)$/.test(name)) fs.rmSync(path.join(folder, name))
    for (const size of ['thumbnail', 'preview'] as const) {
      expect(await opened.service.getAssetImage({ assetId, size })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', customerMessage: '没有找到这段视频，可能已经移走了。' } })
      expect(await opened.service.getAssetImage({ assetId: picture.assetId, size })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', customerMessage: '没有找到这张图片，可能已经移走了。' } })
    }
  })

  it('puts a refusal in words of this page and leaves what was charged as it was', async () => {
    const f = await videoFixture()
    const opened = f.open()
    f.answers.submit = () => relayAnswer({ error: { message: 'ref2va requires media' } }, 422)
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    f.answers.submit = () => relayAnswer({ error: { message: 'Invalid URL (POST /v1/video_generation)' } }, 404)
    dataOf(await opened.service.generateVideo(f.input()))
    await f.idle(opened.host)
    expect(await listed(opened)).toMatchObject([
      { status: 'failed', charge: 'unknown', customerMessage: '这一段没有被接受，请换一下时长、比例或首尾帧再生成。' },
      { status: 'failed', charge: 'unknown', customerMessage: '这个模型现在生成不了视频，请换一个模型，或联系客服。' },
    ])
    expect(f.sent).toHaveLength(2)
  })

  describe('exporting unlisted works', () => {
    async function changeDrive() {
      const f = await videoFixture()
      const { service, host } = f.open()
      dataOf(await service.generateVideo(f.input()))
      await f.idle(host)
      const [{ assetId }] = dataOf(await service.listAssets({ limit: 9 })).assets
      const png = await solidPng(4, 4)
      const picture = dataOf(await service.importPictureBytes({ name: '杯子.png', bytes: png }))
      const unplugged = path.join(f.base, '已断开')
      await replug(f.mediaRoot, unplugged)
      await f.inbox.mediaRoots.replaceLost(7, path.join(f.base, '新素材'))
      expect(dataOf(await service.listAssets({ limit: 9 })).assets).toEqual([])
      return { f, service, assetId, picture, png, reconnect: () => replug(unplugged, f.mediaRoot) }
    }

    it('saves a single playable clip from the reconnected drive as an MP4', async () => {
      const { f, service, assetId, reconnect } = await changeDrive()
      await reconnect()
      expect(dataOf(await service.getAssetImage({ assetId, size: 'preview' })).video).toBeDefined()
      const target = path.join(f.base, '另存.mp4')
      f.dialogs.pickSavePath.mockResolvedValueOnce(target)
      f.dialogs.copyVideo.mockImplementationOnce(copyPickedVideo)
      expect(dataOf(await service.exportPictures({ assetIds: [assetId] }))).toEqual({ saved: 1, failed: 0 })
      expect(f.dialogs.pickSavePath).toHaveBeenCalledExactlyOnceWith('视频.mp4')
      expect(fs.readFileSync(target)).toEqual(film)
    })

    it('adds the clip and picture from the reconnected drive to the chosen folder', async () => {
      const { f, service, assetId, picture, png, reconnect } = await changeDrive()
      await reconnect()
      const folder = path.join(f.base, '项目')
      fs.mkdirSync(folder)
      f.dialogs.pickSaveFolder.mockResolvedValueOnce(folder)
      f.dialogs.addVideo.mockImplementationOnce(addVideoToFolder)
      f.dialogs.addPicture.mockImplementationOnce(addPictureToFolder)
      expect(dataOf(await service.exportPictures({ assetIds: [assetId, picture.assetId] }))).toEqual({ saved: 2, failed: 0 })
      expect(fs.readFileSync(path.join(folder, '视频.mp4'))).toEqual(film)
      expect(fs.readFileSync(path.join(folder, '图片.png'))).toEqual(png)
    })

    it('keeps the missing drive error without trying video or asking where to save', async () => {
      const { f, service, picture } = await changeDrive()
      expect(await service.exportPictures({ assetIds: [picture.assetId] })).toMatchObject({
        ok: false, error: { code: 'PICTURE_ELSEWHERE', customerMessage: '图片在原来的素材文件夹里，接上那块硬盘后再试。' },
      })
      expect(f.dialogs.pickSavePath).not.toHaveBeenCalled()
    })

    it('keeps the original picture error if neither file exists', async () => {
      const f = await videoFixture()
      expect(await f.open().service.exportPictures({ assetIds: [randomUUID()] })).toMatchObject({
        ok: false, error: { code: 'NOT_FOUND', customerMessage: '没有找到这张图片，可能已经移走了。' },
      })
      expect(f.dialogs.pickSavePath).not.toHaveBeenCalled()
    })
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
