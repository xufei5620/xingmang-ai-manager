import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasGenerateImagesInput, CanvasTurn } from '../ui-bridge/core/canvas-contract'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { canvasServiceFixture, dataOf, relayAnswer } from './canvas-service.test-support'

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
  const [first, second, third] = ['素材', '新盘', '第三块'].map((name) => path.join(base, name))
  let page = fixture.open()
  const account = (root: string) => path.join(root, 'xm-account', 'user-' + state.userId)
  async function restart() {
    page.host.dispose()
    state.revision += 1
    await inbox.takeOver(state.userId)
    page = fixture.open()
  }
  return {
    ...fixture, first, second, third, account, restart,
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
    unplug: (root: string) => fs.promises.rename(root, root + '-away'),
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
})
