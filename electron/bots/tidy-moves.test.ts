import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { inspectFile } from './tidy-folder'
import { createClaimMark, locateMove, restoreMoves, runMoves, type FileMove, type MoveJournal } from './tidy-moves'

let root: string

beforeEach(() => { root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-tidy-'))) })
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

function write(name: string, content = name): void {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
  fs.writeFileSync(path.join(root, name), content)
}

function plan(targets: Readonly<Record<string, string>>): MoveJournal {
  return {
    root, claimMark: createClaimMark(), startedAt: Date.now(), createdFolders: [],
    moves: Object.entries(targets).map(([name, folderName], index): FileMove => ({ fileId: `file-${index}`, name, folderName, targetName: name, reserved: false, identity: inspectFile(path.join(root, name))! })),
  }
}

function tree(directory = root, prefix = ''): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry): [string, string][] => entry.isDirectory()
    ? Object.entries(tree(path.join(directory, entry.name), `${prefix}${entry.name}/`))
    : [[prefix + entry.name, fs.readFileSync(path.join(directory, entry.name), 'utf8')]]))
}

async function run(journal: MoveJournal, signal = new AbortController().signal) {
  const saved: MoveJournal[] = []
  const report = await runMoves(journal, { signal, onProgress: () => undefined, async save(next) { saved.push(next) } })
  return { ...report, saved }
}

function restore(journal: MoveJournal) {
  return restoreMoves(journal, { signal: new AbortController().signal, onProgress: () => undefined })
}

