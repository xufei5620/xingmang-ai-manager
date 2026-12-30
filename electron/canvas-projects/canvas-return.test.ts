import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasGenerateImagesInput, CanvasTurn } from '../ui-bridge/core/canvas-contract'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import type { StoredAsset } from './canvas-library'
import { combineCanvasList } from './canvas-list-merge'
import { canvasServiceFixture, dataOf, relayAnswer } from './canvas-service.test-support'
import type { StoredTurn } from './canvas-turns'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

function draw(prompt: string): CanvasGenerateImagesInput {
  return { clientRequestId: randomUUID(), prompt, modelId: 'gpt-image-2', ratio: '1:1', count: 1, referenceAssetIds: [] }
}

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** Files below a folder, by their path relative to it. */
function filesIn(directory: string, name: RegExp): string[] {
  return fs.readdirSync(directory, { recursive: true, encoding: 'utf8' }).map((file) => file.split(path.sep).join('/')).filter((file) => name.test(file)).sort()
}

/** A customer with two disks. Unplugging one is a rename here. */
async function twoDisks() {
  const fixture = await canvasServiceFixture()
  const { base, inbox, state } = fixture
  let made = 0
  fixture.relay.mockImplementation(async () => relayAnswer({ data: [{ b64_json: (await solidPng(8, 8, [++made, 9, 9, 255])).toString('base64') }] }))
  const [first, second] = ['素材', '新盘'].map((name) => path.join(base, name))
  let page = fixture.open()
  const account = (root: string) => path.join(root, 'xm-account', 'user-' + state.userId)
  async function restart() {
    page.host.dispose()
    state.revision += 1
    await inbox.takeOver(state.userId)
    page = fixture.open()
  }
  return {
    ...fixture, first, second, account, restart,
    list: (root: string, name = 'library.json') => path.join(account(root), 'projects', 'v1', name),
    async draw(prompt: string): Promise<CanvasTurn> {
      state.time += 60_000
      const turn = dataOf(await page.service.generateImages(draw(prompt)))
      await fixture.idle(page.host)
      return dataOf(await page.service.listTurns({ place: 'image' })).find(({ turnId }) => turnId === turn.turnId)!
    },
    get service() { return page.service },
    /** What both pages show, newest work first and oldest round first. */
    async shown() {
      const [turns, assets] = [await page.service.listTurns({ place: 'image' }), await page.service.listAssets({ limit: 50 })]
      return { turns: dataOf(turns).map(({ prompt, outputs }) => `${prompt} ${outputs[0].status}`), assets: dataOf(assets).assets.map(({ title }) => title) }
    },
    plug: (root: string) => fs.promises.rename(root + '-away', root),
    async lose(root: string, next: string) {
      await fs.promises.rename(root, root + '-away')
      await inbox.mediaRoots.replaceLost(state.userId, next)
      await restart()
    },
    async move(root: string) {
      await inbox.mediaRoots.move(state.userId, root)
      await restart()
    },
  }
}

const lost = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })

