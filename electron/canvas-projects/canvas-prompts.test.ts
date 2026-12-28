import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canvasFixture, removeCanvasFixtures } from './canvas-fixture.test-support'
import { officialPrompts } from './canvas-prompt-catalog'
import { createCanvasPrompts, maximumOwnPrompts, officialPromptId, promptsFormat } from './canvas-prompts'

afterEach(removeCanvasFixtures)

async function opened() {
  const fixture = await canvasFixture()
  const file = path.join(fixture.account(), 'projects', 'v1', 'prompts.json')
  return { fixture, file, folder: fixture.folder(), prompts: createCanvasPrompts({ now: fixture.now }) }
}

const wanted = { title: '我的', text: '暖橙背景，橙子切片', category: '我的' }

describe('official prompts', () => {
  it('has a unique number, name and text for each, all of them short enough to generate from', () => {
    for (const pick of ['promptId', 'title', 'text'] as const) expect(new Set(officialPrompts.map((prompt) => prompt[pick])).size).toBe(officialPrompts.length)
    for (const { promptId, title, text } of officialPrompts) {
      expect(promptId).toMatch(officialPromptId)
      expect(title.length).toBeLessThanOrEqual(10)
      expect(text.length).toBeGreaterThan(30)
      expect(text.length).toBeLessThan(120)
    }
  })
})

describe('kept prompts', () => {
  it('remembers favorites and own prompts after a restart, own ones first', async () => {
    const { fixture, folder, prompts } = await opened()
    const saved = await prompts.save(folder, wanted)
    await prompts.setFavorite(folder, 'food-cream-cake', true)
    const listed = await createCanvasPrompts({ now: fixture.now }).list(folder)
    expect(listed[0]).toEqual({ ...wanted, promptId: saved.promptId, origin: 'mine', favorite: true })
    expect(listed.filter(({ origin, favorite }) => origin === 'official' && favorite).map(({ promptId }) => promptId)).toEqual(['food-cream-cake'])
    expect(listed).toHaveLength(officialPrompts.length + 1)
    await prompts.setFavorite(folder, 'food-cream-cake', false)
    await prompts.remove(folder, saved.promptId)
    expect((await prompts.list(folder)).some(({ favorite }) => favorite)).toBe(false)
  })

  it('restores an own favorite after its former neighbour even after reopening the library', async () => {
    const { folder, prompts } = await opened()
    const last = await prompts.save(folder, { ...wanted, text: '最早' })
    const removed = await prompts.save(folder, wanted)
    const first = await prompts.save(folder, { ...wanted, text: '刚存的' })
    await prompts.remove(folder, removed.promptId)
    const input = { ...wanted, afterPromptId: first.promptId }
    const restored = await prompts.save(folder, input)
    expect(await prompts.save(folder, input)).toEqual(restored)
    const listed = await createCanvasPrompts().list(folder)
    expect(listed.filter(({ origin }) => origin === 'mine')).toEqual([first, { ...removed, promptId: restored.promptId }, last])
  })

  it('keeps the restored prompt if its former neighbour has also gone', async () => {
    const { folder, prompts } = await opened()
    const other = await prompts.save(folder, { ...wanted, text: '先存的' })
    const restored = await prompts.save(folder, { ...wanted, afterPromptId: randomUUID() })
    expect((await prompts.list(folder)).slice(0, 2)).toEqual([restored, other])
  })

  it('keeps the same words once however often they are saved', async () => {
    const { folder, prompts } = await opened()
    const [first, second] = await Promise.all([prompts.save(folder, wanted), prompts.save(folder, { ...wanted, title: '另一个名字' })])
    expect(second.promptId).toBe(first.promptId)
    expect((await prompts.list(folder)).filter(({ origin }) => origin === 'mine')).toHaveLength(1)
  })

  it('refuses a number it does not know, but keeps one that a newer version stored', async () => {
    const { file, folder, prompts } = await opened()
    await expect(prompts.setFavorite(folder, 'food-not-there', true)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: 1, favorites: ['food-from-later'], own: [] }))
    await prompts.setFavorite(folder, 'food-cream-cake', true)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).favorites).toEqual(['food-cream-cake', 'food-from-later'])
  })

  it('says so when there is no room for another own prompt', async () => {
    const { file, folder, prompts } = await opened()
    const own = Array.from({ length: maximumOwnPrompts }, (_, index) => ({ ...wanted, text: `第 ${index} 条`, promptId: randomUUID(), createdAt: '2026-12-26T00:00:00.000Z' }))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: 1, favorites: [], own }))
    await expect(prompts.save(folder, wanted)).rejects.toMatchObject({ code: 'LIMIT_REACHED' })
  })

  it('starts over from a damaged file and leaves that one beside it; does not touch one from a newer version', async () => {
    const { file, folder, prompts } = await opened()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{"version":1,')
    expect(await prompts.list(folder)).toHaveLength(officialPrompts.length)
    await prompts.save(folder, wanted)
    expect(fs.readdirSync(path.dirname(file)).some((name) => name.startsWith('prompts.damaged-'))).toBe(true)
    const newer = JSON.stringify({ version: 2 })
    fs.writeFileSync(file, newer)
    await expect(prompts.save(folder, { ...wanted, text: '别的' })).rejects.toMatchObject({ code: 'NEWER_VERSION' })
    expect(fs.readFileSync(file, 'utf8')).toBe(newer)
  })

  it('does not take a file with wrong content for a good one', () => {
    for (const value of [{ version: 1, favorites: ['../x'], own: [] }, { version: 1, favorites: ['food-a', 'food-a'], own: [] }, { version: 1, favorites: [], own: [{ ...wanted, promptId: 'x' }] }, { version: 1 }]) {
      expect(promptsFormat.read(JSON.stringify(value)).state).toBe('damaged')
    }
  })
})