describe('tidy moves', () => {
  it('stops moving when it cannot record a new folder, retaining it for undo', async () => {
    write('a.txt')
    write('b.txt')
    write('c.txt')
    const report = await runMoves(plan({ 'a.txt': '甲', 'b.txt': '乙', 'c.txt': '乙' }), {
      signal: new AbortController().signal, onProgress: () => undefined,
      async save(next) {
        if (next.createdFolders.includes('乙')) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      },
    })
    expect(tree()).toEqual({ '甲/a.txt': 'a.txt', 'b.txt': 'b.txt', 'c.txt': 'c.txt' })
    expect(report.problems.map(({ name }) => name)).toEqual(['b.txt', 'c.txt'])
    expect(report.journal.createdFolders).toEqual(['甲', '乙'])
    await restore(report.journal)
    expect(fs.readdirSync(root).sort()).toEqual(['a.txt', 'b.txt', 'c.txt'])
  })

  it('moves files into new folders and puts them back', async () => {
    write('a.pdf')
    write('b.jpg')
    const { journal, problems } = await run(plan({ 'a.pdf': '合同', 'b.jpg': '照片' }))
    expect(problems).toEqual([])
    expect(tree()).toEqual({ '合同/a.pdf': 'a.pdf', '照片/b.jpg': 'b.jpg' })
    expect(await restore(journal)).toEqual({ problems: [], restoredCount: 2 })
    expect(tree()).toEqual({ 'a.pdf': 'a.pdf', 'b.jpg': 'b.jpg' })
    expect(fs.readdirSync(root).sort()).toEqual(['a.pdf', 'b.jpg'])
  })

  it('never overwrites a file that already has the name, and numbers the new one', async () => {
    write('a.pdf', 'new')
    write('合同/a.pdf', 'old')
    const { journal, saved } = await run(plan({ 'a.pdf': '合同' }))
    expect(tree()).toEqual({ '合同/a.pdf': 'old', '合同/a (2).pdf': 'new' })
    expect(saved.at(-1)?.moves[0]?.targetName).toBe('a (2).pdf')
    await restore(journal)
    expect(tree()).toEqual({ 'a.pdf': 'new', '合同/a.pdf': 'old' })
  })

  it('keeps an oversized numbered name out of every saved journal and moves the next file', async () => {
    const name = `${'a'.repeat(248)}.txt`
    write(name, 'new')
    write(`合同/${name}`, 'old')
    write('next.txt')
    const before = tree()
    const { journal, saved, problems } = await run(plan({ [name]: '合同', 'next.txt': '合同' }))
    for (const record of [...saved, journal]) {
      expect(record.moves[0]).toMatchObject({ targetName: name, reserved: false })
    }
    expect(problems).toEqual([{ fileId: 'file-0', name, reason: '重名后加编号会使文件名过长，已留在原处' }])
    expect(tree()).toEqual({ [name]: 'new', [`合同/${name}`]: 'old', '合同/next.txt': 'next.txt' })
    expect(await restore(journal)).toEqual({ problems: [], restoredCount: 1 })
    expect(tree()).toEqual(before)
  })

  it('leaves files that changed after the plan was made', async () => {
    write('a.txt')
    const journal = plan({ 'a.txt': '文档' })
    write('a.txt', 'edited since')
    expect((await run(journal)).problems).toEqual([{ fileId: 'file-0', name: 'a.txt', reason: '文件有变动' }])
    expect(tree()).toEqual({ 'a.txt': 'edited since' })
  })

  it('never takes a file that was already in the target folder for the one it planned to move', async () => {
    write('a.txt', 'mine')
    write('文档/a.txt', 'old!')
    const time = new Date('2026-12-01T00:00:00Z')
    for (const name of ['a.txt', '文档/a.txt']) fs.utimesSync(path.join(root, name), time, time)
    const start = plan({ 'a.txt': '文档' })
    fs.rmSync(path.join(root, 'a.txt'))
    const { journal, problems } = await run(start)
    expect(problems).toEqual([{ fileId: 'file-0', name: 'a.txt', reason: '文件已不在原来的位置' }])
    await restore(journal)
    expect(tree()).toEqual({ '文档/a.txt': 'old!' })
  })

  it('refuses a target folder that is a link to somewhere else', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-outside-'))
    try {
      write('a.txt')
      fs.symlinkSync(outside, path.join(root, '文档'), 'junction')
      expect((await run(plan({ 'a.txt': '文档' }))).problems).toHaveLength(1)
      expect(fs.readdirSync(outside)).toEqual([])
      expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('a.txt')
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('does not move a file into a folder whose name is taken by a file', async () => {
    write('a.txt')
    write('文档')
    expect((await run(plan({ 'a.txt': '文档' }))).problems).toHaveLength(1)
    expect(tree()).toEqual({ 'a.txt': 'a.txt', '文档': '文档' })
  })

  it('continues after a power loss from where each file really is', async () => {
    write('a.txt')
    write('b.txt')
    const { journal } = await run(plan({ 'a.txt': '文档', 'b.txt': '文档' }))
    // 断在：b 已占好名字，还没换过去。
    fs.renameSync(path.join(root, '文档/b.txt'), path.join(root, 'b.txt'))
    fs.writeFileSync(path.join(root, '文档/b.txt'), '')
    fs.utimesSync(path.join(root, '文档/b.txt'), journal.claimMark / 1000, journal.claimMark / 1000)
    expect(journal.moves.map((move) => locateMove(journal, move))).toEqual(['moved', 'home'])
    const again = await run(journal)
    expect(again.problems).toEqual([])
    expect(tree()).toEqual({ '文档/a.txt': 'a.txt', '文档/b.txt': 'b.txt' })
  })

  it('never deletes an empty file the customer made, and clears its own leftover before restoring', async () => {
    write('a.txt')
    const { journal } = await run(plan({ 'a.txt': '文档' }))
    // 还原断在：原位置已占好名字，还没换回来。
    fs.writeFileSync(path.join(root, 'a.txt'), '')
    fs.utimesSync(path.join(root, 'a.txt'), journal.claimMark / 1000, journal.claimMark / 1000)
    expect((await restoreMoves(journal, { signal: new AbortController().signal, onProgress: () => undefined })).problems).toEqual([])
    expect(tree()).toEqual({ 'a.txt': 'a.txt' })
    fs.mkdirSync(path.join(root, '文档'))
    fs.writeFileSync(path.join(root, '文档/a.txt'), '')
    expect((await run(journal)).problems).toEqual([])
    expect(tree()).toEqual({ '文档/a.txt': '', '文档/a (2).txt': 'a.txt' })
  })

  it('stops between files and reports the rest as not moved', async () => {
    write('a.txt')
    write('b.txt')
    const controller = new AbortController()
    const report = await runMoves(plan({ 'a.txt': '文档', 'b.txt': '文档' }), { signal: controller.signal, async save() {}, onProgress: () => controller.abort() })
    expect(report.problems).toEqual([{ fileId: 'file-1', name: 'b.txt', reason: '已停止' }])
    expect(tree()).toEqual({ '文档/a.txt': 'a.txt', 'b.txt': 'b.txt' })
  })

  it('restores only what nobody touched and lists the rest', async () => {
    write('a.txt')
    write('b.txt')
    write('c.txt')
    const { journal } = await run(plan({ 'a.txt': '文档', 'b.txt': '文档', 'c.txt': '文档' }))
    write('文档/a.txt', 'edited after')
    write('b.txt', 'someone else')
    const { problems, restoredCount } = await restore(journal)
    expect(restoredCount).toBe(1)
    expect(problems.map(({ name, reason }) => [name, reason])).toEqual([['a.txt', '整理后被修改'], ['b.txt', '原来的位置有同名文件']])
    expect(tree()).toEqual({ '文档/a.txt': 'edited after', '文档/b.txt': 'b.txt', 'b.txt': 'someone else', 'c.txt': 'c.txt' })
  })
})

describe('restoring after something else happened', () => {
  it('removes the empty placeholder a power loss left behind, and keeps the customer\'s own empty file', async () => {
    write('a.txt')
    write('b.txt')
    const start = plan({ 'a.txt': '文档', 'b.txt': '文档' })
    const journal = { ...start, moves: start.moves.map((move) => ({ ...move, reserved: true })) }
    write('文档/a.txt', '')
    write('文档/b.txt', '')
    fs.utimesSync(path.join(root, '文档/a.txt'), journal.claimMark / 1000, journal.claimMark / 1000)
    expect((await restore(journal)).problems).toEqual([])
    expect(tree()).toEqual({ 'a.txt': 'a.txt', 'b.txt': 'b.txt', '文档/b.txt': '' })
  })

  it('leaves a link alone that took the place of the folder it created', async () => {
    write('a.txt')
    const { journal } = await run(plan({ 'a.txt': '文档' }))
    write('elsewhere/keep.txt')
    fs.renameSync(path.join(root, '文档/a.txt'), path.join(root, 'a.txt'))
    fs.rmdirSync(path.join(root, '文档'))
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, '文档'), 'junction')
    await restore(journal)
    expect(fs.lstatSync(path.join(root, '文档')).isSymbolicLink()).toBe(true)
    await fs.promises.rm(path.join(root, '文档'))
    expect(tree()).toEqual({ 'a.txt': 'a.txt', 'elsewhere/keep.txt': 'elsewhere/keep.txt' })
  })
})

