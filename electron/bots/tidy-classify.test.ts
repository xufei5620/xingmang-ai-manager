import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { StoredFile } from './bot-schema'
import { buildTidyMessages, parseTidyAnswer } from './tidy-classify'
import { normalizeFolderName } from './tidy-folder'

const files = ['合同.pdf', '茶杯.jpg', 'IMG_1.jpg'].map((name, index): StoredFile => ({ fileId: `file-${index + 1}`, name, identity: { dev: '1', ino: String(index), size: 2048, mtimeMs: 1_700_000_000_000 } }))

describe('buildTidyMessages', () => {
  it('sends numbers, names, sizes and dates only', () => {
    const [system, user] = buildTidyMessages(files, [{ memoryId: 'm', text: '发票归入票据' }])
    expect(system?.content).toContain('发票归入票据')
    expect(user?.content).toContain('[1,"合同.pdf","2 KB","2023-11-14"]')
    expect(user?.content).not.toContain('file-1')
  })

  it('fits 500 long names inside the message limits', () => {
    const many = Array.from({ length: 500 }, (_, index) => ({ ...files[0]!, name: `${'很长的名字'.repeat(45)}${index}.pdf` }))
    const messages = buildTidyMessages(many, Array.from({ length: 200 }, (_, index) => ({ memoryId: String(index), text: '记'.repeat(80) })))
    expect(Math.max(...messages.map(({ content }) => content.length))).toBeLessThan(40_000)
    expect(messages.reduce((total, { content }) => total + content.length, 0)).toBeLessThan(120_000)
  })
})

describe('parseTidyAnswer', () => {
  it('reads folders and reasons, even inside a code block', () => {
    const answer = '好的：\n```json\n{"folders":[{"name":"合同","files":[1],"extra":true},{"name":"照片","files":[2]}],"leave":[{"file":3,"reason":"可能是私人照片"}]}\n```'
    const { folders, files: planned } = parseTidyAnswer(answer, files)
    expect(folders.map(({ name }) => name)).toEqual(['合同', '照片'])
    expect(planned.map(({ targetFolderId, reason }) => [targetFolderId, reason])).toEqual([['folder-1', null], ['folder-2', null], [null, '可能是私人照片']])
  })

  it('keeps unmentioned files and ignores numbers and names it cannot use', () => {
    const { folders, files: planned } = parseTidyAnswer('{"folders":[{"name":"../外面","files":[1]},{"name":"照片","files":[2,2,99,-1,"3"]}]}', files)
    expect(folders.map(({ name }) => name)).toEqual(['照片'])
    expect(planned.map(({ targetFolderId }) => targetFolderId)).toEqual([null, 'folder-1', null])
    expect(planned[0]?.reason).toBe('无法根据名称判断')
  })

  it('rejects an answer that is not the agreed shape', () => {
    for (const answer of ['', '抱歉，我做不到', '{"folders":', '[]']) expect(() => parseTidyAnswer(answer, files)).toThrow('AI 的回复无法识别')
  })
})

describe('parseTidyAnswer with random inputs', () => {
  it('never drops a file and only yields usable folder names', () => {
    const entry = fc.record({ name: fc.oneof(fc.string(), fc.constantFrom('合同', '照片', 'A', 'a', 'CON')), files: fc.array(fc.oneof(fc.integer({ min: -2, max: 6 }), fc.string()), { maxLength: 5 }) })
    fc.assert(fc.property(fc.array(fc.oneof(entry, fc.anything()), { maxLength: 20 }), (folders) => {
      const plan = parseTidyAnswer(JSON.stringify({ folders }) ?? '{}', files)
      expect(plan.files.map(({ name }) => name)).toEqual(files.map(({ name }) => name))
      expect(plan.folders.length).toBeLessThanOrEqual(12)
      for (const { name } of plan.folders) expect(normalizeFolderName(name)).toBe(name)
      const ids = new Set(plan.folders.map(({ folderId }) => folderId))
      for (const { targetFolderId } of plan.files) expect(targetFolderId === null || ids.has(targetFolderId)).toBe(true)
    }))
  })
})
