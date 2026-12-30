import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as results from '../generation-results'
import type { CanvasOutput } from '../ui-bridge/core/canvas-contract'
import { canvasMessages } from './canvas-failure'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { createCanvasLibrary } from './canvas-library'
import { canvasServiceFixture, dataOf, draw, hold, lastTurn, relayAnswer } from './canvas-service.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

type Fixture = Awaited<ReturnType<typeof canvasServiceFixture>>
type Opened = ReturnType<Fixture['open']>

const answer = async () => relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] })

function fullDisk() {
  return vi.spyOn(results, 'stashGenerationResult').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
}

async function outputs({ service }: Opened): Promise<readonly CanvasOutput[]> {
  return dataOf(await service.listTurns({ place: 'image' })).flatMap((turn) => turn.outputs)
}

/** Someone else signs in, or the same person comes back, the way the 1.0 host does it. */
async function signIn(f: Fixture, { host }: Opened, userId: number): Promise<void> {
  f.login.switching = true
  host.stop()
  host.forget()
  await f.switchAccount(userId)
  f.login.switching = false
  await host.transitionSettled()
  host.resumeSaving()
}

describe('pictures that are paid for and have no folder yet', () => {
  it('stores them by itself once there is room again, without a click and without paying again', async () => {
    const f = await canvasServiceFixture({ saveRetryMs: 5 })
    const opened = f.open()
    const full = fullDisk()
    dataOf(await opened.service.generateImages(draw()))
    await f.idle(opened.host)
    expect(lastTurn(opened.events).outputs[0]).toMatchObject({ status: 'unsaved', customerMessage: '图片已经生成并扣费，还没有存进素材文件夹。能存了会自动存好，先别退出星芒。' })
    const before = full.mock.calls.length
    await f.stored(async () => expect(full.mock.calls.length).toBeGreaterThan(before))
    // Trying again in vain says nothing new to the page.
    expect(opened.events.filter((event) => event.type === 'turn-changed' && event.turn.outputs[0].status === 'unsaved')).toHaveLength(1)
    full.mockRestore()
    await f.seen(() => expect(lastTurn(opened.events).outputs[0]).toMatchObject({ status: 'done', assetId: expect.any(String) }))
    expect(opened.desk.countUnsavedResults()).toBe(0)
    expect(dataOf(await opened.service.listAssets({ limit: 10 })).assets).toHaveLength(1)
    expect(f.relay).toHaveBeenCalledTimes(1)
  })

  it('fetches a download that broke off once more by itself', async () => {
    const f = await canvasServiceFixture({ saveRetryMs: 5 })
    const opened = f.open()
    f.relay.mockResolvedValueOnce(relayAnswer({ data: [{ url: 'https://files.example.test/picture' }] }))
    f.download.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(await solidPng(9, 9))
    dataOf(await opened.service.generateImages(draw()))
    await f.seen(() => expect(lastTurn(opened.events).outputs[0].status).toBe('done'))
    expect(f.download).toHaveBeenCalledTimes(2)
    expect(f.relay).toHaveBeenCalledTimes(1)
  })

  it('stops trying while an account change or an exit is under way', async () => {
    const f = await canvasServiceFixture({ saveRetryMs: 5 })
    const opened = f.open()
    const full = fullDisk()
    dataOf(await opened.service.generateImages(draw()))
    await f.idle(opened.host)
    opened.host.stop()
    const before = full.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 90))
    // The try that was already under way may still reach the disk, however slow it is. No new one starts.
    expect(full.mock.calls.length).toBeLessThanOrEqual(before + 1)
    // The exit was called off.
    full.mockRestore()
    opened.host.resumeSaving()
    await f.seen(() => expect(lastTurn(opened.events).outputs[0].status).toBe('done'))
  })

  it.each(['before', 'after'] as const)('keeps a picture that came %s someone else signed in for its owner only', async (moment) => {
    const f = await canvasServiceFixture({ saveRetryMs: 5 })
    const opened = f.open()
    const full = fullDisk()
    const gate = hold<Response>()
    f.relay.mockImplementationOnce(() => gate.promise)
    dataOf(await opened.service.generateImages(draw()))
    await f.seen(() => expect(f.relay).toHaveBeenCalledTimes(1))
    if (moment === 'before') {
      gate.release(await answer())
      await f.idle(opened.host)
    }
    await signIn(f, opened, 8)
    const before = opened.events.length
    if (moment === 'after') {
      gate.release(await answer())
      await f.idle(opened.host)
    }
    full.mockRestore()
    expect(await outputs(opened)).toEqual([])
    expect(dataOf(await opened.service.listAssets({ limit: 10 })).assets).toEqual([])
    expect(opened.desk.countUnsavedResults(8)).toBe(0)
    expect(opened.desk.countUnsavedResults()).toBe(1)
    expect(opened.events).toHaveLength(before)
    await signIn(f, opened, 7)
    await f.stored(async () => expect(await outputs(opened)).toMatchObject([{ status: 'done', assetId: expect.any(String) }]))
    expect(opened.desk.countUnsavedResults()).toBe(0)
    expect(f.relay).toHaveBeenCalledTimes(1)
  })

  it('puts them into the new folder when the old disk is gone for good', async () => {
    const f = await canvasServiceFixture({ saveRetryMs: 30 })
    const opened = f.open()
    const full = fullDisk()
    const { turnId } = dataOf(await opened.service.generateImages(draw()))
    await f.idle(opened.host)
    opened.host.stop()
    // The try that was already under way still finishes, and no folder is exchanged under it.
    await f.stored(async () => expect(opened.desk.hasActiveRequests()).toBe(false))
    await f.moveDisk(f.mediaRoot, path.join(f.base, '拔走的盘'))
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新盘'))
    full.mockRestore()
    opened.host.resumeSaving()
    await f.stored(async () => expect(await outputs(opened)).toMatchObject([{ status: 'done' }]))
    expect(dataOf(await opened.service.listTurns({ place: 'image' }))).toMatchObject([{ turnId, prompt: '一杯咖啡' }])
    expect(dataOf(await opened.service.listAssets({ limit: 10 })).assets).toHaveLength(1)
    expect(f.relay).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['before the page has read the list', false],
    ['when the earlier round could not be written down in the new folder', true],
  ])('asks before the same product picture is paid for again in a new folder, %s', async (_, listed) => {
    const f = await canvasServiceFixture()
    const { service, host, desk } = f.open()
    const product = async () => dataOf(await service.importPictureBytes({ name: '杯子', bytes: await solidPng(40, 20) })).assetId
    const kit = (productAssetId: string, item: 'main' | 'banner', more = {}) =>
      ({ clientRequestId: randomUUID(), modelId: 'gpt-image-2', productAssetId, items: [item], ...more })
    const cup = await product()
    const full = fullDisk()
    dataOf(await service.generateKit(kit(cup, 'main')))
    await f.idle(host)
    full.mockRestore()
    await f.moveDisk(f.mediaRoot, path.join(f.base, '拔走的盘'))
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新盘'))
    const again = await product()
    const busy = vi.spyOn(desk, 'restore').mockRejectedValue(new Error('busy'))
    if (listed) expect(dataOf(await service.listTurns({ place: 'kit' }))).toEqual([])

    expect(await service.generateKit(kit(again, 'main'))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(f.relay).toHaveBeenCalledTimes(1)

    // Another item of the same product is not held up, and neither is the click that says "make it again".
    dataOf(await service.generateKit(kit(again, 'banner')))
    await f.idle(host)
    dataOf(await service.generateKit(kit(again, 'main', { startNew: true })))
    await f.idle(host)
    expect(f.relay).toHaveBeenCalledTimes(3)
    busy.mockRestore()
  })

  it('keeps a picture of a board in the works of the new folder without making that board there', async () => {
    const f = await canvasServiceFixture({ saveRetryMs: 30 })
    const opened = f.open()
    const { projectId } = dataOf(await opened.service.createProject({ name: '海报' }))
    const full = fullDisk()
    dataOf(await opened.service.generateImages(draw({ projectId })))
    await f.idle(opened.host)
    opened.host.stop()
    // The try that was already under way still finishes, and no folder is exchanged under it.
    await f.stored(async () => expect(opened.desk.hasActiveRequests()).toBe(false))
    await f.moveDisk(f.mediaRoot, path.join(f.base, '拔走的盘'))
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新盘'))
    full.mockRestore()
    opened.host.resumeSaving()
    await f.stored(async () => expect(dataOf(await opened.service.listAssets({ limit: 10 })).assets).toHaveLength(1))
    expect(opened.desk.countUnsavedResults()).toBe(0)
    expect(dataOf(await opened.service.listProjects())).toEqual([])
    expect(f.relay).toHaveBeenCalledTimes(1)
  })

  it('waits for the disk that was unplugged and stores them as soon as it is back', async () => {
    const f = await canvasServiceFixture({ saveRetryMs: 5 })
    const opened = f.open()
    const gate = hold<Response>()
    f.relay.mockImplementationOnce(() => gate.promise)
    dataOf(await opened.service.generateImages(draw()))
    await f.seen(() => expect(f.relay).toHaveBeenCalledTimes(1))
    const away = path.join(f.base, '拔走的盘')
    await f.moveDisk(f.mediaRoot, away)
    gate.release(await answer())
    await f.idle(opened.host)
    expect(opened.desk.countUnsavedResults()).toBe(1)
    await f.moveDisk(away, f.mediaRoot)
    await f.seen(() => expect(lastTurn(opened.events).outputs[0]).toMatchObject({ status: 'done', assetId: expect.any(String) }))
    expect(f.relay).toHaveBeenCalledTimes(1)
  })
})

