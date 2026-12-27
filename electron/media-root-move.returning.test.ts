import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cutPower, fixture, now, read, removeMediaFolders, save, tree } from './media-root-move.test-support'
import * as localData from './safe-local-data'

afterEach(removeMediaFolders)

type Fixture = ReturnType<typeof fixture>

/** The disk goes away, the customer goes on in another folder, the disk comes back. */
async function goOnWithout(f: Fixture, root: string, next: string) {
  fs.renameSync(root, root + '-unplugged')
  await f.manager.mediaRoots.replaceLost(7, next)
  await f.login()
}

async function plugIn(f: Fixture, root: string) {
  fs.renameSync(root + '-unplugged', root)
  await f.login()
}

/** The two ways a record is written: with the version before beside it as `.name.bak`, or as `name.bak`. */
function records() {
  const id = randomUUID()
  const order = 'requests/v1/' + randomUUID() + '/' + id.slice(0, 2) + '/'
  return [
    [order + id + '.json', order + '.' + id + '.json.bak'],
    ['projects/v1/turns-video.json', 'projects/v1/turns-video.json.bak'],
    ['projects/v1/' + randomUUID() + '/project.json', undefined],
  ].map(([main, backup]) => [main!, backup ?? main + '.bak'] as const)
}

describe('a record and the version before it, when two folders come together', () => {
  it('leaves the older version behind when the record in use stays, and brings both when there is only one', async () => {
    const f = fixture()
    await f.deliver()
    const [both, onlyOld] = [records(), records().filter(([main]) => !main.endsWith('turns-video.json'))]
    const at = (root: string, file: string) => path.join(f.account(root), file)
    for (const [main, backup] of [...both, ...onlyOld]) {
      save(at(f.a, main), { revision: 3 })
      save(at(f.a, backup), { revision: 2 })
    }
    await goOnWithout(f, f.a, f.b)
    // Entered again from what the computer still knew, so there is no version before this one.
    for (const [main] of both) save(at(f.b, main), { revision: 1 })
    await plugIn(f, f.a)
    await f.move(f.a)
    for (const [main, backup] of both) {
      expect(read(at(f.a, main))).toEqual({ revision: 1 })
      expect(fs.existsSync(at(f.a, backup))).toBe(false)
    }
    for (const [main, backup] of onlyOld) {
      expect(read(at(f.a, main))).toEqual({ revision: 3 })
      expect(read(at(f.a, backup))).toEqual({ revision: 2 })
    }
  })

  it('does the same when an older folder is carried into a newer one', async () => {
    const previous = fixture()
    await previous.deliver()
    const at = (root: string, file: string) => path.join(previous.account(root), file)
    const [both, onlyOld] = [records(), records().filter(([main]) => !main.endsWith('turns-video.json'))]
    for (const [main] of both) save(at(previous.a, main), { revision: 1 })
    await previous.move(previous.b)
    fs.rmSync(previous.userData, { recursive: true })
    const f = fixture(previous.base)
    await f.login()
    await f.manager.mediaRoots.adopt(7, f.a)
    for (const [main, backup] of [...both, ...onlyOld]) {
      save(at(f.a, main), { revision: 3 })
      save(at(f.a, backup), { revision: 2 })
    }
    await f.manager.mediaRoots.adopt(7, f.b)
    for (const [main, backup] of both) {
      expect(read(at(f.b, main))).toEqual({ revision: 1 })
      expect(fs.existsSync(at(f.b, backup))).toBe(false)
    }
    for (const [main, backup] of onlyOld) {
      expect(read(at(f.b, main))).toEqual({ revision: 3 })
      expect(read(at(f.b, backup))).toEqual({ revision: 2 })
    }
  })
})

function minute(count: number): string {
  return new Date(Date.parse(now) + count * 60_000).toISOString()
}

function work(title: string, made: number, removedAt: string | null = null) {
  return { assetId: randomUUID(), title, origin: 'generated', modelName: null, width: 8, height: 8, createdAt: minute(made), removedAt }
}

function round(prompt: string, made: number, settled = true) {
  return {
    turnId: randomUUID(), place: 'image', deskProjectId: randomUUID(), projectId: null, createdAt: minute(made), prompt, modelId: 'm', modelName: 'm',
    ratio: null, resolution: null, referenceAssetIds: [],
    outputs: [{ outputId: randomUUID(), operationId: randomUUID(), kitItem: null, settled, ending: null, message: null }],
  }
}

