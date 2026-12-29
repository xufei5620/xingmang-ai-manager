import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GenerationNotSubmitted } from '../generation-desk'
import * as results from '../generation-results'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import type { CanvasBoardDocument, CanvasGenerateImagesInput, CanvasGenerateKitInput, CanvasTurn } from '../ui-bridge/core/canvas-contract'
import { isCanvasBoardDocument } from './canvas-document'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { encodePng } from './canvas-pixels'
import { buildPictureFileName } from './canvas-service'
import { canvasServiceFixture, dataOf, hold, relayAnswer } from './canvas-service.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const missing = randomUUID()

function draw(extra: Partial<CanvasGenerateImagesInput> = {}): CanvasGenerateImagesInput {
  return { clientRequestId: randomUUID(), prompt: '一杯咖啡', modelId: 'gpt-image-2', ratio: '1:1', count: 1, referenceAssetIds: [], ...extra }
}

function lastTurn(events: readonly { readonly type: string }[]): CanvasTurn {
  const found = events.filter((event): event is { readonly type: 'turn-changed'; readonly turn: CanvasTurn } => event.type === 'turn-changed').at(-1)
  if (!found) throw new Error('no turn event')
  return found.turn
}

async function boardWithRefusedPicture(siteId: 'solov' | 'solov-api', count: 1 | 2 = 1) {
  const fixture = await canvasServiceFixture({ siteId })
  const { service, host, events } = fixture.open()
  const { projectId, revision } = dataOf(await service.createProject({}))
  fixture.readSpace.mockResolvedValue({ availableBytes: 1024, totalBytes: 1024 ** 4, measuredPath: fixture.userData, deviceId: null })
  dataOf(await service.generateImages(draw({ projectId, count })))
  await fixture.idle(host)
  fixture.readSpace.mockReset()
  const [original, sibling] = lastTurn(events).outputs
  expect(original).toMatchObject({ status: 'failed', charge: 'not-charged' })
  expect(fixture.relay).not.toHaveBeenCalled()
  const retry = draw({ projectId, retryOutputId: original.outputId })
  const pendingTurns = [{ turnId: retry.clientRequestId, retryOutputId: original.outputId }]
  const document = { nodes: [], edges: [], pendingTurns }
  dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
  const file = path.join(fixture.account(), 'projects', 'v1', projectId, 'turns.json')
  return { fixture, projectId, retry, document, file, original, sibling }
}

