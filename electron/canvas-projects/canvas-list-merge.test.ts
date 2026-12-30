import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { StoredAsset } from './canvas-library'
import { asideListName, combineCanvasList, findSharedLists, mergeAssets, mergeTurns, type ListFiles, type ListSide } from './canvas-list-merge'
import type { StoredOutput, StoredTurn } from './canvas-turns'

const start = Date.parse('2026-12-26T00:00:00.000Z')
/** 两个文件夹从这时起分开用。 */
const parted = start + 1_000 * 60_000

function at(minute: number): string {
  return new Date(start + minute * 60_000).toISOString()
}

function asset(title: string, minute: number, removedAt: string | null = null): StoredAsset {
  return { assetId: randomUUID(), title, origin: 'generated', modelName: null, width: 8, height: 8, createdAt: at(minute), removedAt }
}

function turn(prompt: string, minute: number, output: Partial<StoredOutput> = {}): StoredTurn {
  return {
    turnId: randomUUID(), place: 'image', deskProjectId: randomUUID(), projectId: null, createdAt: at(minute), prompt, modelId: 'm', modelName: 'm',
    ratio: '1:1', resolution: null, referenceAssetIds: [],
    outputs: [{ outputId: randomUUID(), operationId: randomUUID(), kitItem: null, settled: true, ending: null, message: null, ...output }],
  }
}

function range<T>(count: number, make: (index: number) => T): T[] {
  return Array.from({ length: count }, (_, index) => make(index))
}

const titles = (assets: readonly StoredAsset[]) => assets.map(({ title }) => title)
const prompts = (turns: readonly StoredTurn[] | null) => turns?.map(({ prompt }) => prompt)
const undecided = { settled: false } as const
const charged = { ending: 'failed', message: '没有做出来，请稍后再试。' } as const

describe('one list of works out of two', () => {
  it('has each work once, newest first, whichever folder it was made in', () => {
    const both = asset('两边都有', 3)
    const kept = [asset('新二', 9), asset('新一', 7), both]
    const other = [asset('旧三', 8), both, asset('旧一', 1)]
    expect(titles(mergeAssets(kept, other, parted))).toEqual(['新二', '旧三', '新一', '两边都有', '旧一'])
    expect(mergeAssets(kept, [both], parted)).toEqual(kept)
  })

  it('keeps the order each folder had, also when the clock was set back in between', () => {
    const kept = [asset('后做的', 2), asset('先做的', 6)]
    expect(titles(mergeAssets(kept, [asset('旧的', 4)], parted))).toEqual(['后做的', '先做的', '旧的'])
  })

  it('does not bring back what was put away after the folders parted, on either side', () => {
    const [here, there, older] = [asset('这边移走', 1), asset('那边移走', 2), asset('分开以前移走又放回来', 3)]
    const later = at(1_001)
    const merged = mergeAssets([{ ...older, removedAt: at(999) }, there, { ...here, removedAt: later }], [older, { ...there, removedAt: later }, here], parted)
    expect(merged.map(({ title, removedAt }) => [title, removedAt])).toEqual([['分开以前移走又放回来', null], ['那边移走', later], ['这边移走', later]])
    const alone = asset('只在旧盘、早就移走', 4, at(5))
    expect(mergeAssets([], [alone], parted)).toEqual([alone])
  })

  it('gives up removed works first and then the oldest when there are too many', () => {
    const kept = [asset('新', 9_000), asset('新移走', 8_999, at(9_001)), ...range(2_998, (index) => asset(`新 ${index}`, 8_000 - index))]
    const other = [asset('旧移走', 4_999, at(5_000)), ...range(2_002, (index) => asset(`旧 ${index}`, 4_000 - index))]
    const merged = mergeAssets(kept, other, parted)
    expect(merged).toHaveLength(5_000)
    expect(titles(merged)).not.toContain('旧移走')
    expect(titles(merged)).not.toContain('新移走')
    expect(titles(merged)[0]).toBe('新')
    expect(titles(merged).at(-1)).toBe('旧 2000')
    // Once more, as after a power cut: neither more nor less.
    expect(mergeAssets(merged, other, parted)).toEqual(merged)
  })

  it('remembers what was put away for as long as the other folder still shows it', () => {
    const gone = asset('移走的', 1)
    const kept = [...range(4_999, (index) => asset(`新 ${index}`, 8_000 - index)), { ...gone, removedAt: at(9_000) }]
    const other = [asset('旧的', 2), gone]
    const merged = mergeAssets(kept, other, parted)
    expect(merged).toHaveLength(5_000)
    const again = mergeAssets(merged, other, parted)
    expect(again).toEqual(merged)
    expect(again.some(({ title, removedAt }) => title === '移走的' && !removedAt)).toBe(false)
  })
})