describe('going back to a folder whose disk was away', () => {
  it('goes on working when an order was written down again in the new folder', async () => {
    const f = await twoDisks()
    f.relay.mockRejectedValueOnce(lost())
    const turn = await f.draw('没查清的')
    expect(turn.outputs[0].status).toBe('unconfirmed')
    const [record] = filesIn(path.join(f.account(f.first), 'requests', 'v1'), /\/[a-f0-9-]{36}\.json$/)
    const recordIn = (root: string) => path.join(f.account(root), 'requests', 'v1', record)
    const saved = readJson(recordIn(f.first))
    // The usual state of an order that has no answer: it was written more than once, so the version before is kept beside it.
    expect(saved.revision).toBeGreaterThan(1)
    expect(filesIn(path.dirname(recordIn(f.first)), /\.bak$/)).toHaveLength(1)
    await f.lose(f.first, f.second)
    // The same order, entered from what this computer still knew: first version, nothing before it.
    fs.mkdirSync(path.dirname(recordIn(f.second)), { recursive: true })
    const updatedAt = new Date(f.state.time + 60_000).toISOString()
    fs.writeFileSync(recordIn(f.second), JSON.stringify({ ...saved, revision: 1, phase: 'unconfirmed', recovery: null, updatedAt }))
    fs.mkdirSync(path.dirname(f.list(f.second)), { recursive: true })
    fs.copyFileSync(f.list(f.first + '-away', 'turns-image.json'), f.list(f.second, 'turns-image.json'))
    await f.plug(f.first)
    await f.restart()
    await f.move(f.first)
    for (let visit = 0; visit < 2; visit += 1) {
      expect(await f.shown()).toEqual({ turns: ['没查清的 unconfirmed'], assets: [] })
      expect(await f.service.checkOutput({ turnId: turn.turnId, outputId: turn.outputs[0].outputId })).toMatchObject({ ok: true })
      await f.restart()
    }
    expect((await f.draw('新画的')).outputs[0].status).toBe('done')
    expect(await f.shown()).toEqual({ turns: ['没查清的 unconfirmed', '新画的 done'], assets: ['新画的'] })
    expect(f.relay).toHaveBeenCalledTimes(2)
  })

  // Every picture and every move checks some fifteen thousand paths, a second or
  // two each on a slow Windows disk: a story told in one test ran past the time
  // limit there (#2755), so going back and forth is told in the next one.
  it('shows the works of both folders, each once', async () => {
    const f = await twoDisks()
    await f.draw('旧一')
    f.relay.mockRejectedValueOnce(lost())
    await f.draw('旧的没查清')
    await f.lose(f.first, f.second)
    await f.draw('新一')
    await f.draw('新二')
    expect(await f.shown()).toEqual({ turns: ['新一 done', '新二 done'], assets: ['新二', '新一'] })
    await f.plug(f.first)
    await f.restart()
    await f.move(f.first)
    const both = { turns: ['旧一 done', '旧的没查清 unconfirmed', '新一 done', '新二 done'], assets: ['新二', '新一', '旧一'] }
    expect(await f.shown()).toEqual(both)
    const page = dataOf(await f.service.listAssets({ limit: 50 }))
    for (const { assetId } of page.assets) expect(await f.service.getAssetImage({ assetId, size: 'thumbnail' })).toMatchObject({ ok: true })
    // What the version before the last change was, stays one that knows nearly everything.
    expect(readJson(f.list(f.first, 'library.json.bak')).assets).toHaveLength(2)
    expect(f.relay).toHaveBeenCalledTimes(4)
  })

  it('has nothing twice and nothing gone after going back and forth once more', async () => {
    const f = await twoDisks()
    f.relay.mockRejectedValueOnce(lost())
    await f.draw('旧的没查清')
    await f.draw('旧一')
    await f.lose(f.first, f.second)
    await f.draw('新一')
    await f.plug(f.first)
    await f.restart()
    await f.move(f.first)
    const both = { turns: ['旧的没查清 unconfirmed', '旧一 done', '新一 done'], assets: ['新一', '旧一'] }
    expect(await f.shown()).toEqual(both)
    await f.move(f.second)
    await f.move(f.first)
    expect(await f.shown()).toEqual(both)
    expect(f.relay).toHaveBeenCalledTimes(3)
  })

  it('keeps an unanswered round between the two older works and all four works in order across a round trip', async () => {
    // Exercise the full history without repeating the expensive picture and disk operations above.
    const deskProjectId = randomUUID()
    const turns = ['旧一', '旧的没查清', '旧二', '新一', '新二'].map((prompt, index): StoredTurn => ({
      turnId: randomUUID(), place: 'image', deskProjectId, projectId: null, createdAt: new Date(index * 60_000).toISOString(),
      prompt, modelId: 'gpt-image-2', modelName: 'gpt-image-2', ratio: '1:1', resolution: null, referenceAssetIds: [],
      outputs: [{ outputId: randomUUID(), operationId: randomUUID(), kitItem: null, settled: index !== 1, ending: null, message: null }],
    }))
    const assets = [turns[4], turns[3], turns[2], turns[0]].map(({ prompt, createdAt }): StoredAsset => ({
      assetId: randomUUID(), title: prompt, origin: 'generated', modelName: null, width: 8, height: 8, createdAt, removedAt: null,
    }))
    const parted = Date.parse(turns[2].createdAt)
    for (const [name, oldDisk, newDisk, both] of [
      ['library', { assets: assets.slice(2) }, { assets: assets.slice(0, 2) }, { assets }],
      ['turns-image', { turns: turns.slice(0, 3) }, { turns: turns.slice(3) }, { turns }],
    ] as const) {
      const main = `projects/v1/${name}.json`
      const [older, newer, expected] = [oldDisk, newDisk, both].map((list) => JSON.stringify({ version: 1, ...list }))
      function move(kept: string, other: string) {
        const files = { kept, other }
        return combineCanvasList(main, {
          size: (side, file) => file === main ? Buffer.byteLength(files[side]) : undefined,
          read: async (side) => Buffer.from(files[side]),
        }, parted)
      }
      const merged = await move(newer, older)
      expect(merged).toEqual({ text: expected, previous: newer })
      // The new disk still has its original list. On the way back both already have the merged list.
      const complete = merged!.text!
      expect(await move(complete, newer)).toBeNull()
      expect(await move(complete, complete)).toBeNull()
    }
  })

  it('does not bring back what was put away, and undoing it still works', async () => {
    const f = await twoDisks()
    await f.draw('旧一')
    await f.draw('旧的不要了')
    const [unwanted] = dataOf(await f.service.listAssets({ limit: 50 })).assets
    dataOf(await f.service.removeAsset({ assetId: unwanted.assetId }))
    await f.lose(f.first, f.second)
    await f.draw('新的不要了')
    dataOf(await f.service.removeAsset({ assetId: dataOf(await f.service.listAssets({ limit: 50 })).assets[0].assetId }))
    await f.draw('新一')
    await f.plug(f.first)
    await f.restart()
    await f.move(f.first)
    expect((await f.shown()).assets).toEqual(['新一', '旧一'])
    dataOf(await f.service.restoreAsset({ assetId: unwanted.assetId }))
    expect((await f.shown()).assets).toEqual(['新一', '旧的不要了', '旧一'])
  })

  it('goes on with the list that can be read when the other one cannot, and keeps both', async () => {
    const f = await twoDisks()
    await f.draw('旧一')
    await f.draw('旧二')
    const bad = { library: '{"version":1,"assets":[', turns: JSON.stringify({ version: 99, everything: 'else' }) }
    for (const name of ['library.json', 'library.json.bak']) fs.writeFileSync(f.list(f.first, name), bad.library)
    await f.lose(f.first, f.second)
    await f.draw('新一')
    fs.writeFileSync(f.list(f.second, 'turns-image.json'), bad.turns)
    await f.plug(f.first)
    await f.restart()
    await f.move(f.first)
    expect(await f.shown()).toEqual({ turns: ['旧一 done', '旧二 done'], assets: ['新一'] })
    await f.draw('接着画')
    expect(await f.shown()).toEqual({ turns: ['旧一 done', '旧二 done', '接着画 done'], assets: ['接着画', '新一'] })
    const beside = filesIn(path.dirname(f.list(f.first)), /\.kept-/)
    expect(beside.map((name) => fs.readFileSync(f.list(f.first, name), 'utf8'))).toEqual([bad.library, bad.turns])
  })
})