describe('canvas service: generating pictures', () => {
  it('registers first, sends once per picture and stores the result with the asset list', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const input = draw({ count: 2 })
    const turn = dataOf(await service.generateImages(input))
    expect(turn).toMatchObject({ turnId: input.clientRequestId, place: 'image', prompt: '一杯咖啡', ratio: '1:1', modelId: 'gpt-image-2' })
    expect(turn.outputs).toHaveLength(2)
    await fixture.idle(host)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
    const shown = lastTurn(events)
    expect(shown.outputs.map(({ status }) => status)).toEqual(['done', 'done'])
    const { assets } = dataOf(await service.listAssets({ limit: 20 }))
    expect(assets).toHaveLength(2)
    expect(assets[0]).toMatchObject({ kind: 'image', origin: 'generated', title: '一杯咖啡', width: 8, height: 8 })
    expect(assets.map(({ assetId }) => assetId).sort()).toEqual(shown.outputs.map(({ assetId }) => assetId!).sort())
    expect(events.some(({ type }) => type === 'assets-changed')).toBe(true)
    expect(fixture.limiter.acquire).not.toHaveBeenCalled()
  })

  it('waits for registration on the same board before reporting a missing ticket to a reopened window', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const { projectId } = dataOf(await service.createProject({}))
    const other = dataOf(await service.createProject({}))
    const started = hold<void>()
    const resume = hold<string[]>()
    vi.mocked(fixture.modelSource.listModels).mockImplementationOnce(() => {
      started.release()
      return resume.promise
    })
    const input = draw({ projectId })
    const sending = service.generateImages(input)
    await started.promise
    const reading = service.listTurns({ place: 'board', projectId })
    expect(dataOf(await service.listTurns({ place: 'board', projectId: other.projectId }))).toEqual([])
    resume.release([input.modelId])
    dataOf(await sending)
    await fixture.idle(host)
    expect(dataOf(await reading).map(({ turnId }) => turnId)).toEqual([input.clientRequestId])
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it.each(['solov', 'solov-api'] as const)('keeps a finished picture in the library after its node is removed with newer backups on %s', async (siteId) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host, events } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({}))
    const directory = path.join(fixture.account(), 'projects', 'v1')
    const library = path.join(directory, 'library.json')
    const turns = path.join(directory, projectId, 'turns.json')
    const newer = '{"version":10,"text":"保留原件"}'
    fs.writeFileSync(library, '{"version":1,"assets":[]}')
    fs.writeFileSync(turns, '{"version":1,"turns":[]}')
    const files = siteId === 'solov' ? [library] : [library, turns]
    for (const file of files) fs.writeFileSync(file + '.bak', newer)
    const answer = hold<Response>()
    fixture.relay.mockReturnValueOnce(answer.promise)
    const input = draw({ projectId })
    const turn = dataOf(await service.generateImages(input))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    const running: CanvasBoardDocument = {
      nodes: [{ id: 'a', kind: 'image', title: '图', x: 0, y: 0, width: 80, height: 80, state: 'running', operationId: turn.outputs[0].outputId }], edges: [],
    }
    const saved = dataOf(await service.saveProject({ projectId, baseRevision: revision, document: running }))
    dataOf(await service.saveProject({ projectId, baseRevision: saved.revision, document: { nodes: [], edges: [] } }))
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)

    const output = lastTurn(events).outputs[0]
    expect(output).toMatchObject({ status: 'done', assetId: expect.any(String) })
    const reopened = fixture.open().service
    expect(dataOf(await reopened.openProject({ projectId })).document.nodes).toEqual([])
    const list = async () => dataOf(await reopened.listAssets({ limit: 20 })).assets.map(({ assetId }) => assetId)
    expect(await list()).toEqual([output.assetId])
    expect(dataOf(await reopened.listTurns({ place: 'board', projectId }))[0].outputs[0]).toMatchObject({ assetId: output.assetId })
    expect(await list()).toEqual([output.assetId])
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    for (const file of files) {
      const names = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file) + '.newer-'))
      expect(names).toHaveLength(1)
      expect(fs.readFileSync(path.join(path.dirname(file), names[0]), 'utf8')).toBe(newer)
    }
  })

  it.each(['solov', 'solov-api'] as const)('offers the original after node removal even when the library backup cannot be read on %s', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const { service, host, events } = f.open()
    const { projectId, revision } = dataOf(await service.createProject({}))
    const file = path.join(f.account(), 'projects', 'v1', 'library.json')
    const previous = '{"version":1,"assets":[]}'
    if (siteId === 'solov') fs.writeFileSync(file, previous)
    fs.writeFileSync(file + '.bak', previous)
    const answer = hold<Response>()
    f.relay.mockReturnValueOnce(answer.promise)
    const { outputs: [{ outputId }] } = dataOf(await service.generateImages(draw({ projectId })))
    await f.seen(() => expect(f.relay).toHaveBeenCalledOnce())
    const picture = { id: 'one', kind: 'image', title: '图', x: 0, y: 0, width: 80, height: 80, state: 'running', operationId: outputId } as const
    const saved = dataOf(await service.saveProject({ projectId, baseRevision: revision, document: { nodes: [picture], edges: [] } }))
    dataOf(await service.saveProject({ projectId, baseRevision: saved.revision, document: { nodes: [], edges: [] } }))
    const open = fs.promises.open.bind(fs.promises)
    const lock = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (args[0] === file + '.bak') throw Object.assign(new Error('private system details'), { code: 'EACCES' })
      return open(...args)
    })
    const bytes = await solidPng(8, 8)
    answer.release(relayAnswer({ data: [{ b64_json: bytes.toString('base64') }] }))
    await f.idle(host)
    const output = lastTurn(events).outputs[0]
    expect(output).toMatchObject({ status: 'done', assetId: expect.any(String), customerMessage: expect.stringMatching(/已生成.*我的素材.*保存图片/) })
    expect(output.customerMessage).not.toContain('private')
    f.dialogs.pickSavePath.mockResolvedValueOnce('saved.png')
    expect(dataOf(await service.exportPictures({ assetIds: [output.assetId!] })).saved).toBe(1)
    expect(f.dialogs.writePicture).toHaveBeenCalledWith('saved.png', bytes)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(previous)
    lock.mockRestore()
    const again = f.open()
    await Promise.all(Array.from({ length: 4 }, () => again.service.listTurns({ place: 'board', projectId }).then(dataOf)))
    expect(dataOf(await again.service.listAssets({ limit: 20 })).assets).toMatchObject([{ assetId: output.assetId }])
    expect(f.relay).toHaveBeenCalledTimes(1)
  })

  it.each(['ready', 'missing'])('offers the saved picture with a locked backup and a %s library, then registers it once after recovery', async (primary) => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const { projectId } = dataOf(await service.createProject({}))
    const file = path.join(fixture.account(), 'projects', 'v1', 'library.json')
    const newer = '{"version":10}'
    if (primary === 'ready') fs.writeFileSync(file, '{"version":1,"assets":[]}')
    fs.writeFileSync(file + '.bak', newer)
    const move = fs.renameSync
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (source === file + '.bak') throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      move(source, target)
    })
    dataOf(await service.generateImages(draw({ projectId })))
    await fixture.idle(host)
    const output = lastTurn(events).outputs[0]
    expect(output).toMatchObject({ status: 'done', assetId: expect.any(String), customerMessage: expect.stringMatching(/已生成.*我的素材.*占用/) })
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(newer)
    const list = await service.listAssets({ limit: 20 })
    if (primary === 'ready') expect(dataOf(list).assets).toEqual([])
    else expect(list).toMatchObject({ ok: false, error: { code: 'NEWER_VERSION' } })
    fixture.dialogs.pickSavePath.mockResolvedValueOnce('saved.png')
    expect(dataOf(await service.exportPictures({ assetIds: [output.assetId!] })).saved).toBe(1)
    expect(fixture.dialogs.writePicture).toHaveBeenCalledOnce()
    rename.mockRestore()
    const reopened = fixture.open().service
    for (let read = 0; read < 2; read++) {
      const [turn] = dataOf(await reopened.listTurns({ place: 'board', projectId }))
      expect(turn.outputs[0].customerMessage).toBeUndefined()
      expect(dataOf(await reopened.listAssets({ limit: 20 })).assets.map(({ assetId }) => assetId)).toEqual([output.assetId])
    }
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['solov', 'board'], ['solov-api', 'board'], ['solov', 'image'], ['solov-api', 'image'],
  ] as const)('checks the ledger before using the only newer history backup on %s in %s', async (siteId, place) => {
    const f = await canvasServiceFixture({ siteId })
    const first = f.open()
    const projectId = place === 'board' ? dataOf(await first.service.createProject({})).projectId : undefined
    const file = path.join(f.account(), 'projects', 'v1', projectId ?? '', projectId ? 'turns.json' : 'turns-image.json')
    const input = draw({ projectId })
    const { outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await f.idle(first.host)
    const { assetId } = lastTurn(first.events).outputs[0]
    const newer = fs.readFileSync(file + '.bak', 'utf8').replace('"version":1', '"version":2')
    if (place === 'board') fs.writeFileSync(file, '{')
    else fs.unlinkSync(file)
    const again = f.open()
    // 旧单在账本里，但备份没有这一笔、操作编号不符或归属不符时，即使点重做也不重发。
    for (const uncertain of ['{"version":2,"turns":[]}', newer.replace(`"operationId":"${outputId}"`, `"operationId":"${randomUUID()}"`),
      newer.replace(`"place":"${place}"`, '"place":"edit"')]) {
      fs.writeFileSync(file + '.bak', uncertain)
      expect(await again.service.generateImages({ ...input, startNew: true })).toMatchObject({ ok: false })
      expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(uncertain)
    }
    expect(f.relay).toHaveBeenCalledOnce()
    fs.writeFileSync(file + '.bak', newer)
    const restored = dataOf(await again.service.generateImages(input))
    expect(restored.outputs).toMatchObject([{ outputId, assetId, status: 'done' }])
    expect(f.relay).toHaveBeenCalledOnce()
    const kept = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file) + '.newer-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), kept[0]), 'utf8')).toBe(newer)
    dataOf(await again.service.generateImages(draw({ projectId })))
    await f.idle(again.host)
    expect(f.relay).toHaveBeenCalledTimes(2)
    expect(dataOf(await again.service.listTurns({ place, projectId }))).toHaveLength(2)
  })

  it.each([
    ['solov', 'board'], ['solov-api', 'board'], ['solov', 'image'], ['solov-api', 'image'],
  ] as const)('requires confirmation across restarts for an unmatched click in a newer backup on %s in %s', async (siteId, place) => {
    const f = await canvasServiceFixture({ siteId })
    const first = f.open()
    const projectId = place === 'board' ? dataOf(await first.service.createProject({})).projectId : undefined
    const input = draw({ projectId })
    const { turnId, outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await f.idle(first.host)
    const { assetId } = lastTurn(first.events).outputs[0]
    const file = path.join(f.account(), 'projects', 'v1', projectId ?? '', projectId ? 'turns.json' : 'turns-image.json')
    const changed = (turnId[0] === '1' ? '0' : '1') + turnId.slice(1)
    const newer = fs.readFileSync(file + '.bak', 'utf8').replace('"version":1', '"version":2').replace(turnId, changed)
    fs.writeFileSync(file + '.bak', newer)
    if (projectId) fs.writeFileSync(file, '{')
    else fs.unlinkSync(file)

    for (let attempt = 0; attempt < 2; attempt++) {
      const again = f.open()
      const replay = await again.service.generateImages(input)
      await f.idle(again.host)
      expect(f.relay).toHaveBeenCalledOnce()
      expect(replay).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
      expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(newer)
      expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null).toBe(projectId ? '{' : null)
    }

    const page = f.open()
    const confirmed = draw({ projectId, startNew: true })
    dataOf(await page.service.generateImages(confirmed))
    await f.idle(page.host)
    dataOf(await page.service.generateImages(confirmed))
    expect(f.relay).toHaveBeenCalledTimes(2)
    expect(dataOf(await page.service.listTurns({ place, projectId }))).toMatchObject([
      { turnId: changed, outputs: [{ outputId, assetId, status: 'done' }] }, { turnId: confirmed.clientRequestId },
    ])
  })

  it('does not use one matching click to confirm other clicks in the same newer backup', async () => {
    const f = await canvasServiceFixture()
    const first = f.open()
    const [known, uncertain] = [draw(), draw()]
    for (const input of [known, uncertain]) {
      dataOf(await first.service.generateImages(input))
      await f.idle(first.host)
    }
    const file = path.join(f.account(), 'projects', 'v1', 'turns-image.json')
    const newer = fs.readFileSync(file, 'utf8').replace('"version":1', '"version":2').replace(uncertain.clientRequestId, randomUUID())
    fs.writeFileSync(file + '.bak', newer)
    fs.unlinkSync(file)

    const again = f.open()
    expect(dataOf(await again.service.generateImages(known))).toMatchObject({ turnId: known.clientRequestId, outputs: [{ status: 'done' }] })
    const replay = await again.service.generateImages(uncertain)
    await f.idle(again.host)
    expect(f.relay).toHaveBeenCalledTimes(2)
    expect(replay).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(newer)
  })

  it.each(['solov', 'solov-api'] as const)('only starts with an empty newer backup after ruling out old charges on %s', async (siteId) => {
    const f = await canvasServiceFixture({ siteId })
    const page = f.open()
    const { projectId } = dataOf(await page.service.createProject({}))
    const file = path.join(f.account(), 'projects', 'v1', projectId, 'turns.json')
    const newer = '{"version":10,"turns":[]}'
    const input = draw({ projectId })
    fs.writeFileSync(file + '.bak', newer)
    const list = vi.spyOn(page.desk, 'list').mockResolvedValueOnce({ requests: [], damaged: 1 })
    expect(await page.service.generateImages(input)).toMatchObject({ ok: false })
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(newer)
    expect(f.relay).not.toHaveBeenCalled()
    const changed = '{"version":11,"turns":[]}'
    list.mockImplementationOnce(async () => {
      fs.writeFileSync(file + '.bak', changed)
      return { requests: [], damaged: 0 }
    })
    expect(await page.service.generateImages(input)).toMatchObject({ ok: false, error: { code: 'DAMAGED' } })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(changed)
    expect(f.relay).not.toHaveBeenCalled()
    list.mockRestore()
    dataOf(await page.service.generateImages(input))
    await f.idle(page.host)
    expect(f.relay).toHaveBeenCalledOnce()
    fs.writeFileSync(file, newer)
    expect(await page.service.generateImages(draw({ projectId }))).toMatchObject({ ok: false, error: { code: 'NEWER_VERSION' } })
    expect(fs.readFileSync(file, 'utf8')).toBe(newer)
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it.each(['solov', 'solov-api'] as const)('recovers the exact paid retry after losing the main board history on %s', async (siteId) => {
    const { fixture, projectId, retry, file } = await boardWithRefusedPicture(siteId)
    const { service, host } = fixture.open()
    const answer = hold<Response>()
    fixture.relay.mockReturnValueOnce(answer.promise)
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(retry))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledOnce())
    if (siteId === 'solov') fs.writeFileSync(file, '{')
    else fs.unlinkSync(file)
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)

    const again = fixture.open()
    const { requests } = await again.desk.list(fixture.state.userId, projectId)
    expect(requests).toMatchObject([{ requestId: outputId, phase: 'saved' }])
    const assetId = requests[0].assets[0].objectId
    const listed = dataOf(await again.service.listTurns({ place: 'board', projectId }))
    expect(listed.find((turn) => turn.turnId === turnId)?.outputs).toEqual([{ outputId, status: 'done', assetId }])
    expect(dataOf(await again.service.generateImages(retry)).outputs).toEqual([{ outputId, status: 'done', assetId }])
    expect(dataOf(await again.service.listAssets({ limit: 20 })).assets.map((asset) => asset.assetId)).toEqual([assetId])
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('does not use a stale board backup as proof that a retry was refused', async () => {
    const { fixture, projectId, original, file } = await boardWithRefusedPicture('solov')
    fs.copyFileSync(file, file + '.bak')
    fs.writeFileSync(file, '{')
    const { service } = fixture.open()
    const listed = dataOf(await service.listTurns({ place: 'board', projectId }))
    expect(listed).toMatchObject([{ historyIncomplete: true, outputs: [{ outputId: original.outputId }] }])
    expect(fixture.relay).not.toHaveBeenCalled()
  })

  it('still reports an unknown charge when querying a retry from backup without its request record', async () => {
    const { fixture, projectId, retry, file } = await boardWithRefusedPicture('solov-api')
    const { service, host } = fixture.open()
    fixture.relay.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(retry))
    await fixture.idle(host)
    fs.writeFileSync(file, '{')
    const again = fixture.open()
    vi.spyOn(again.desk, 'list').mockResolvedValue({ requests: [], damaged: 0 })
    vi.spyOn(again.desk, 'recover').mockRejectedValue(new Error('missing'))
    const listed = dataOf(await again.service.listTurns({ place: 'board', projectId }))
    expect(listed.at(-1)).toMatchObject({ turnId, outputs: [{ outputId, status: 'unconfirmed' }] })
    const checked = dataOf(await again.service.checkOutput({ projectId, turnId, outputId }))
    expect(checked.outputs).toMatchObject([{ outputId, status: 'unconfirmed' }])
    expect(checked.outputs[0].charge).toBeUndefined()
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('does not forget a gap after another save or assign a different attempt to a missing ticket', async () => {
    const { fixture, projectId, retry, original, file } = await boardWithRefusedPicture('solov')
    const old = fs.readFileSync(file)
    const { service, host } = fixture.open()
    dataOf(await service.generateImages({ ...retry, clientRequestId: randomUUID() }))
    await fixture.idle(host)
    // 旧版本只留下了第一次未发出的格子，同一格的另一笔并不能证明待查编号对应哪一张图。
    fs.writeFileSync(file + '.bak', old)
    fs.writeFileSync(file, '{')
    expect(await service.generateImages(draw({ projectId, prompt: '另一张图' }))).toMatchObject({ ok: false, error: { code: 'DAMAGED' } })
    expect(fixture.relay).toHaveBeenCalledOnce()
    // 旧版已经把备份写回正本的情况仍需识别。新版不能靠继续发送来修复损坏的正本。
    fs.writeFileSync(file, old)
    dataOf(await service.generateImages(draw({ projectId, prompt: '另一张图' })))
    await fixture.idle(host)
    const again = fixture.open().service
    const listed = dataOf(await again.listTurns({ place: 'board', projectId }))
    expect(listed.some((turn) => turn.turnId === retry.clientRequestId)).toBe(false)
    expect(listed[0]).toMatchObject({ historyIncomplete: true, outputs: [{ outputId: original.outputId }] })
    expect(listed[1]).not.toHaveProperty('historyIncomplete')
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it.each(['solov', 'solov-api'] as const)('does not mistake a paid retry on a copy for a missing retry on the source board on %s', async (siteId) => {
    const { fixture, projectId, retry, original, sibling } = await boardWithRefusedPicture(siteId, 2)
    const { service, host } = fixture.open()
    const copy = dataOf(await service.createProject({ turnsFrom: projectId }))
    const paid = dataOf(await service.generateImages({ ...retry, projectId: copy.projectId, clientRequestId: randomUUID() }))
    await fixture.idle(host)
    const { revision } = dataOf(await service.openProject({ projectId }))
    const document = { nodes: [], edges: [], pendingTurns: [{ turnId: randomUUID(), retryOutputId: sibling.outputId }] }
    const saved = dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
    const right = dataOf(await fixture.open().service.listTurns({ place: 'board', projectId }))[0]
    expect(right.historyIncomplete).toEqual([original.outputId])
    expect(right.outputs[1]).toMatchObject({ outputId: sibling.outputId, status: 'failed', charge: 'not-charged' })
    const left = dataOf(await service.saveProject({
      projectId, baseRevision: saved.revision,
      document: { ...document, pendingTurns: [{ turnId: retry.clientRequestId, retryOutputId: original.outputId }] },
    }))
    const again = fixture.open()
    const source = dataOf(await again.service.listTurns({ place: 'board', projectId }))
    expect(source).toHaveLength(1)
    expect(source[0].outputs).toMatchObject([original, { outputId: sibling.outputId, charge: 'not-charged' }])
    expect(source[0].historyIncomplete).toBeUndefined()
    const listed = dataOf(await again.service.listTurns({ place: 'board', projectId: copy.projectId }))
    expect(listed[1]).toMatchObject({ turnId: paid.turnId, outputs: [{ status: 'done', assetId: expect.any(String) }] })
    // 另一张画布上恰好就是待查的点击，不能拿它当成「本次没受理」的证据。
    dataOf(await service.saveProject({
      projectId, baseRevision: left.revision,
      document: { ...document, pendingTurns: [{ turnId: paid.turnId, retryOutputId: original.outputId }] },
    }))
    const [ambiguous] = dataOf(await fixture.open().service.listTurns({ place: 'board', projectId }))
    expect(ambiguous.historyIncomplete).toEqual([original.outputId])
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('keeps an unattributed retry on the left from blocking the right picture of the same batch', async () => {
    const { fixture, projectId, retry, original, sibling, file } = await boardWithRefusedPicture('solov', 2)
    const old = fs.readFileSync(file)
    const { service, host } = fixture.open()
    dataOf(await service.generateImages({ ...retry, clientRequestId: randomUUID() }))
    await fixture.idle(host)
    fs.writeFileSync(file, old)
    fs.writeFileSync(file + '.bak', old)
    // 核对副本时，别的画布读不了也不能挡住本页已有的结果。
    const other = dataOf(await service.createProject({}))
    fs.mkdirSync(path.join(fixture.account(), 'projects', 'v1', other.projectId, 'turns.json'))
    const [turn] = dataOf(await fixture.open().service.listTurns({ place: 'board', projectId }))
    expect(turn.outputs[1]).toMatchObject({ outputId: sibling.outputId, status: 'failed', charge: 'not-charged' })
    expect(turn.historyIncomplete).toEqual([original.outputId])
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it.each([
    ['solov', 400, 'moderation_blocked'], ['solov-api', 429, 'rate_limit'],
  ] as const)('keeps a %s retry queryable on the original and an older copy when its %i request record is damaged', async (siteId, status, code) => {
    const { fixture, projectId, retry, document } = await boardWithRefusedPicture(siteId)
    const { service, host, events } = fixture.open()
    const copy = dataOf(await service.createProject({ turnsFrom: projectId }))
    dataOf(await service.saveProject({ projectId: copy.projectId, baseRevision: copy.revision, document }))
    fixture.relay.mockResolvedValueOnce(relayAnswer({ error: { message: '服务暂时不可用', code } }, status))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(retry))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0].charge).toBe('unknown')
    const request = path.join(fixture.account(), 'requests', 'v1', projectId, outputId.slice(0, 2), outputId + '.json')
    const saved = fs.readFileSync(request)
    fs.writeFileSync(request, '{')
    for (const id of [projectId, copy.projectId]) {
      const again = fixture.open()
      const listed = dataOf(await again.service.listTurns({ place: 'board', projectId: id }))
      expect(listed.at(-1)).toMatchObject({ turnId, outputs: [{ outputId, status: 'unconfirmed' }] })
      expect(listed.at(-1)?.outputs[0].charge).toBeUndefined()
      const checked = dataOf(await again.service.checkOutput({ projectId: id, turnId, outputId }))
      expect(checked.outputs[0]).toMatchObject({ outputId, status: 'unconfirmed' })
      expect(checked.outputs[0].charge).toBeUndefined()
    }
    fs.unlinkSync(request)
    const missing = dataOf(await fixture.open().service.listTurns({ place: 'board', projectId: copy.projectId }))
    expect(missing.at(-1)?.outputs[0]).toMatchObject({ outputId, status: 'unconfirmed' })
    expect(missing.at(-1)?.outputs[0].charge).toBeUndefined()
    fs.writeFileSync(request, saved)
    const recovered = dataOf(await fixture.open().service.listTurns({ place: 'board', projectId: copy.projectId }))
    expect(recovered.at(-1)?.outputs[0]).toMatchObject({ outputId, charge: 'unknown' })
    const debitQuota = status === 400 ? 0 : 12
    fs.writeFileSync(request, JSON.stringify({
      ...JSON.parse(saved.toString('utf8')), phase: debitQuota ? 'failed_refunded_zero' : 'failed_confirmed_zero',
      settlement: { debitQuota, refundQuota: debitQuota, checkedAt: new Date(fixture.now()).toISOString() },
    }))
    const verified = dataOf(await fixture.open().service.listTurns({ place: 'board', projectId: copy.projectId }))
    expect(verified.at(-1)?.outputs[0]).toMatchObject({ outputId, charge: 'not-charged' })
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('recovers only the referenced retry from the original for a previously saved copy', async () => {
    const { fixture, projectId: from, retry, document } = await boardWithRefusedPicture('solov')
    const { service, host } = fixture.open()
    const { projectId, revision } = dataOf(await service.createProject({ turnsFrom: from }))
    dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(retry))
    await fixture.idle(host)
    dataOf(await service.generateImages(draw({ projectId: from, prompt: '只属于原画布' })))
    await fixture.idle(host)
    const again = fixture.open().service
    const source = dataOf(await again.listTurns({ place: 'board', projectId: from }))
    const copy = dataOf(await again.listTurns({ place: 'board', projectId }))
    expect(copy.map((turn) => turn.turnId)).toEqual([source[0].turnId, turnId])
    expect(copy[1]).toEqual({ ...source[1], projectId })
    const reopened = fixture.open().service
    expect(dataOf(await reopened.checkOutput({ projectId, turnId, outputId })).outputs).toEqual(source[1].outputs)
    expect(fixture.relay).toHaveBeenCalledTimes(2)
  })

  it('carries the pending retry into a copy made while the source is still registering it', async () => {
    const { fixture, projectId: from, retry, document } = await boardWithRefusedPicture('solov-api')
    const { service, host } = fixture.open()
    const started = hold<void>()
    const resume = hold<string[]>()
    vi.mocked(fixture.modelSource.listModels).mockImplementationOnce(() => {
      started.release()
      return resume.promise
    })
    const sending = service.generateImages(retry)
    await started.promise
    const copying = service.createProject({ turnsFrom: from })
    const independent = dataOf(await service.createProject({ name: '无关的画布' }))
    expect(dataOf(await service.listTurns({ place: 'board', projectId: independent.projectId }))).toEqual([])
    resume.release([retry.modelId])
    const { projectId, revision } = dataOf(await copying)
    dataOf(await service.saveProject({ projectId, baseRevision: revision, document }))
    const { turnId, outputs: [{ outputId }] } = dataOf(await sending)
    await fixture.idle(host)
    const again = fixture.open().service
    const source = dataOf(await again.listTurns({ place: 'board', projectId: from }))
    const copy = dataOf(await again.listTurns({ place: 'board', projectId }))
    const made = source.find((turn) => turn.turnId === turnId)!
    expect(made.outputs).toMatchObject([{ outputId, status: 'done', assetId: expect.any(String) }])
    expect(copy.find((turn) => turn.turnId === turnId)).toEqual({ ...made, projectId })
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it.each([
    ['solov', 'returning'], ['solov-api', 'returning'], ['solov', 'current'], ['solov-api', 'current'],
  ] as const)('keeps a paid picture with damaged prompt bytes on %s when merging the %s disk', async (siteId, side) => {
    const f = await canvasServiceFixture({ siteId })
    const another = path.join(f.base, '新盘')
    const unplugged = path.join(f.base, '断开')
    const prompt = '甲'.repeat(4000) + '图' + '乙'.repeat(3997) + '\ufffd尾'
    const input = draw({ prompt })
    async function generate(root: string, damage: boolean) {
      const page = f.open()
      dataOf(await page.service.generateImages(damage ? input : draw()))
      await f.idle(page.host)
      const turn = lastTurn(page.events)
      if (damage) {
        const file = path.join(f.account(root), 'projects', 'v1', 'turns-image.json')
        const bytes = fs.readFileSync(file)
        const at = bytes.indexOf(prompt)
        expect(at).toBeGreaterThan(0)
        bytes[at + Buffer.byteLength(prompt.slice(0, 4000))] ^= 0x80
        fs.writeFileSync(file, bytes)
        fs.writeFileSync(file + '.bak', '{"version":1,"turns":[]}')
        expect(dataOf(await page.service.listTurns({ place: 'image' }))).toMatchObject([{ turnId: input.clientRequestId }])
      }
      return turn
    }
    const old = await generate(f.mediaRoot, side === 'returning')
    await fs.promises.rename(f.mediaRoot, unplugged)
    await f.inbox.mediaRoots.replaceLost(f.state.userId, another)
    await f.switchAccount()
    const recent = await generate(another, side === 'current')
    await fs.promises.rename(unplugged, f.mediaRoot)
    await f.switchAccount()
    await f.inbox.mediaRoots.move(f.state.userId, f.mediaRoot)

    const page = f.open()
    const replay = await page.service.generateImages(input)
    await f.idle(page.host)
    expect(f.relay).toHaveBeenCalledTimes(2)
    const original = side === 'returning' ? old : recent
    expect(dataOf(replay)).toMatchObject({
      turnId: original.turnId, outputs: original.outputs, prompt: prompt.replace('图', '\ufffd'),
    })
    expect(dataOf(await page.service.listTurns({ place: 'image' }))).toHaveLength(2)
    expect(dataOf(await page.service.listAssets({ limit: 10 })).assets).toHaveLength(2)
  })

  it.each([
    ['solov', 'returning'], ['solov-api', 'returning'], ['solov', 'current'], ['solov-api', 'current'],
    ['solov', 'intact'], ['solov-api', 'intact'],
  ] as const)('checks both click ids before merging the %s picture histories (%s)', async (siteId, conflict) => {
    const f = await canvasServiceFixture({ siteId })
    const another = path.join(f.base, '新盘')
    const unplugged = path.join(f.base, '断开')
    const file = (root: string) => path.join(f.account(root), 'projects', 'v1', 'turns-image.json')
    async function generate(root: string, change: boolean) {
      const page = f.open()
      const input = draw()
      const { turnId, outputs: [{ outputId }] } = dataOf(await page.service.generateImages(input))
      await f.idle(page.host)
      const { assetId } = lastTurn(page.events).outputs[0]
      expect(assetId).toEqual(expect.any(String))
      const backup = fs.readFileSync(file(root) + '.bak', 'utf8')
      const changed = randomUUID()
      if (change) fs.writeFileSync(file(root), fs.readFileSync(file(root), 'utf8').replace(turnId, changed))
      return { input, outputId, assetId, changed, backup }
    }
    const old = await generate(f.mediaRoot, conflict === 'returning')
    await vi.waitFor(() => fs.renameSync(f.mediaRoot, unplugged))
    await f.inbox.mediaRoots.replaceLost(f.state.userId, another)
    await f.switchAccount()
    const current = await generate(another, conflict === 'current')
    await vi.waitFor(() => fs.renameSync(unplugged, f.mediaRoot))
    await f.switchAccount()
    await f.inbox.mediaRoots.move(f.state.userId, f.mediaRoot)

    const page = f.open()
    const target = conflict === 'current' ? current : old
    const replay = await page.service.generateImages(target.input)
    await f.idle(page.host)
    expect(f.relay).toHaveBeenCalledTimes(2)
    expect(dataOf(await page.service.listAssets({ limit: 10 })).assets.map(({ assetId }) => assetId).sort())
      .toEqual([old.assetId, current.assetId].sort())
    if (conflict === 'intact') {
      expect(dataOf(replay).outputs).toMatchObject([{ outputId: old.outputId, assetId: old.assetId, status: 'done' }])
    } else {
      expect(replay).toMatchObject({ ok: false, error: { code: 'DAMAGED' } })
      expect(fs.readFileSync(file(f.mediaRoot) + '.bak', 'utf8')).toBe(target.backup)
      expect(JSON.parse(fs.readFileSync(file(f.mediaRoot), 'utf8')).turns).toContainEqual(expect.objectContaining({ turnId: target.changed }))
    }
  })

  it.each([
    ['solov', 'board'], ['solov-api', 'board'], ['solov', 'image'], ['solov-api', 'image'],
  ] as const)('keeps independent evidence when the first click changes before the picture arrives on %s in %s', async (siteId, place) => {
    const f = await canvasServiceFixture({ siteId })
    const first = f.open()
    const projectId = place === 'board' ? dataOf(await first.service.createProject({})).projectId : undefined
    const input = draw({ projectId })
    const answer = hold<Response>()
    f.relay.mockReturnValueOnce(answer.promise)
    const { turnId, outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await f.seen(() => expect(f.relay).toHaveBeenCalledOnce())
    const file = path.join(f.account(), 'projects', 'v1', projectId ?? '', projectId ? 'turns.json' : 'turns-image.json')
    const original = fs.readFileSync(file, 'utf8')
    const changed = original.replace(turnId, randomUUID())
    fs.writeFileSync(file, changed)
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await f.idle(first.host)
    const again = f.open()
    const repeated = await again.service.generateImages(input)
    await f.idle(again.host)
    expect(f.relay).toHaveBeenCalledOnce()
    expect(repeated).toMatchObject({ ok: false, error: { code: 'DAMAGED' } })
    const desk = projectId ?? await again.desk.standaloneProject(f.state.userId)
    const { requests } = await again.desk.list(f.state.userId, desk)
    expect(requests).toMatchObject([{ requestId: outputId, phase: 'saved' }])
    expect(lastTurn(first.events)).toMatchObject({ turnId, outputs: [{ outputId, status: 'done', assetId: requests[0].assets[0].objectId }] })
    expect(dataOf(await again.service.listAssets({ limit: 10 })).assets).toMatchObject([{ assetId: requests[0].assets[0].objectId }])
    expect(fs.readFileSync(file, 'utf8')).toBe(changed)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(original)
  })

  it('answers a repeated click with the first round instead of sending again', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host } = fixture.open()
    const input = draw()
    const [first, second] = await Promise.all([service.generateImages(input), service.generateImages(input)])
    expect(dataOf(second).outputs[0].outputId).toBe(dataOf(first).outputs[0].outputId)
    await fixture.idle(host)
    expect(dataOf(await service.generateImages(input)).outputs[0]).toMatchObject({ status: 'done' })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['solov', 'board'], ['solov-api', 'board'], ['solov', 'image'], ['solov-api', 'image'],
  ] as const)('blocks another send when two valid click ids claim the same output on %s in %s', async (siteId, place) => {
    const fixture = await canvasServiceFixture({ siteId })
    const first = fixture.open()
    const projectId = place === 'board' ? dataOf(await first.service.createProject({})).projectId : undefined
    const input = draw({ projectId })
    const { turnId, outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await fixture.idle(first.host)
    const { assetId } = lastTurn(first.events).outputs[0]
    expect(assetId).toEqual(expect.any(String))
    const file = path.join(fixture.account(), 'projects', 'v1', projectId ?? '', projectId ? 'turns.json' : 'turns-image.json')
    const backup = fs.readFileSync(file + '.bak', 'utf8')
    expect(JSON.parse(backup).turns).toMatchObject([{ turnId, outputs: [{ outputId }] }])
    const other = (turnId[0] === '0' ? '1' : '0') + turnId.slice(1)
    const changed = fs.readFileSync(file, 'utf8').replace(turnId, other)
    fs.writeFileSync(file, changed)

    const again = fixture.open()
    const visible = dataOf(await again.service.listTurns({ place, projectId }))
    expect(visible).toMatchObject([{ outputs: [{ outputId, assetId, status: 'done' }] }])
    const results = await Promise.all([input, { ...input, startNew: true as const }].map((request) => again.service.generateImages(request)))
    await fixture.idle(again.host)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'DAMAGED' } })
    const deskProject = projectId ?? await again.desk.standaloneProject(fixture.state.userId)
    expect((await again.desk.list(fixture.state.userId, deskProject)).requests).toMatchObject([{ requestId: outputId, phase: 'saved' }])
    expect(dataOf(await again.service.listAssets({ limit: 20 })).assets).toMatchObject([{ assetId }])
    expect(fs.readFileSync(file, 'utf8')).toBe(changed)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(backup)
  })

  it.each([
    ['solov', '甲'.repeat(7998)], ['solov-api', '甲'.repeat(7998)], ['solov', '\ufffd\ufffd' + '乙'.repeat(7996)],
  ] as const)('finds the saved picture when a full prompt loses its first UTF-8 byte on %s (#%#)', async (siteId, rest) => {
    const fixture = await canvasServiceFixture({ siteId })
    const first = fixture.open()
    const input = draw({ prompt: '首' + rest + '尾' })
    const answer = hold<Response>()
    fixture.relay.mockReturnValueOnce(answer.promise)
    const { turnId, outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    const file = path.join(fixture.account(), 'projects', 'v1', 'turns-image.json')
    const original = fs.readFileSync(file)
    const start = original.indexOf(input.prompt)
    expect(start).toBeGreaterThan(0)
    const broken = Buffer.concat([original.subarray(0, start), original.subarray(start + 1)])
    expect(JSON.parse(broken.toString('utf8')).turns[0].prompt).toHaveLength(8001)
    fs.writeFileSync(file, broken)
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(first.host)

    const again = fixture.open()
    const checked = await again.service.checkOutput({ turnId, outputId })
    const replay = await again.service.generateImages(input)
    await fixture.idle(again.host)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    const deskProject = await again.desk.standaloneProject(fixture.state.userId)
    const { requests } = await again.desk.list(fixture.state.userId, deskProject)
    expect(requests).toMatchObject([{ requestId: outputId, phase: 'saved' }])
    const assetId = requests[0].assets[0].objectId
    const found = { turnId, outputs: [{ outputId, assetId, status: 'done' }] }
    expect(lastTurn(first.events)).toMatchObject(found)
    expect(dataOf(checked)).toMatchObject(found)
    expect(dataOf(replay)).toMatchObject(found)
    expect(dataOf(replay).prompt).toBe('\ufffd' + input.prompt.slice(1))
    expect(dataOf(await again.service.listTurns({ place: 'image' }))).toMatchObject([found])
    expect(dataOf(await again.service.listAssets({ limit: 20 })).assets).toMatchObject([{ assetId }])
    const saved = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('turns-image.damaged-'))
    expect(saved).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), saved[0]))).toEqual(broken)
  })

  it.each([
    ['solov', 'board'], ['solov-api', 'board'], ['solov', 'image'], ['solov-api', 'image'],
  ] as const)('recovers the original picture after a broken prompt byte on %s in %s', async (siteId, place) => {
    const fixture = await canvasServiceFixture({ siteId })
    const { service, host, events } = fixture.open()
    const projectId = place === 'board' ? dataOf(await service.createProject({})).projectId : undefined
    const input = draw({ projectId })
    const answer = hold<Response>()
    fixture.relay.mockReturnValueOnce(answer.promise)
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(input))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    const file = path.join(fixture.account(), 'projects', 'v1', projectId ?? '', projectId ? 'turns.json' : 'turns-image.json')
    const bytes = fs.readFileSync(file)
    const start = bytes.indexOf(input.prompt)
    expect(start).toBeGreaterThan(0)
    const broken = Buffer.concat([bytes.subarray(0, start + 2), bytes.subarray(start + 3)])
    fs.writeFileSync(file, broken)
    // 上一份还没有这次点击。即使它能读，也不能用它断定这次没有发过。
    if (projectId) fs.writeFileSync(file + '.bak', '{"version":1,"turns":[]}')
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)

    const reopened = fixture.open()
    const checked = await reopened.service.checkOutput({ turnId, outputId, projectId })
    const repeated = await Promise.all([1, 2].map(() => reopened.service.generateImages(input)))
    await fixture.idle(reopened.host)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    const deskProject = projectId ?? await reopened.desk.standaloneProject(fixture.state.userId)
    const { requests } = await reopened.desk.list(fixture.state.userId, deskProject)
    expect(requests).toMatchObject([{ requestId: outputId, phase: 'saved' }])
    const assetId = requests[0].assets[0].objectId
    const original = { turnId, outputs: [{ outputId, status: 'done', assetId }] }
    expect(lastTurn(events)).toMatchObject(original)
    expect(dataOf(checked)).toMatchObject(original)
    for (const result of repeated) expect(dataOf(result)).toMatchObject(original)
    expect(dataOf(await reopened.service.listTurns({ place, projectId }))).toMatchObject([original])
    expect(dataOf(await reopened.service.listAssets({ limit: 20 })).assets).toMatchObject([{ assetId }])
    const kept = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.parse(file).name + '.damaged-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), kept[0]))).toEqual(broken)
  })

  it.each([
    ['solov', 'board'], ['solov-api', 'board'], ['solov', 'image'], ['solov-api', 'image'],
  ] as const)('recovers a full prompt with the high bit of its leading byte lost on %s in %s', async (siteId, place) => {
    const f = await canvasServiceFixture({ siteId })
    const first = f.open()
    const projectId = place === 'board' ? dataOf(await first.service.createProject({})).projectId : undefined
    const prompt = '首' + '甲'.repeat(7996) + 'i\ufffd尾'
    const input = draw({ projectId, prompt })
    const answer = hold<Response>()
    f.relay.mockReturnValueOnce(answer.promise)
    const { turnId, outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await f.seen(() => expect(f.relay).toHaveBeenCalledOnce())
    const file = path.join(f.account(), 'projects', 'v1', projectId ?? '', projectId ? 'turns.json' : 'turns-image.json')
    const broken = fs.readFileSync(file)
    const at = broken.indexOf(prompt)
    expect(at).toBeGreaterThan(0)
    broken[at] ^= 0x80
    expect(JSON.parse(broken.toString()).turns[0].prompt).toHaveLength(8002)
    fs.writeFileSync(file, broken)
    // 升级前的备份还没有这一轮。只能靠损坏的原件和请求记录找它。
    fs.writeFileSync(file + '.bak', '{"version":1,"turns":[]}')
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await f.idle(first.host)
    const again = f.open()
    const checked = dataOf(await again.service.checkOutput({ turnId, outputId, projectId }))
    const replay = dataOf(await again.service.generateImages(input))
    await f.idle(again.host)
    const { assetId } = checked.outputs[0]
    expect(assetId).toEqual(expect.any(String))
    expect(replay).toMatchObject({ turnId, prompt: '\ufffd' + prompt.slice(1), outputs: [{ outputId, status: 'done', assetId }] })
    expect(dataOf(await again.service.listTurns({ place, projectId }))).toHaveLength(1)
    expect(dataOf(await again.service.listAssets({ limit: 10 })).assets).toMatchObject([{ assetId }])
    expect(f.relay).toHaveBeenCalledOnce()
    const saved = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.parse(file).name + '.damaged-'))
    expect(saved).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), saved[0]))).toEqual(broken)
  })

  it('can still identify the click if writing the recovered turns fails', async () => {
    const fixture = await canvasServiceFixture()
    const first = fixture.open()
    const input = draw()
    const answer = hold<Response>()
    fixture.relay.mockReturnValueOnce(answer.promise)
    const { outputs: [{ outputId }] } = dataOf(await first.service.generateImages(input))
    await fixture.seen(() => expect(fixture.relay).toHaveBeenCalledTimes(1))
    const file = path.join(fixture.account(), 'projects', 'v1', 'turns-image.json')
    const broken = fs.readFileSync(file)
    const start = broken.indexOf(input.prompt)
    expect(start).toBeGreaterThan(0)
    broken[start] = 0xff
    fs.writeFileSync(file, broken)
    const rename = fs.promises.rename
    const failure = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (target === file) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      await rename(source, target)
    })
    answer.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(first.host)
    expect(failure.mock.calls.some(([, target]) => target === file)).toBe(true)
    failure.mockRestore()
    expect(fs.readFileSync(file)).toEqual(broken)
    const again = fixture.open()
    const repeated = dataOf(await again.service.generateImages(input))
    await fixture.idle(again.host)
    expect(repeated.outputs).toMatchObject([{ outputId, status: 'done' }])
    expect(dataOf(await again.service.listAssets({ limit: 20 })).assets).toHaveLength(1)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })

  it('blocks replay when a damaged click id is absent from the previous copy', async () => {
    const fixture = await canvasServiceFixture()
    const first = fixture.open()
    const input = draw()
    dataOf(await first.service.generateImages(input))
    await fixture.idle(first.host)
    const file = path.join(fixture.account(), 'projects', 'v1', 'turns-image.json')
    const broken = fs.readFileSync(file)
    const at = broken.indexOf(input.clientRequestId)
    expect(at).toBeGreaterThan(0)
    broken[at] = 0xff
    fs.writeFileSync(file, broken)
    fs.writeFileSync(file + '.bak', '{"version":1,"turns":[]}')
    const again = fixture.open()
    const results = await Promise.all([{}, { startNew: true as const }].map((extra) => again.service.generateImages({ ...input, ...extra })))
    await fixture.idle(again.host)
    expect(fixture.relay).toHaveBeenCalledTimes(1)
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'DAMAGED' } })
    expect(fs.readFileSync(file)).toEqual(broken)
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
    expect(lastTurn(events).outputs).toMatchObject([{ outputId, status: 'unsaved', customerMessage: expect.stringMatching(/已保存.*重新保存/) }])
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
    fs.renameSync(fixture.account(), away)
    gate.release(relayAnswer({ data: [{ b64_json: (await solidPng(8, 8)).toString('base64') }] }))
    await fixture.idle(host)
    expect(lastTurn(events).outputs[0]).toMatchObject({ status: 'unconfirmed' })
    if (fs.existsSync(fixture.account())) await fs.promises.rm(fixture.account(), { recursive: true, force: true })
    fs.renameSync(away, fixture.account())
    const checked = dataOf(await service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId }))
    expect(checked.outputs[0]).toMatchObject({ status: 'done' })
    expect(fixture.relay).toHaveBeenCalledTimes(1)
  })
})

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
    await vi.waitFor(() => expect(fixture.relay).toHaveBeenCalled())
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
    await fs.promises.rename(f.mediaRoot, path.join(f.base, '离线'))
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
    await fs.promises.rename(fixture.mediaRoot, path.join(fixture.base, '不在原处的盘'))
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