describe('tidy moves with random inputs', () => {
  it('never loses a file and restores every untouched one', async () => {
    const name = fc.constantFrom('a.txt', 'A (2).txt', 'b', 'b (2)', '合同.pdf', '合同 (2).pdf', 'x.tar.gz')
    const folder = fc.constantFrom('文档', '票据', 'b', '照片')
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.record({ name, folder }), { selector: (file) => file.name.toLowerCase(), maxLength: 7 }),
      fc.uniqueArray(fc.record({ name, folder }), { selector: (file) => `${file.folder}/${file.name}`.toLowerCase(), maxLength: 5 }),
      fc.nat(8),
      async (files, existing, stopAfter) => {
        for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true })
        for (const file of files) write(file.name, `home ${file.name}`)
        for (const file of existing) {
          if (files.some((other) => other.name.toLowerCase() === file.folder.toLowerCase())) continue
          write(`${file.folder}/${file.name}`, `old ${file.folder} ${file.name}`)
        }
        const before = tree()
        const controller = new AbortController()
        if (stopAfter === 0) controller.abort()
        const { journal } = await runMoves(plan(Object.fromEntries(files.map((file) => [file.name, file.folder]))), {
          signal: controller.signal, async save() {}, onProgress(processed) { if (processed >= stopAfter) controller.abort() },
        })
        expect(Object.values(tree()).sort()).toEqual(Object.values(before).sort())
        expect((await restore(journal)).problems).toEqual([])
        expect(tree()).toEqual(before)
      },
    ), { numRuns: 60 })
  })
})