describe('one list of rounds out of two', () => {
  it('has each round once, oldest first', () => {
    const both = turn('两边都有', 3)
    expect(prompts(mergeTurns([both, turn('新一', 7), turn('新二', 9)], [turn('旧一', 1), both, turn('旧三', 8)])))
      .toEqual(['旧一', '两边都有', '新一', '旧三', '新二'])
  })

  it('takes the state from the folder that stays, whose order it belongs to, and the words from where they are', () => {
    const old = turn('一只猫', 1, charged)
    const rebuilt = { ...old, prompt: '', outputs: [{ ...old.outputs[0], settled: false, ending: null, message: null }] }
    expect(mergeTurns([rebuilt], [old])).toEqual([{ ...rebuilt, prompt: '一只猫' }])
    const renamed = { ...old, prompt: '现在这边的' }
    expect(mergeTurns([renamed], [old])).toEqual([renamed])
  })

  it('gives up finished rounds first, then failed ones that may have been charged, never one without an answer', () => {
    const open = range(30, (index) => turn(`没查清 ${index}`, index, undecided))
    const failed = range(40, (index) => turn(`可能扣费 ${index}`, 100 + index, charged))
    const free = range(40, (index) => turn(`没发出去 ${index}`, 200 + index, { ending: 'not-sent' }))
    const fresh = range(80, (index) => turn(`做好的 ${index}`, 300 + index))
    const first = mergeTurns(fresh, [...open, ...failed, ...free])!
    expect(first).toHaveLength(100)
    expect(prompts(first)).toEqual([...open, ...failed, ...fresh.slice(-30)].map(({ prompt }) => prompt))
    expect(mergeTurns(first, [...open, ...failed, ...free])).toEqual(first)
    const more = range(80, (index) => turn(`又没查清 ${index}`, 500 + index, undecided))
    expect(prompts(mergeTurns([...first.slice(0, 70), ...more].slice(0, 150), open))).toEqual([...open, ...more].slice(0, 110).map(({ prompt }) => prompt))
  })

  it('does not put them together when that would lose one without an answer', () => {
    expect(mergeTurns(range(300, (index) => turn('甲', index, undecided)), range(100, (index) => turn('乙', index, undecided)))).toHaveLength(400)
    expect(mergeTurns(range(300, (index) => turn('甲', index, undecided)), range(101, (index) => turn('乙', index, undecided)))).toBeNull()
  })
})

