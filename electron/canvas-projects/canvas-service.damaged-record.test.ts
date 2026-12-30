import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { canvasServiceFixture, dataOf, draw, hold, lastTurn, relayAnswer } from './canvas-service.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

describe('canvas service: generating pictures', () => {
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
})
