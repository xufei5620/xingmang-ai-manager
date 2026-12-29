import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasBoardDocument, CanvasBoardNode } from '../ui-bridge/core/canvas-contract'
import { createCanvasBoardStore } from './canvas-board-store'
import { canvasRevision, findCanvasCover, isCanvasBoardDocument, maximumCanvasNodes, readStoredCanvasProject } from './canvas-document'
import { canvasFixture, removeCanvasFixtures, type CanvasFixture } from './canvas-fixture.test-support'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const empty: CanvasBoardDocument = { nodes: [], edges: [] }

function node(id: string, extra: Partial<CanvasBoardNode> = {}): CanvasBoardNode {
  return { id, kind: 'text', title: '文字', x: 0, y: 0, width: 200, height: 100, text: id, ...extra }
}

function board(...ids: string[]): CanvasBoardDocument {
  return { nodes: ids.map((id) => node(id)), edges: [] }
}

function projectFile(fixture: CanvasFixture, projectId: string): string {
  return path.join(fixture.account(), 'projects', 'v1', projectId, 'project.json')
}

async function opened() {
  const fixture = await canvasFixture()
  return { fixture, folder: fixture.folder(), store: createCanvasBoardStore({ shelf: 'projects/v1', now: fixture.now }) }
}

describe('canvas board store', () => {
  it('creates, saves and reopens a board, and names the unnamed ones in order', async () => {
    const { fixture, folder, store } = await opened()
    const first = await store.create(folder, undefined, empty)
    const second = await store.create(folder, undefined, empty)
    expect([first.name, second.name]).toEqual(['画布 1', '画布 2'])
    fixture.state.time += 60_000
    const saved = await store.save(folder, first.projectId, canvasRevision(empty), board('a', 'b'))
    expect(saved).toMatchObject({ revision: 2, updatedAt: '2026-12-26T00:01:00.000Z' })
    const again = createCanvasBoardStore({ shelf: 'projects/v1' })
    expect(await again.open(folder, first.projectId)).toEqual({ project: saved, fromBackup: false })
    expect((await again.list(folder)).map((entry) => entry.state)).toEqual(['ready', 'ready'])
  })

  it('round-trips a board prompt only in its account and omits it from copies and cleared boards', async () => {
    const { fixture, folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    const document = { ...empty, promptDraft: { text: '  星光 🌃  ', turnId: randomUUID() } }
    await store.save(folder, projectId, canvasRevision(empty), document)
    const readVersion = () => JSON.parse(fs.readFileSync(projectFile(fixture, projectId), 'utf8')).version
    expect(readVersion()).toBe(2)
    expect((await store.duplicate(folder, projectId)).document).toEqual(empty)
    await fixture.switchAccount(8)
    expect(await store.list(fixture.folder())).toEqual([])
    await expect(store.open(fixture.folder(), projectId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await fixture.switchAccount(7)
    const back = fixture.folder()
    expect((await store.open(back, projectId)).project.document).toEqual(document)
    await expect(store.save(back, projectId, canvasRevision(empty), empty)).rejects.toMatchObject({ code: 'CHANGED_ELSEWHERE' })
    await store.save(back, projectId, canvasRevision(document), empty)
    expect(readVersion()).toBe(1)
    expect((await store.open(back, projectId)).project.document).toEqual(empty)
  })

  it('accepts only a bounded board prompt and an optional turn id', () => {
    const valid = (promptDraft: unknown) => isCanvasBoardDocument({ ...empty, promptDraft })
    expect(valid({ text: '字'.repeat(8000) })).toBe(true)
    expect(valid({ text: '一杯茶', turnId: randomUUID() })).toBe(true)
    for (const bad of [null, '', {}, { text: '' }, { text: 'a\0b' }, { text: '字'.repeat(8001) }, { text: 'a', turnId: 'test' }, { text: 'a', other: true }]) {
      expect(valid(bad)).toBe(false)
    }
  })

  it('keeps pending board requests and unfinished outputs out of copies and older formats', async () => {
    const { folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    const retryOutputId = randomUUID()
    const document = {
      ...empty,
      pendingTurns: [{ turnId: randomUUID() }, { turnId: randomUUID(), retryOutputId }],
      promptDraft: { text: '两张', remainingOutputIds: [retryOutputId, randomUUID()] },
    }
    const saved = await store.save(folder, projectId, canvasRevision(empty), document)
    expect(saved.version).toBe(3)
    expect((await store.open(folder, projectId)).project.document).toEqual(document)
    expect((await store.duplicate(folder, projectId)).document).toEqual(empty)
    const waiting = { ...empty, pendingTurns: document.pendingTurns }
    expect((await store.save(folder, projectId, canvasRevision(document), waiting)).version).toBe(3)
    expect((await store.save(folder, projectId, canvasRevision(waiting), empty)).version).toBe(1)
  })

  it('bounds registration and retry tracking to unique known identifiers', () => {
    const turnId = randomUUID()
    const ticket = { turnId, retryOutputId: randomUUID() }
    expect(isCanvasBoardDocument({ ...empty, pendingTurns: [ticket] })).toBe(true)
    for (const pendingTurns of [[], new Array(1), [ticket, ticket], [{ turnId: 'bad' }], [{ turnId, extra: 1 }], [{ turnId, retryOutputId: 'bad' }], Array.from({ length: maximumCanvasNodes + 1 }, () => ({ turnId: randomUUID() }))]) {
      expect(isCanvasBoardDocument({ ...empty, pendingTurns })).toBe(false)
    }
    const valid = (promptDraft: unknown) => isCanvasBoardDocument({ ...empty, promptDraft })
    expect(valid({ text: '四张', remainingOutputIds: Array.from({ length: 4 }, () => randomUUID()) })).toBe(true)
    expect(valid({ text: '两张', turnId, remainingOutputIds: [randomUUID()] })).toBe(false)
    for (const remainingOutputIds of [[], new Array(1), ['bad'], [turnId, turnId], Array.from({ length: 5 }, () => randomUUID())]) {
      expect(valid({ text: '两张', remainingOutputIds })).toBe(false)
    }
  })

  it('refuses to save over a newer copy and leaves that copy alone', async () => {
    const { folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    await store.save(folder, projectId, canvasRevision(empty), board('kept'))
    await expect(store.save(folder, projectId, canvasRevision(empty), board('late'))).rejects.toMatchObject({ code: 'CHANGED_ELSEWHERE' })
    expect((await store.open(folder, projectId)).project.document).toEqual(board('kept'))
  })

  it('opens the previous copy when the latest is damaged and never overwrites the damaged file', async () => {
    const { fixture, folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    await store.save(folder, projectId, canvasRevision(empty), board('previous'))
    await store.save(folder, projectId, canvasRevision(board('previous')), board('latest'))
    const file = projectFile(fixture, projectId)
    fs.writeFileSync(file, '{"version":1,"projectId":"')
    const restored = await store.open(folder, projectId)
    expect(restored).toMatchObject({ fromBackup: true, project: { revision: 2, document: board('previous') } })
    // 手上还是坏掉的那一份，盘上只剩上一份：也是两份不一样的。打开过上一份的，接着它往下存。
    await expect(store.save(folder, projectId, canvasRevision(board('latest')), board('late'))).rejects.toMatchObject({ code: 'CHANGED_ELSEWHERE' })
    await store.save(folder, projectId, canvasRevision(restored.project.document), board('after'))
    expect((await store.open(folder, projectId)).project.document).toEqual(board('after'))
    const aside = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.damaged-'))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8')).toBe('{"version":1,"projectId":"')
  })

  it('lists an unreadable board instead of hiding it, and refuses to write to it', async () => {
    const { fixture, folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    const file = projectFile(fixture, projectId)
    fs.writeFileSync(file, 'broken')
    expect(await store.list(folder)).toMatchObject([{ state: 'damaged', projectId }])
    await expect(store.open(folder, projectId)).rejects.toMatchObject({ code: 'DAMAGED' })
    await expect(store.save(folder, projectId, canvasRevision(empty), board('a'))).rejects.toMatchObject({ code: 'DAMAGED' })
    expect(fs.readFileSync(file, 'utf8')).toBe('broken')
  })

  it('does not open or overwrite a board written by a newer version', async () => {
    const { fixture, folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    const file = projectFile(fixture, projectId)
    const newer = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: 2 })
    fs.writeFileSync(file, newer)
    expect(await store.list(folder)).toMatchObject([{ state: 'newer-version' }])
    for (const attempt of [() => store.open(folder, projectId), () => store.save(folder, projectId, canvasRevision(empty), empty), () => store.remove(folder, projectId)]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'NEWER_VERSION' })
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(newer)
  })

  it('keeps the old copy when the disk stops the write halfway', async () => {
    const { fixture, folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', board('old'))
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    await expect(store.save(folder, projectId, canvasRevision(board('old')), board('new'))).rejects.toThrow()
    vi.restoreAllMocks()
    expect((await store.open(folder, projectId)).project.document).toEqual(board('old'))
    expect(fs.readdirSync(path.dirname(projectFile(fixture, projectId))).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('puts a deleted board away and brings it back unchanged', async () => {
    const { folder, store } = await opened()
    const created = await store.create(folder, '海报', board('a'))
    await store.remove(folder, created.projectId)
    await expect(store.open(folder, created.projectId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(store.save(folder, created.projectId, canvasRevision(board('a')), empty)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const restored = await store.restore(folder, created.projectId)
    expect(restored).toMatchObject({ deletedAt: null, updatedAt: created.updatedAt, document: board('a') })
  })

  it('copies a board without its unfinished generations', async () => {
    const { folder, store } = await opened()
    const operationId = randomUUID()
    const { projectId } = await store.create(folder, '海报', { nodes: [node('a', { state: 'unconfirmed', operationId }), node('b', { state: 'planned' })], edges: [] })
    const copy = await store.duplicate(folder, projectId)
    expect(copy.name).toBe('海报 副本')
    expect((await store.duplicate(folder, projectId)).name).toBe('海报 副本 2')
    expect(copy.document.nodes).toEqual([node('a'), node('b', { state: 'planned' })])
  })

  it('is counted when a backup is found again, without what was deleted and without touching the folder', async () => {
    const fixture = await canvasFixture()
    const store = createCanvasBoardStore({ shelf: 'projects/v1' })
    const folder = fixture.folder()
    await store.create(folder, '海报', board('a'))
    const broken = await store.create(folder, '打不开的', board('b'))
    const removed = await store.create(folder, '不要了', board('c'))
    await store.remove(folder, removed.projectId)
    fs.writeFileSync(projectFile(fixture, broken.projectId), '{')
    fs.rmSync(`${projectFile(fixture, broken.projectId)}.bak`, { force: true })
    // 重装以后：这台电脑上的登记没了，文件夹还在。
    fs.rmSync(path.join(fixture.userData, 'media-roots'), { recursive: true })
    expect(await fixture.inbox.mediaRoots.inspect(7, fixture.mediaRoot)).toEqual({ kind: 'rebuild', works: 0, boards: 2, missing: 0 })
    expect(fs.readFileSync(projectFile(fixture, broken.projectId), 'utf8')).toBe('{')
    // 只有画布、没有图片的也算以前的文件夹，不在别处另建一个空的。
    expect(await fixture.inbox.mediaRoots.findEarlier(7, [fixture.mediaRoot])).toEqual({
      present: true, usable: { directory: fixture.mediaRoot, works: 0, boards: 2 },
    })
    // 画布那一格读不了，照样找得回来，只是不说有几个。
    fs.rmSync(path.join(fixture.account(), 'projects', 'v1'), { recursive: true })
    fs.writeFileSync(path.join(fixture.account(), 'projects', 'v1'), '')
    expect(await fixture.inbox.mediaRoots.inspect(7, fixture.mediaRoot)).toMatchObject({ works: 0, boards: null })
  })

  it('keeps every account and every site to itself', async () => {
    const { fixture, folder, store } = await opened()
    const { projectId } = await store.create(folder, '海报', empty)
    await fixture.switchAccount(8)
    await expect(store.save(folder, projectId, canvasRevision(empty), board('late'))).rejects.toThrow()
    const other = fixture.folder()
    expect(await store.list(other)).toEqual([])
    await expect(store.open(other, projectId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('takes only its own kind of project number', async () => {
    const { folder, store } = await opened()
    for (const projectId of ['../../x', 'user-7', '', randomUUID().toUpperCase()]) {
      await expect(store.open(folder, projectId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
  })
})

describe('canvas document', () => {
  it('gives the same revision to the same content however it got there, and another one to any other', () => {
    const full: CanvasBoardDocument = {
      nodes: [node('a', { text: '半个\ud83d 换\n行 \u2028', x: -0, y: 0.1 + 0.2, width: 1e-7 }), node('b', { kind: 'image', assetId: undefined })],
      edges: [{ id: 'e', from: 'a', to: 'b' }],
    }
    expect(canvasRevision(JSON.parse(JSON.stringify(full)))).toBe(canvasRevision(full))
    const others = [empty, board('a'), board('b'), board('a', 'b'), board('b', 'a'), { ...board('a', 'b'), edges: [{ id: 'e', from: 'a', to: 'b' }] }, full]
    const revisions = others.map(canvasRevision)
    expect(new Set(revisions).size).toBe(others.length)
    expect(revisions.every((revision) => Number.isSafeInteger(revision) && revision >= 1)).toBe(true)
    // 关掉再开、换一版软件，算出来都得是这个数。
    expect(canvasRevision(empty)).toBe(180_739_731_078_223)
  })

  it('rejects unknown fields, loose edges, repeated ids and too many nodes', () => {
    expect(isCanvasBoardDocument(board('a', 'b'))).toBe(true)
    expect(isCanvasBoardDocument({ ...board('a'), view: {} })).toBe(false)
    expect(isCanvasBoardDocument({ nodes: [{ ...node('a'), previewUrl: 'https://x.test' }], edges: [] })).toBe(false)
    expect(isCanvasBoardDocument({ nodes: [node('a')], edges: [{ id: 'e', from: 'a', to: 'gone' }] })).toBe(false)
    expect(isCanvasBoardDocument(board('a', 'a'))).toBe(false)
    expect(isCanvasBoardDocument({ nodes: [node('a', { x: Number.NaN })], edges: [] })).toBe(false)
    expect(isCanvasBoardDocument(board(...Array.from({ length: maximumCanvasNodes + 1 }, (_, index) => `n${index}`)))).toBe(false)
  })

  it('does not read a file that belongs to another project', () => {
    const projectId = randomUUID()
    const createdAt = '2026-12-26T00:00:00.000Z'
    const text = JSON.stringify({ version: 1, projectId, revision: 1, name: 'a', createdAt, updatedAt: createdAt, deletedAt: null, classicId: null, document: empty })
    expect(readStoredCanvasProject(text, projectId).state).toBe('ready')
    expect(readStoredCanvasProject(text, randomUUID()).state).toBe('damaged')
  })

  it('takes the newest finished picture as the cover', () => {
    const [first, second] = [randomUUID(), randomUUID()]
    expect(findCanvasCover({ nodes: [
      node('a', { kind: 'image', assetId: first }), node('b', { kind: 'image', assetId: second, state: 'running' }), node('c'),
    ], edges: [] })).toBe(first)
    expect(findCanvasCover(board('a'))).toBeUndefined()
  })
})