describe('the two files of a list', () => {
  const main = 'projects/v1/library.json'
  const listed = (...assets: StoredAsset[]) => JSON.stringify({ version: 1, assets })
  const [one, two] = [asset('旧的', 1), asset('新的', 2)]
  const damaged = '{"version":1,"assets":['
  const newer = JSON.stringify({ version: 99, everything: 'else' })

  type Copies = readonly [(string | Buffer)?, (string | Buffer)?]

  function combine(kept: Copies, other: Copies, file = main) {
    const content = { kept, other }
    const files: ListFiles = {
      size: (side: ListSide, name) => {
        const text = content[side][name.endsWith('.bak') ? 1 : 0]
        return text === undefined ? undefined : Buffer.byteLength(text)
      },
      read: async (side: ListSide, name) => Buffer.from(content[side][name.endsWith('.bak') ? 1 : 0]!),
    }
    return combineCanvasList(file, files, parted)
  }

  it('stops a folder merge before a live asset would disappear from the library', async () => {
    const full = range(5_000, (index) => asset(`图 ${index}`, index))
    await expect(combine([listed(...full)], [listed(two)])).rejects.toThrow(/5000/)
    const result = await combine([listed(...full)], [listed(full[0], full[1])])
    expect(result).toBeNull()
  })

  it('puts both together and keeps the version it came from', async () => {
    expect(await combine([listed(two), listed()], [listed(one), damaged])).toEqual({ text: listed(two, one), previous: listed(two) })
    expect(await combine([listed(two, one), listed()], [listed(one)])).toBeNull()
  })

  it('reads the version before when the latest one is damaged, and keeps the damaged one', async () => {
    expect(await combine([damaged, listed(two)], [damaged, listed(one)])).toEqual({
      text: listed(two, one), previous: listed(two), aside: { side: 'kept', file: main },
    })
    expect(await combine([undefined, listed(two)], [listed(one)])).toEqual({ text: listed(two, one), previous: listed(two) })
  })

  it.each([['damaged', damaged], ['newer', newer]])('uses the one that can be read and keeps the other beside it (%s)', async (_, bad) => {
    expect(await combine([listed(two), listed()], [bad])).toEqual({ aside: { side: 'other', file: main } })
    expect(await combine([bad], [listed(one)])).toEqual({ text: listed(one), aside: { side: 'kept', file: main } })
    expect(await combine([bad], [damaged])).toEqual({ aside: { side: 'other', file: main } })
    expect(await combine([listed(two)], [undefined, bad])).toEqual({ aside: { side: 'other', file: main + '.bak' } })
  })

  it('does not go behind a newer version to an older one of the same folder', async () => {
    expect(await combine([listed(two)], [newer, listed(one)])).toEqual({ aside: { side: 'other', file: main } })
  })

  it.each(['wrong board', 'wrong page', 'broken click', 'wrong backup'])('stops a move when damaged bytes leave an unverified round (%s)', async (problem) => {
    const projectId = randomUUID()
    const file = 'projects/v1/' + projectId + '/turns.json'
    const round = { ...turn('画布原图', 1), place: 'board', projectId }
    const misplaced = problem === 'wrong page' ? { ...round, place: 'image' }
      : problem === 'broken click' ? round : { ...round, projectId: randomUUID() }
    const bytes = Buffer.from(JSON.stringify({ version: 1, turns: [misplaced] }))
    const at = bytes.indexOf(problem === 'broken click' ? round.turnId : round.prompt)
    expect(at).toBeGreaterThan(0)
    bytes[at] = 0xff
    const empty = '{"version":1,"turns":[]}'
    const damaged: Copies = problem === 'wrong backup' ? [empty, bytes] : [bytes, empty]
    await expect(combine(damaged, [empty], file)).rejects.toThrow('保留两个素材文件夹')
    await expect(combine([empty], damaged, file)).rejects.toThrow('保留两个素材文件夹')
  })

  it('keeps both folders intact when two different backups are needed to verify clicks', async () => {
    const file = 'projects/v1/turns-image.json'
    const disputed = (item: StoredTurn) => [item, { ...item, turnId: randomUUID() }]
      .map((entry) => JSON.stringify({ version: 1, turns: [entry] }))
    const [here, earlier] = disputed(turn('甲', 1))
    const [there, prior] = disputed(turn('乙', 2))
    await expect(combine([here, earlier], [there, prior], file)).rejects.toThrow('保留两个素材文件夹')
    const merged = await combine([here], [there, prior], file)
    expect(merged?.previous).toBe(prior)
    expect(await combine([merged?.text, prior], [there, prior], file)).toBeNull()
  })

  it('checks a recovered board round against the other disk before replacing either copy', async () => {
    const projectId = randomUUID()
    const file = 'projects/v1/' + projectId + '/turns.json'
    const round = { ...turn('旧图', 1), place: 'board', projectId }
    const list = (...turns: typeof round[]) => JSON.stringify({ version: 1, turns })
    const bytes = Buffer.from(list(round).replace('旧图', '!图'))
    bytes[bytes.indexOf('!图')] = 0xff
    const conflict = list({ ...round, turnId: randomUUID() })
    await expect(combine([bytes], [conflict], file)).rejects.toThrow('保留两个素材文件夹')
    await expect(combine([conflict], [bytes], file)).rejects.toThrow('保留两个素材文件夹')
    const merged = await combine([list()], [bytes], file)
    expect(merged?.aside).toEqual({ side: 'other', file })
    expect(JSON.parse(merged!.text!).turns).toMatchObject([{ ...round, prompt: '\ufffd图' }])
  })

  it('does not promote an older backup when the latest click cannot be identified during a move', async () => {
    const file = 'projects/v1/turns-image.json'
    const empty = '{"version":1,"turns":[]}'
    const latest = JSON.stringify({ version: 1, turns: [{ ...turn('已生成', 1), turnId: '?' }] })
    await expect(combine([latest, empty], [empty], file)).rejects.toThrow('保留两个素材文件夹')
    await expect(combine([empty], [latest, empty], file)).rejects.toThrow('保留两个素材文件夹')
  })

  it('keeps both when one list cannot hold them', async () => {
    const many = (name: string, count: number) => JSON.stringify({ version: 1, turns: range(count, (index) => turn(name, index, undecided)) })
    const file = 'projects/v1/turns-image.json'
    expect(await combine([many('甲', 300)], [many('乙', 200)], file)).toEqual({ aside: { side: 'other', file } })
    expect(await combine([listed(two)], ['x'.repeat(8 * 1024 * 1024 + 1)])).toEqual({ aside: { side: 'other', file: main } })
  })

  it('keeps the prompts kept on either side, and the same words only once', async () => {
    const file = 'projects/v1/prompts.json'
    const own = (text: string) => ({ promptId: randomUUID(), title: text, text, category: '我的', createdAt: at(1) })
    const [here, twin, there] = [own('这边'), own('两边'), own('那边')]
    const kept = JSON.stringify({ version: 1, favorites: ['food-cream-cake'], own: [here, twin] })
    const other = JSON.stringify({ version: 1, favorites: ['food-hot-noodles', 'food-cream-cake'], own: [{ ...twin, promptId: randomUUID() }, there] })
    expect(findSharedLists([file, file + '.bak'], [file])).toEqual([file])
    const merged = await combine([kept], [other], file)
    expect(JSON.parse(merged!.text!)).toEqual({ version: 1, favorites: ['food-cream-cake', 'food-hot-noodles'], own: [here, twin, there] })
    expect(merged!.previous).toBe(kept)
    // Once more, as after a power cut: nothing left to do.
    expect(await combine([merged!.text], [other], file)).toBeNull()
  })

  it('stops when the disk cannot be read instead of taking the list for damaged', async () => {
    const files: ListFiles = { size: () => 10, read: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) } }
    await expect(combineCanvasList(main, files, parted)).rejects.toMatchObject({ code: 'EIO' })
  })

  it('knows the lists by their place and leaves every other file alone', () => {
    const board = 'projects/v1/' + randomUUID()
    const lists = [main, 'projects/v1/turns-image.json', 'projects/v1/turns-video.json', board + '/turns.json'].sort()
    const others = [board + '/project.json', 'projects/v1/library.kept-0123456789abcdef.json', 'projects/templates-v1/library.json', 'requests/standalone.json']
    expect(findSharedLists([...lists, ...others], [...lists.map((file) => file + '.bak'), ...others])).toEqual(lists)
    expect(findSharedLists(lists, others)).toEqual([])
    expect(asideListName(main + '.bak', 'abcdef0123456789ffff')).toBe('projects/v1/library.kept-abcdef0123456789.json')
  })
})
