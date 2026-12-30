import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasBoardDocument } from '../ui-bridge/core/canvas-contract'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { boardWithRefusedPicture, canvasServiceFixture, dataOf, draw, hold, lastTurn, relayAnswer } from './canvas-service.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const missing = randomUUID()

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
})