const shelf = 'projects/v1/'
const board = shelf + randomUUID() + '/turns.json'

/** The old folder and the one that took its place, each with lists of its own. */
async function twoFolders() {
  const f = fixture()
  await f.deliver()
  const file = (root: string, name: string) => path.join(f.account(root), name)
  const titles = (root: string) => read(file(root, shelf + 'library.json')).assets.map(({ title }: { title: string }) => title)
  const prompts = (root: string, name: string) => read(file(root, name)).turns.map(({ prompt }: { prompt: string }) => prompt)
  const old = { library: { version: 1, assets: [work('旧二', 3), work('旧一', 1)] }, image: { version: 1, turns: [round('旧一', 1), round('没查清', 2, false)] } }
  save(file(f.a, shelf + 'library.json'), old.library)
  save(file(f.a, shelf + 'library.json.bak'), { version: 1, assets: old.library.assets.slice(1) })
  save(file(f.a, shelf + 'turns-image.json'), old.image)
  save(file(f.a, shelf + 'turns-edit.json'), { version: 1, turns: [round('只在旧的', 1)] })
  save(file(f.a, board), { version: 1, turns: [round('画布旧的', 1)] })
  return {
    f, file, old, titles, prompts,
    async goOn() {
      await goOnWithout(f, f.a, f.b)
      save(file(f.b, shelf + 'library.json'), { version: 1, assets: [work('新的', 5)] })
      save(file(f.b, shelf + 'turns-image.json'), { version: 1, turns: [round('新的', 5)] })
      save(file(f.b, board), { version: 1, turns: [round('画布新的', 5)] })
    },
    /** Nothing of either folder is missing, nothing is there twice. */
    expectBoth(root: string) {
      expect(titles(root)).toEqual(['新的', '旧二', '旧一'])
      expect(prompts(root, shelf + 'turns-image.json')).toEqual(['旧一', '没查清', '新的'])
      expect(prompts(root, shelf + 'turns-edit.json')).toEqual(['只在旧的'])
      expect(prompts(root, board)).toEqual(['画布旧的', '画布新的'])
      expect(read(file(root, shelf + 'library.json.bak')).assets).toHaveLength(1)
    },
  }
}