describe('works whose files stayed on the disk that was replaced', () => {
  it('opens them again as soon as that disk is connected, and says which disk is missing until then', async () => {
    const f = await canvasServiceFixture()
    const opened = f.open()
    dataOf(await opened.service.generateImages(draw()))
    await f.idle(opened.host)
    const { assetId } = dataOf(await opened.service.listAssets({ limit: 10 })).assets[0]
    const away = path.join(f.base, '拔走的盘')
    await f.moveDisk(f.mediaRoot, away)
    await f.inbox.mediaRoots.replaceLost(f.state.userId, path.join(f.base, '新盘'))
    const crop = () => opened.service.cropPicture({ assetId, box: { x: 0, y: 0, width: 4, height: 4 } })
    expect(await crop()).toMatchObject({ ok: false, error: { customerMessage: canvasMessages.pictureElsewhere } })
    await f.moveDisk(away, f.mediaRoot)
    // Signing in notes the works of that disk in the new catalogue and copies no file.
    await signIn(f, opened, 7)
    const row = path.join(f.base, '新盘', 'xm-account', 'user-7', 'objects', 'v1', assetId.slice(0, 2), assetId + '.json')
    expect(JSON.parse(fs.readFileSync(row, 'utf8'))).toMatchObject({ objectId: assetId, source: { rootId: expect.any(String) } })
    const picture = await createCanvasLibrary({ now: f.now }).read(f.folder(), assetId)
    expect(picture.bytes.equals(await solidPng(8, 8))).toBe(true)
  })
})