describe('the lists of two folders that come together', () => {
  it('become one, and the old contents stay whole beside them', async () => {
    const { f, goOn, expectBoth, file, old } = await twoFolders()
    await goOn()
    const [before, inUse] = [tree(f.account(f.a + '-unplugged')), tree(f.b)]
    await plugIn(f, f.a)
    const progress = vi.fn()
    const result = await f.manager.mediaRoots.move(7, f.a, { onProgress: progress })
    expectBoth(f.a)
    expect(progress).toHaveBeenLastCalledWith({ files: result.files, totalFiles: result.files, bytes: result.bytes, totalBytes: result.bytes })
    const beside = fs.readdirSync(path.dirname(f.account(f.a))).find((name) => name.endsWith('.previous'))!
    expect(tree(path.join(path.dirname(f.account(f.a)), beside))).toEqual(before)
    expect(tree(f.b)).toMatchObject(inUse)
    // Two folders that know the same: an ordinary way there and back changes nothing.
    await f.move(f.c)
    save(file(f.c, shelf + 'library.json'), { ...old.library, assets: [] })
    await f.move(f.a)
    expect(read(file(f.a, shelf + 'library.json')).assets).toEqual([])
  })

  it('become one after a detour by way of a third folder too', async () => {
    const { f, goOn, expectBoth } = await twoFolders()
    await goOn()
    await plugIn(f, f.a)
    await f.move(f.c)
    await f.move(f.a)
    expectBoth(f.a)
  })

  it.each(['list', 'verified', 'placed', 'switched'] as const)('are the same after a power cut (%s), and cancelling leaves both folders as they were', async (step) => {
    const { f, goOn, expectBoth } = await twoFolders()
    await goOn()
    await plugIn(f, f.a)
    const [oldA, oldB] = [tree(f.a), tree(f.b)]
    const interrupt = async () => {
      if (step === 'list') {
        const write = localData.writeAtomicSafeBinaryFile
        vi.spyOn(localData, 'writeAtomicSafeBinaryFile').mockImplementationOnce(async (...input) => {
          await write(...input)
          f.expire()
          throw new Error('power cut')
        })
      } else cutPower(f, step)
      await expect(f.move(f.a)).rejects.toThrow()
      vi.restoreAllMocks()
    }
    await interrupt()
    if (step !== 'switched') {
      expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
      await f.manager.mediaRoots.cancelMove(7)
      expect(tree(f.a)).toEqual(oldA)
      expect(tree(f.b)).toEqual(oldB)
      await f.login()
      await interrupt()
      await f.login()
      await f.manager.mediaRoots.continueMove(7)
    }
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(f.table()).toMatchObject({ generation: 3, activeRootId: f.markerOf(f.a) })
    expectBoth(f.a)
    expect(tree(f.b)).toEqual(oldB)
  })

  it('leave both folders as they were when the disk is full, and come out the same afterwards', async () => {
    const { f, goOn, expectBoth } = await twoFolders()
    await goOn()
    await plugIn(f, f.a)
    const [oldA, oldB] = [tree(f.a), tree(f.b)]
    vi.spyOn(localData, 'writeAtomicSafeBinaryFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    await expect(f.move(f.a)).rejects.toThrow('新位置的空间不够，已停止搬家。原来的文件夹照常可用。')
    vi.restoreAllMocks()
    expect(tree(f.a)).toEqual(oldA)
    expect(tree(f.b)).toEqual(oldB)
    await f.move(f.a)
    expectBoth(f.a)
  })

  it.each([
    ['damaged', '{"version":1,"assets":['], ['from a newer version', JSON.stringify({ version: 99, everything: 'else' })],
  ])('stay both on the disk when one is %s, with the other in use', async (_, bad) => {
    const { f, goOn, file, titles } = await twoFolders()
    fs.rmSync(file(f.a, shelf + 'library.json.bak'))
    fs.writeFileSync(file(f.a, shelf + 'library.json'), bad)
    await goOn()
    fs.writeFileSync(file(f.b, shelf + 'turns-image.json'), bad)
    await plugIn(f, f.a)
    await f.move(f.a)
    const beside = (root: string, name: string) => fs.readdirSync(file(root, shelf)).filter((entry) => entry.startsWith(name + '.kept-'))
    expect(titles(f.a)).toEqual(['新的'])
    expect(read(file(f.a, shelf + 'turns-image.json')).turns).toHaveLength(2)
    for (const name of ['library', 'turns-image']) {
      expect(beside(f.a, name)).toHaveLength(1)
      expect(fs.readFileSync(file(f.a, shelf + beside(f.a, name)[0]), 'utf8')).toBe(bad)
    }
    // It goes along from there like every other file, and only once.
    await f.move(f.b)
    await f.move(f.a)
    expect(beside(f.a, 'library')).toHaveLength(1)
  })

  it('come together the same way when an older folder is carried into a newer one, also after an interruption', async () => {
    const { f: previous, file, titles, prompts, old } = await twoFolders()
    await previous.move(previous.b)
    // Went on in the newer folder, then the app was installed again.
    const removed = new Date(Date.now() + 60_000).toISOString()
    const [first, second] = old.library.assets
    save(file(previous.b, shelf + 'library.json'), { version: 1, assets: [work('新的', 5), { ...first, removedAt: removed }, second] })
    fs.rmSync(previous.userData, { recursive: true })
    const f = fixture(previous.base)
    await f.login()
    await f.manager.mediaRoots.adopt(7, f.a)
    save(file(f.a, shelf + 'library.json'), { version: 1, assets: [work('装好以后', 9), ...old.library.assets] })
    save(file(f.a, shelf + 'turns-image.json'), { version: 1, turns: [...old.image.turns, round('装好以后', 9)] })
    const before = tree(f.a)
    const write = localData.writeAtomicSafeBinaryFile
    let writes = 0
    vi.spyOn(localData, 'writeAtomicSafeBinaryFile').mockImplementation(async (...input) => {
      if (++writes === 3) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return write(...input)
    })
    await expect(f.manager.mediaRoots.adopt(7, f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(f.table()).toMatchObject({ activeRootId: f.markerOf(f.a) })
    await f.manager.mediaRoots.adopt(7, f.b)
    expect(titles(f.b)).toEqual(['装好以后', '新的', '旧二', '旧一'])
    expect(read(file(f.b, shelf + 'library.json')).assets.map(({ removedAt }: { removedAt: string | null }) => removedAt)).toEqual([null, null, removed, null])
    expect(prompts(f.b, shelf + 'turns-image.json')).toEqual(['旧一', '没查清', '装好以后'])
    expect(tree(f.a)).toEqual(before)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })
})
