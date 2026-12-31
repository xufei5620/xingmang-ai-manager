import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyAdoption,
  emptyLedger,
  judgePath,
  keepAdoptionAsIs,
  planAdoption,
  previewUndoAdoption,
  readJournal,
  recoverAdoption,
  undoAdoption,
  type AdoptionDecisions,
  type AdoptionLedger,
} from './adoption'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import type { FileEntry, FileIndex } from './workspace'

let root: string
let target: string
let versionFiles: string
let round = 0

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'group-adopt-')))
  target = path.join(root, 'project')
  versionFiles = path.join(root, 'version')
  fs.mkdirSync(target)
  fs.mkdirSync(versionFiles)
})

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  fs.rmSync(root, { recursive: true, force: true })
})

function put(directory: string, files: Record<string, string>): FileIndex {
  const index = new Map<string, FileEntry>()
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    index.set(name, { path: name, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') })
  }
  return index
}

function read(name: string): string | null {
  const file = path.join(target, name)
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

function listTarget(): string[] {
  return fs.readdirSync(target, { recursive: true, encoding: 'utf8' }).map((name) => name.replaceAll('\\', '/')).sort()
}

const keepBoth: AdoptionDecisions = { conflicts: {}, deletePaths: new Set() }

async function adopt(base: FileIndex, version: FileIndex, ledger: AdoptionLedger = emptyLedger, decisions = keepBoth) {
  const adoptionRoot = path.join(root, 'adoptions', String(round += 1))
  const plan = await planAdoption({ targetRoot: target, displayName: 'Codex', base, version, ledger })
  const journal = await applyAdoption({
    adoptionId: 'a',
    adoptionRoot,
    targetRoot: target,
    plan,
    decisions,
    ledger,
    resolveSource: (file) => path.join(versionFiles, file.path),
  })
  return { adoptionRoot, plan, journal }
}

describe('adopting a version', () => {
  it('writes only changed and new files and leaves the rest alone', async () => {
    const base = put(target, { 'index.html': 'old', 'logo.png': 'logo' })
    const before = fs.statSync(path.join(target, 'logo.png')).ino
    const version = put(versionFiles, { 'index.html': 'new', 'logo.png': 'logo', 'css/site.css': 'css' })
    const { plan } = await adopt(base, version)
    expect(plan.writes.map((write) => write.path)).toEqual(['css/site.css', 'index.html'])
    expect(read('index.html')).toBe('new')
    expect(read('css/site.css')).toBe('css')
    expect(fs.statSync(path.join(target, 'logo.png')).ino).toBe(before)
  })

  it('keeps the customer edit and saves the version beside it when nothing was chosen', async () => {
    const base = put(target, { '价目表.xlsx': 'old' })
    const version = put(versionFiles, { '价目表.xlsx': 'ai' })
    fs.writeFileSync(path.join(target, '价目表.xlsx'), 'mine')
    const { plan } = await adopt(base, version)
    expect(plan.conflicts).toMatchObject([{ relativePath: '价目表.xlsx', reason: 'edited', copyName: '价目表（Codex）.xlsx' }])
    expect(read('价目表.xlsx')).toBe('mine')
    expect(read('价目表（Codex）.xlsx')).toBe('ai')
  })

  it('honours mine and new, and does not ask again about the same content', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const version = put(versionFiles, { a: 'ai', b: 'ai' })
    put(target, { a: 'mine', b: 'mine' })
    const { journal } = await adopt(base, version, emptyLedger, { conflicts: { a: 'mine', b: 'new' }, deletePaths: new Set() })
    expect([read('a'), read('b')]).toEqual(['mine', 'ai'])
    const again = await planAdoption({ targetRoot: target, displayName: 'Codex', base, version, ledger: journal.ledgerAfter })
    expect(again).toEqual({ writes: [], conflicts: [], deletions: [] })
  })

  it('asks when an unrelated customer file already has the name', async () => {
    put(target, { 'index.html': 'customer' })
    const version = put(versionFiles, { 'index.html': 'ai' })
    const { plan } = await adopt(new Map(), version)
    expect(plan.conflicts[0]?.reason).toBe('exists')
    expect(read('index.html')).toBe('customer')
  })

  it('switches from one version to another without calling our own write a customer edit', async () => {
    const base = put(target, { 'index.html': 'old' })
    const first = await adopt(base, put(versionFiles, { 'index.html': 'codex', 'only-codex.css': 'x' }))
    fs.rmSync(path.join(versionFiles, 'only-codex.css'))
    const { plan } = await adopt(base, put(versionFiles, { 'index.html': 'claude' }), first.journal.ledgerAfter)
    expect(plan.conflicts).toEqual([])
    expect(plan.deletions).toEqual([{ relativePath: 'only-codex.css', editedByCustomer: false, before: expect.any(String) }])
    expect(read('index.html')).toBe('claude')
  })

  it('leaves a customer file alone when it took the place of a folder', async () => {
    const base = put(target, { 'assets/logo.svg': 'logo', 'index.html': 'old' })
    fs.rmSync(path.join(target, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(target, 'assets'), 'mine')
    const { plan } = await adopt(base, put(versionFiles, { 'index.html': 'new' }))
    expect(plan).toMatchObject({ conflicts: [], deletions: [] })
    expect([read('assets'), read('index.html')]).toEqual(['mine', 'new'])
  })

  it('deletes only what the customer ticked', async () => {
    const base = put(target, { a: '1', b: '2' })
    await adopt(base, new Map(), emptyLedger, { conflicts: {}, deletePaths: new Set(['a']) })
    expect([read('a'), read('b')]).toEqual([null, '2'])
  })

  it('previews deletions, replacements, missing originals and unreadable backups without changing the project', async () => {
    const base = put(target, { a: 'old', b: 'old', c: 'old', gone: 'original' })
    const version = put(versionFiles, { a: 'new', b: 'new', c: 'new', 'deep/new.css': 'css' })
    const { adoptionRoot, journal } = await adopt(base, version, emptyLedger, { conflicts: {}, deletePaths: new Set(['gone']) })
    fs.writeFileSync(path.join(target, 'b'), 'old')
    const backup = journal.operations.find((file) => file.path === 'c')!.backup!
    fs.writeFileSync(path.join(adoptionRoot, 'backup', backup), 'wrong')
    const { files } = await previewUndoAdoption(adoptionRoot)
    expect([...files.restore].sort()).toEqual(['a', 'gone'])
    expect(files).toMatchObject({ remove: ['deep/new.css'], kept: [], blocked: ['c'] })
    expect([read('a'), read('b'), read('c'), read('gone'), read('deep/new.css')]).toEqual(['new', 'old', 'new', null, 'css'])
    expect(await readJournal(adoptionRoot)).toEqual(journal)
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 3, removed: 1, blocked: ['c'] })
    expect([read('a'), read('b'), read('c'), read('gone'), read('deep/new.css')]).toEqual(['old', 'old', 'new', 'original', null])
    fs.writeFileSync(path.join(adoptionRoot, 'backup', backup), 'old')
    expect((await previewUndoAdoption(adoptionRoot)).files).toEqual({ restore: ['c'], remove: [], kept: [], blocked: [] })
  })

  it('undoes everything, including new folders', async () => {
    const base = put(target, { 'index.html': 'old', gone: 'gone' })
    const version = put(versionFiles, { 'index.html': 'new', 'deep/er/a.css': 'css' })
    const { adoptionRoot } = await adopt(base, version, emptyLedger, { conflicts: {}, deletePaths: new Set(['gone']) })
    expect((await previewUndoAdoption(adoptionRoot)).files).toMatchObject({ removeDirectories: ['deep', 'deep/er'] })
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 3, removed: 1, removedDirectories: 2, changed: [], blocked: [] })
    expect(listTarget()).toEqual(['gone', 'index.html'])
    expect([read('index.html'), read('gone')]).toEqual(['old', 'gone'])
    await expect(undoAdoption(adoptionRoot)).rejects.toMatchObject({ code: 'ADOPTION_NOT_FOUND' })
  })

  it('leaves a replacement empty folder alone even if all files have already gone', async () => {
    const { adoptionRoot } = await adopt(new Map(), put(versionFiles, { 'pages/index.html': 'new' }))
    fs.renameSync(path.join(target, 'pages'), path.join(root, 'moved'))
    fs.mkdirSync(path.join(target, 'pages'))
    expect((await previewUndoAdoption(adoptionRoot)).files).toEqual({ restore: [], remove: [], kept: [], blocked: [] })
    await undoAdoption(adoptionRoot)
    expect(listTarget()).toEqual(['pages'])
  })

  it('checks a created folder again after confirmation and counts only successful removals', async () => {
    const { adoptionRoot } = await adopt(new Map(), put(versionFiles, { 'css/theme/a.css': 'new', 'pages/index.html': 'new' }))
    await fs.promises.unlink(path.join(target, 'pages', 'index.html'))
    const result = await undoAdoption(adoptionRoot, () => {
      fs.renameSync(path.join(target, 'pages'), path.join(root, 'moved'))
      fs.mkdirSync(path.join(target, 'pages'))
      put(target, { 'css/mine': 'customer' })
    })
    expect(listTarget()).toEqual(['css', 'css/mine', 'pages'])
    expect(result).toMatchObject({ restored: 1, removed: 1, removedDirectories: 1, blocked: [] })
  })

  it('never assumes a directory belongs to a legacy journal with only path names', async () => {
    const { adoptionRoot, journal } = await adopt(new Map(), put(versionFiles, { 'pages/index.html': 'new' }))
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, directoryIdentities: undefined }))
    await undoAdoption(adoptionRoot)
    expect(listTarget()).toEqual(['pages'])
  })

  it('preserves an empty folder whenever either recorded identity field differs', async () => {
    const { adoptionRoot, journal } = await adopt(new Map(), put(versionFiles, { 'pages/index.html': 'new' }))
    fs.unlinkSync(path.join(target, 'pages', 'index.html'))
    const identity = journal.directoryIdentities!.pages
    const different = fc.oneof(fc.constant('0'), fc.integer().map(String))
    await fc.assert(fc.asyncProperty(fc.constantFrom('number', 'createdAt'), different, async (field, value) => {
      fc.pre(value !== identity[field])
      const directoryIdentities = { pages: { ...identity, [field]: value } }
      fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, directoryIdentities }))
      expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 0, removedDirectories: 0 })
      expect(listTarget()).toEqual(['pages'])
    }), { numRuns: 16 })
  })

  it('does not claim a folder created by the customer between planning and writing', async () => {
    const version = put(versionFiles, { 'pages/index.html': 'new' })
    const adoptionRoot = path.join(root, 'adoptions', 'raced')
    const plan = await planAdoption({ targetRoot: target, displayName: 'Codex', base: new Map(), version, ledger: emptyLedger })
    const rename = fs.promises.rename
    const external = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (String(to) === path.join(adoptionRoot, 'journal.json')) fs.mkdirSync(path.join(target, 'pages'), { recursive: true })
    })
    await applyAdoption({
      adoptionId: 'a', adoptionRoot, targetRoot: target, plan, decisions: keepBoth, ledger: emptyLedger,
      resolveSource: (file) => path.join(versionFiles, file.path),
    })
    external.mockRestore()
    expect(read('pages/index.html')).toBe('new')
    await undoAdoption(adoptionRoot)
    expect(listTarget()).toEqual(['pages'])
  })

  it('leaves files alone on undo when they changed again after the write', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    fs.writeFileSync(path.join(target, 'a'), 'later')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 1, changed: ['a'] })
    expect([read('a'), read('b')]).toEqual(['later', 'old'])
  })

  it('remembers a file named like a built-in property', async () => {
    const version = put(versionFiles, JSON.parse('{"__proto__":"odd","a":"new"}') as Record<string, string>)
    const { adoptionRoot } = await adopt(new Map(), version)
    const saved = await readJournal(adoptionRoot)
    expect(Object.keys(saved?.ledgerAfter.written ?? {}).sort()).toEqual(['__proto__', 'a'])
    const next = await planAdoption({ targetRoot: target, displayName: 'Codex', base: new Map(), version: new Map(), ledger: saved?.ledgerAfter ?? emptyLedger })
    expect(next.deletions.map((deletion) => deletion.relativePath)).toEqual(['__proto__', 'a'])
  })

  it.runIf(process.platform !== 'win32')('flushes the folders it changed before recording the adoption as done', async () => {
    const base = put(target, { gone: 'old' })
    const version = put(versionFiles, { 'pages/deep/a.html': 'new' })
    const order: string[] = []
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'r' && String(file).startsWith(target)) order.push(path.relative(target, String(file)) || '.')
      if (String(file).includes('journal.json')) order.push('journal')
      return open(file, flags, mode)
    })
    await adopt(base, version, emptyLedger, { conflicts: {}, deletePaths: new Set(['gone']) })
    expect(order.slice(order.indexOf('journal') + 1)).toEqual(['.', 'pages/deep', 'pages', 'journal'])
  })

  it('puts everything back when a file in the middle cannot be written', async () => {
    const base = put(target, { a: 'old', b: 'old', c: 'old' })
    const version = put(versionFiles, { a: 'new', b: 'new', c: 'new' })
    const rename = fs.promises.rename
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(target, 'b')) throw Object.assign(new Error('in use'), { code: 'EACCES' })
      return rename(from, to)
    })
    await expect(adopt(base, version)).rejects.toMatchObject({ code: 'FILE_IN_USE' })
    expect(['a', 'b', 'c'].map(read)).toEqual(['old', 'old', 'old'])
    expect(listTarget()).toEqual(['a', 'b', 'c'])
  })

  it('reports a full disk and puts everything back', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const version = put(versionFiles, { a: 'new', b: 'new' })
    const copy = fs.promises.copyFile
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(from) === path.join(versionFiles, 'b')) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return copy(from, to, mode)
    })
    await expect(adopt(base, version)).rejects.toMatchObject({ code: 'INSUFFICIENT_SPACE' })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
  })

  it('stops when the customer saves a file between looking and writing', async () => {
    const base = put(target, { a: 'old' })
    const version = put(versionFiles, { a: 'new' })
    const plan = await planAdoption({ targetRoot: target, displayName: 'Codex', base, version, ledger: emptyLedger })
    fs.writeFileSync(path.join(target, 'a'), 'mine')
    await expect(applyAdoption({
      adoptionId: 'a', adoptionRoot: path.join(root, 'adoptions', 'x'), targetRoot: target, plan, decisions: keepBoth, ledger: emptyLedger,
      resolveSource: (file) => path.join(versionFiles, file.path),
    })).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(read('a')).toBe('mine')
  })

  it('finishes keeping both when the name is already as long as the system allows, also more than once', async () => {
    const letter = process.platform === 'win32' ? '测' : 'a'
    const name = `${letter.repeat(250)}.html`
    const base = put(target, { [name]: 'old' })
    fs.writeFileSync(path.join(target, name), 'mine')
    const copies: string[] = []
    for (const content of ['ai 1', 'ai 2']) {
      const { plan } = await adopt(base, put(versionFiles, { [name]: content }))
      const [{ copyName }] = plan.conflicts
      copies.push(copyName)
      expect(copyName.endsWith('.html')).toBe(true)
      expect(read(copyName)).toBe(content)
    }
    expect(new Set(copies).size).toBe(2)
    expect(read(name)).toBe('mine')
  })

  it('reports a place it cannot look at, and gives up after many copies, instead of searching on', async () => {
    const base = put(target, { 'a.txt': 'old' })
    fs.writeFileSync(path.join(target, 'a.txt'), 'mine')
    const version = put(versionFiles, { 'a.txt': 'ai' })
    const plan = () => planAdoption({ targetRoot: target, displayName: 'Codex', base, version, ledger: emptyLedger })
    const lstat = fs.lstatSync.bind(fs)
    let looked = 0
    let answer = (): unknown => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (!String(file).includes('（Codex')) return lstat(file, options)
      looked += 1
      return answer()
    }) as typeof fs.lstatSync)
    await expect(plan()).rejects.toMatchObject({ code: 'FILE_IN_USE', message: expect.stringContaining('a.txt') })
    expect(looked).toBe(1)
    answer = () => lstat(target)
    await expect(plan()).rejects.toMatchObject({ code: 'STORAGE_FAILED', message: expect.stringContaining('副本过多') })
    expect(looked).toBe(1001)
  })

  it('goes back after losing power halfway, and cleans up the half-written file', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot, journal } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    // 断电那一刻的样子：账本还是 applying，b 没换上，旁边留着半份。
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, phase: 'applying' }))
    fs.writeFileSync(path.join(target, 'b'), 'old')
    const { temporary = '' } = journal.operations.find((operation) => operation.path === 'b') ?? {}
    fs.writeFileSync(path.join(target, temporary), 'ha')
    // 名字一个样、账上没有的，可能是另一个群聊正在写的。
    const other = '.0f8fad5b-d9cb-469f-a165-70867728950e.xingmang.tmp'
    fs.writeFileSync(path.join(target, other), 'other')
    expect((await recoverAdoption(adoptionRoot)).journal?.phase).toBe('reverted')
    expect(listTarget()).toEqual([other, 'a', 'b'])
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
    expect((await readJournal(adoptionRoot))?.phase).toBe('reverted')
  })

  async function powerCut(): Promise<string> {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot, journal } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, phase: 'applying' }))
    fs.writeFileSync(path.join(target, 'b'), 'old')
    return adoptionRoot
  }

  /** 前几次写这个文件时说正被占用，Windows 上文件开着就是这样。 */
  function lockFile(name: string): { release(): void } {
    const rename = fs.promises.rename
    let locked = true
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (locked && String(to) === path.join(target, name)) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    return { release: () => { locked = false } }
  }

  it('keeps trying to go back while the project folder is away', async () => {
    const adoptionRoot = await powerCut()
    const away = path.join(root, 'unplugged')
    fs.renameSync(target, away)
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'applying' }, blocked: ['a', 'b'] })
    fs.renameSync(away, target)
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'reverted' }, blocked: [] })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
  })

  it('does not build an empty project in the old place when the folder is renamed halfway through a write', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const version = put(versionFiles, { a: 'new', b: 'new' })
    const away = path.join(root, 'renamed')
    const { rename } = fs.promises
    const renamed = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (String(to) === path.join(target, 'a')) fs.renameSync(target, away)
    })
    await expect(adopt(base, version)).rejects.toMatchObject({ files: ['a'] })
    renamed.mockRestore()
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readFileSync(path.join(away, 'a'), 'utf8')).toBe('new')
    fs.renameSync(away, target)
    expect(await recoverAdoption(path.join(root, 'adoptions', String(round)))).toMatchObject({ blocked: [], restored: 1 })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
  })

  it('stays unfinished while one file cannot be put back', async () => {
    const adoptionRoot = await powerCut()
    const lock = lockFile('a')
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'applying' }, blocked: ['a'] })
    expect((await readJournal(adoptionRoot))?.phase).toBe('applying')
    lock.release()
    expect((await recoverAdoption(adoptionRoot)).blocked).toEqual([])
    expect(read('a')).toBe('old')
  })

  it('resumes only the confirmed files when a kept file and a blocked backup return after an interruption', async () => {
    const base = put(target, { a: 'old', b: 'old', c: 'old' })
    const { journal, adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new', b: 'new', c: 'new', added: 'new' }))
    const backup = path.join(adoptionRoot, 'backup', journal.operations.find((file) => file.path === 'c')!.backup!)
    fs.writeFileSync(backup, 'unavailable')
    fs.writeFileSync(path.join(target, 'added'), 'mine')
    const record = path.join(adoptionRoot, 'journal.json')
    const first = path.join(target, 'a')
    let interrupted = ''
    const rename = fs.promises.rename
    const cut = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === first) interrupted = fs.readFileSync(record, 'utf8')
      return rename(from, to)
    })
    await undoAdoption(adoptionRoot)
    cut.mockRestore()
    // 回到 b 已恢复、a 还没换上去的那一刻，取实际写入的记录，不猜落盘要等多久。
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
    fs.writeFileSync(record, interrupted)
    fs.writeFileSync(first, 'new')
    // 重新打开前网盘把这两份同步回来了，它们再像写入时的内容，也不在刚才确认的清单里。
    fs.writeFileSync(backup, 'old')
    fs.writeFileSync(path.join(target, 'added'), 'new')
    await recoverAdoption(adoptionRoot)
    expect([read('a'), read('b'), read('c'), read('added')]).toEqual(['old', 'old', 'new', 'new'])
    expect((await previewUndoAdoption(adoptionRoot)).files).toEqual({ restore: ['c'], remove: ['added'], kept: [], blocked: [] })
  })

  it('rejects damaged undo selections instead of treating them as permission to undo every file', async () => {
    const { adoptionRoot, journal } = await adopt(put(target, { a: 'old' }), put(versionFiles, { a: 'new' }))
    for (const indices of [[-1], [1], [0, 0], ['0'], null]) {
      fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, phase: 'undoing', undoSelection: { indices, retry: false } }))
      await expect(recoverAdoption(adoptionRoot)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    }
    expect(read('a')).toBe('new')
  })

  it('does not extend a confirmed cleanup when the original folder reappears after an interruption', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new', b: 'new', 'pages/index.html': 'new' }))
    const pages = path.join(target, 'pages')
    const away = path.join(root, 'away')
    fs.unlinkSync(path.join(pages, 'index.html'))
    fs.renameSync(pages, away)
    const record = path.join(adoptionRoot, 'journal.json')
    const rename = fs.promises.rename
    let interrupted = ''
    const cut = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(target, 'a')) interrupted = fs.readFileSync(record, 'utf8')
      await rename(from, to)
    })
    await undoAdoption(adoptionRoot, ({ files }) => expect(files.removeDirectories).toBeUndefined())
    cut.mockRestore()
    fs.writeFileSync(record, interrupted)
    fs.writeFileSync(path.join(target, 'a'), 'new')
    fs.renameSync(away, pages)
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ restored: 1, removed: 0, removedDirectories: 0, blocked: [] })
    expect(listTarget()).toEqual(['a', 'b', 'pages'])
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
  })

  it('finishes an undo that lost power halfway', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    const rename = fs.promises.rename
    let cut!: ReturnType<typeof vi.spyOn>
    // b is put back first and a second. The power goes only once a is really being replaced: restoring rename any
    // earlier would let this undo run on beside the recovery below, both on the same file.
    await new Promise<void>((lostPower) => {
      cut = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(to) !== path.join(target, 'a')) return rename(from, to)
        lostPower()
        return new Promise(() => undefined)
      })
      void undoAdoption(adoptionRoot)
    })
    cut.mockRestore()
    expect(read('b')).toBe('old')
    expect(listTarget().some((name) => name.endsWith('.tmp'))).toBe(true)
    expect(read('a')).toBe('new')
    expect((await readJournal(adoptionRoot))?.phase).toBe('undoing')
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'undone' }, blocked: [] })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
    expect(listTarget()).toEqual(['a', 'b'])
  })

  it('brings a deleted read-only file back as read-only', async () => {
    const base = put(target, { gone: 'old' })
    const file = path.join(target, 'gone')
    fs.chmodSync(file, 0o444)
    const { adoptionRoot } = await adopt(base, put(versionFiles, {}), emptyLedger, { conflicts: {}, deletePaths: new Set(['gone']) })
    expect(read('gone')).toBeNull()
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 1, blocked: [] })
    expect(read('gone')).toBe('old')
    expect(fs.statSync(file).mode & 0o222).toBe(0)
    fs.chmodSync(file, 0o644)
  })

  it('leaves a link alone that the customer put where a new folder was', async () => {
    const { adoptionRoot } = await adopt(put(target, {}), put(versionFiles, { 'pages/a.html': 'new' }))
    const moved = path.join(root, 'moved')
    fs.renameSync(path.join(target, 'pages'), moved)
    fs.symlinkSync(moved, path.join(target, 'pages'), 'junction')
    await undoAdoption(adoptionRoot)
    expect(fs.lstatSync(path.join(target, 'pages')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(moved, 'a.html'), 'utf8')).toBe('new')
  })

  it('can undo again after a file was in use', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    const lock = lockFile('a')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ changed: [], blocked: ['a'] })
    lock.release()
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ changed: [], blocked: [] })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
  })

  it('resumes an undo interrupted before the first replacement without treating it as a finished adoption', async () => {
    const { journal, adoptionRoot } = await adopt(put(target, { a: 'old' }), put(versionFiles, { a: 'new' }))
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, phase: 'undoing' }))
    const lock = lockFile('a')
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'undoing' }, blocked: ['a'], reason: 'busy' })
    lock.release()
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'undone' }, restored: 1 })
    expect(read('a')).toBe('old')
  })

  it('requires a fresh preview when every backup was unreadable at confirmation', async () => {
    const { journal, adoptionRoot } = await adopt(put(target, { a: 'old' }), put(versionFiles, { a: 'new' }))
    const backup = path.join(adoptionRoot, 'backup', journal.operations[0].backup!)
    fs.writeFileSync(backup, 'unavailable')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 0, blocked: ['a'], journal: { pendingPreview: [0] } })
    fs.writeFileSync(backup, 'old')
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ restored: 0, journal: { phase: 'applied', pendingPreview: [0] } })
    expect(read('a')).toBe('new')
    expect((await previewUndoAdoption(adoptionRoot)).files.restore).toEqual(['a'])
  })

  it('keeps a partially blocked undo and its backup across restarts until the file is free', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot, journal } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    const backup = path.join(adoptionRoot, 'backup', journal.operations.find((file) => file.path === 'a')!.backup!)
    const lock = lockFile('a')
    const result = await undoAdoption(adoptionRoot)
    expect(result).toMatchObject({ restored: 1, blocked: ['a'], journal: { phase: 'undoing' } })
    expect([read('a'), read('b')]).toEqual(['new', 'old'])
    expect(await readJournal(adoptionRoot)).toEqual(result.journal)
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ restored: 0, blocked: ['a'], reason: 'busy' })
    expect((await readJournal(adoptionRoot))?.phase).toBe('undoing')
    expect(fs.readFileSync(backup, 'utf8')).toBe('old')
    lock.release()
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ restored: 1, blocked: [], journal: { phase: 'undone' } })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
  })

  it('keeps the confirmed selection and checks for later edits when resuming a blocked undo', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new', b: 'new', added: 'new' }))
    put(target, { added: 'mine' })
    const lock = lockFile('a')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 1, changed: ['added'], blocked: ['a'] })
    lock.release()
    // 同步软件又放回了原样，客户没同意删的仍不能删。受阻的那份被改过，先等客户确认。
    put(target, { a: 'later', added: 'new' })
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ restored: 0, reason: 'changed', blocked: ['a'] })
    expect(await recoverAdoption(adoptionRoot, { confirmed: true })).toMatchObject({ restored: 0, changed: ['a'], blocked: [], journal: { phase: 'undone' } })
    expect([read('a'), read('b'), read('added')]).toEqual(['later', 'old', 'new'])
  })

  it('keeps files blocked at preview pending a fresh confirmation even after other files recover', async () => {
    const base = put(target, { a: 'old', b: 'old', c: 'old' })
    const { adoptionRoot, journal } = await adopt(base, put(versionFiles, { a: 'new', b: 'new', c: 'new' }))
    const backup = path.join(adoptionRoot, 'backup', journal.operations[2].backup!)
    fs.writeFileSync(backup, 'unavailable')
    const lock = lockFile('a')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({
      restored: 1, blocked: ['c', 'a'], journal: { phase: 'undoing', pendingPreview: [2] },
    })
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 0, blocked: ['c', 'a'] })
    lock.release()
    fs.writeFileSync(backup, 'old')
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({
      restored: 1, blocked: [], journal: { phase: 'applied', pendingPreview: [2] },
    })
    expect(await readJournal(adoptionRoot)).toEqual({ ...journal, pendingPreview: [2] })
    expect((await recoverAdoption(adoptionRoot)).restored).toBe(0)
    expect([read('a'), read('b'), read('c')]).toEqual(['old', 'old', 'new'])
    expect((await previewUndoAdoption(adoptionRoot)).files.restore).toEqual(['c'])
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 1, blocked: [] })
    expect(read('c')).toBe('old')
    expect(await readJournal(adoptionRoot)).toEqual({ ...journal, phase: 'undone' })
  })

  it('records a partial undo blocked only at preview without authorizing the skipped file', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const { adoptionRoot, journal } = await adopt(base, put(versionFiles, { a: 'new', b: 'new' }))
    const backup = path.join(adoptionRoot, 'backup', journal.operations[0].backup!)
    fs.writeFileSync(backup, 'unavailable')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 1, blocked: ['a'] })
    fs.writeFileSync(backup, 'old')
    expect(await readJournal(adoptionRoot)).toEqual({ ...journal, pendingPreview: [0] })
    expect((await recoverAdoption(adoptionRoot, { confirmed: true })).restored).toBe(0)
    expect([read('a'), read('b')]).toEqual(['new', 'old'])
    expect((await previewUndoAdoption(adoptionRoot)).files.restore).toEqual(['a'])
  })

  it('rejects invalid pending previews and overlaps with already confirmed operations', async () => {
    const { adoptionRoot, journal } = await adopt(put(target, { a: 'old' }), put(versionFiles, { a: 'new' }))
    for (const entry of [
      ...[[], [-1], [1], [0, 0], ['0'], null].map((pendingPreview) => ({ pendingPreview })),
      { phase: 'undone', pendingPreview: [0] },
      { phase: 'undoing', pendingPreview: [0] },
      { phase: 'undoing', pendingPreview: [0], undoSelection: { indices: [0], retry: true } },
      { phase: 'undoing', pendingPreview: [0], undoSelection: { indices: [], retry: false } },
    ]) {
      fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, ...entry }))
      await expect(recoverAdoption(adoptionRoot)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    }
    expect(read('a')).toBe('new')
  })

  it('preserves the backup still awaiting preview when the customer keeps a later edit', async () => {
    const base = put(target, { a: 'old', b: 'old', c: 'old' })
    const { adoptionRoot, journal } = await adopt(base, put(versionFiles, { a: 'new', b: 'new', c: 'new' }))
    const backup = path.join(adoptionRoot, 'backup', journal.operations[2].backup!)
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({
      ...journal, phase: 'undoing', undoSelection: { indices: [0, 1], retry: true }, pendingPreview: [2],
    }))
    put(target, { a: 'later', b: 'old' })
    expect((await recoverAdoption(adoptionRoot)).reason).toBe('changed')
    await keepAdoptionAsIs(adoptionRoot)
    expect(await readJournal(adoptionRoot)).toEqual({ ...journal, pendingPreview: [2] })
    expect(fs.readFileSync(backup, 'utf8')).toBe('old')
    expect([read('a'), read('b'), read('c')]).toEqual(['later', 'old', 'new'])
  })

  it('does not count files it never reached as unrestored', async () => {
    const base = put(target, { a: 'old', b: 'old', c: 'old' })
    const version = put(versionFiles, { a: 'new', b: 'new', c: 'new' })
    const rename = fs.promises.rename
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (String(to) === path.join(target, 'a')) fs.writeFileSync(path.join(target, 'c'), 'mine')
    })
    await expect(adopt(base, version)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(['a', 'b', 'c'].map(read)).toEqual(['old', 'old', 'mine'])
  })

  it('names a kept copy so that it never lands on another file of the version', async () => {
    const base = put(target, { 'a.txt': 'old' })
    const version = put(versionFiles, { 'a.txt': 'ai', 'a（codex）.txt': 'own' })
    fs.writeFileSync(path.join(target, 'a.txt'), 'mine')
    const { plan } = await adopt(base, version)
    expect(plan.conflicts[0].copyName.toLowerCase()).not.toBe('a（codex）.txt')
    expect(read('a.txt')).toBe('mine')
    expect(read('a（codex）.txt')).toBe('own')
    expect(read(plan.conflicts[0].copyName)).toBe('ai')
  })

  // 只有不分大小写的磁盘才有这回事。
  it.runIf(process.platform !== 'linux')('keeps the only copy when a file was renamed by case', async () => {
    const base = put(target, { 'Readme.md': 'text' })
    const version = put(versionFiles, { 'readme.md': 'text' })
    const { plan } = await adopt(base, version, emptyLedger, { conflicts: {}, deletePaths: new Set(['Readme.md']) })
    expect(plan.deletions).toEqual([])
    expect(read('readme.md')).toBe('text')
  })

  it.runIf(process.platform !== 'linux')('updates a file that was renamed by case and changed, unless the customer changed it too', async () => {
    const base = put(target, { 'Readme.md': 'old' })
    const version = put(versionFiles, { 'readme.md': 'new' })
    const first = await adopt(base, version, emptyLedger)
    expect(first.plan.conflicts).toEqual([])
    expect(read('readme.md')).toBe('new')
    const later = put(versionFiles, { 'readme.md': 'newer' })
    fs.writeFileSync(path.join(target, 'readme.md'), 'mine')
    expect((await adopt(base, later, first.journal.ledgerAfter)).plan.conflicts).toMatchObject([{ relativePath: 'readme.md', reason: 'edited' }])
  })

  it('goes back in a project folder that was moved to another disk', async () => {
    const base = put(target, { a: 'old', b: 'old' })
    const version = put(versionFiles, { a: 'new', b: 'new' })
    const moved = path.join(root, 'other-disk')
    fs.renameSync(target, moved)
    fs.symlinkSync(moved, target, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    const { adoptionRoot, journal } = await adopt(base, version)
    expect(read('a')).toBe('new')
    expect(await undoAdoption(adoptionRoot)).toMatchObject({ restored: 2, blocked: [] })
    expect([read('a'), read('b')]).toEqual(['old', 'old'])
    fs.writeFileSync(path.join(target, 'a'), 'new')
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, phase: 'applying' }))
    expect(await recoverAdoption(adoptionRoot)).toMatchObject({ journal: { phase: 'reverted' }, blocked: [] })
    expect(read('a')).toBe('old')
  })

  it('changes a read-only file and keeps it read-only', async () => {
    const base = put(target, { a: 'old' })
    fs.chmodSync(path.join(target, 'a'), 0o444)
    const { adoptionRoot } = await adopt(base, put(versionFiles, { a: 'new' }))
    expect(read('a')).toBe('new')
    expect(fs.statSync(path.join(target, 'a')).mode & 0o222).toBe(0)
    await undoAdoption(adoptionRoot)
    expect(read('a')).toBe('old')
    expect(fs.statSync(path.join(target, 'a')).mode & 0o222).toBe(0)
    expect(listTarget()).toEqual(['a'])
  })

  it('has every backup on disk before it touches the first file', async () => {
    const steps: string[] = []
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode)
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        steps.push(String(file).includes(`${path.sep}backup${path.sep}`) ? 'backup' : 'other')
        await sync()
      }
      return handle
    })
    const rename = fs.promises.rename
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.dirname(String(to)) === target) steps.push('replace')
      return rename(from, to)
    })
    await adopt(put(target, { a: 'old', b: 'old' }), put(versionFiles, { a: 'new', b: 'new' }))
    expect(steps.filter((step) => step === 'backup')).toHaveLength(2)
    expect(steps.lastIndexOf('backup')).toBeLessThan(steps.indexOf('replace'))
  })

  it('never writes or deletes version control files', async () => {
    const base = put(target, { '.git': 'gitdir: real', 'sub/.git': 'gitdir: real' })
    const { plan } = await adopt(base, put(versionFiles, { '.git': 'gitdir: other' }))
    expect(plan).toEqual({ writes: [], conflicts: [], deletions: [] })
    expect(read('.git')).toBe('gitdir: real')
  })

  // 不分大小写的磁盘上，另一种写法指的是同一个位置。
  it.runIf(process.platform === 'win32')('does not write when the disk knows the folder by another name', async (context) => {
    const folder = path.join(target, '.settings-folder')
    fs.mkdirSync(folder)
    const listing = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/c', 'dir', '/x', '/a', target], { encoding: 'utf8' })
    const second = /(\S+~\d\S*)\s+\.settings-folder/.exec(listing)?.[1]
    if (second === undefined) return context.skip()
    await expect(adopt(new Map(), put(versionFiles, { [`${second}/a.txt`]: 'x' }))).rejects.toThrow()
    expect(fs.readdirSync(folder)).toEqual([])
  })

  it('plans a large move without comparing every file with every other', async () => {
    const entry = (name: string): FileEntry => ({ path: name, size: 1, sha256: 'a'.repeat(64) })
    const version = new Map(Array.from({ length: 20_000 }, (_, index) => [`new/${index}`, entry(`new/${index}`)] as const))
    const base = new Map([...version, ...Array.from({ length: 2000 }, (_, index) => [`gone-${index}`, entry(`gone-${index}`)] as const)])
    for (let index = 0; index < 2000; index += 1) fs.writeFileSync(path.join(target, `gone-${index}`), 'x')
    const started = performance.now()
    expect((await planAdoption({ targetRoot: target, displayName: 'Codex', base, version, ledger: emptyLedger })).deletions).toHaveLength(2000)
    expect(performance.now() - started).toBeLessThan(5000)
  })

  it('refuses a journal pointing outside the project', async () => {
    const { adoptionRoot, journal } = await adopt(put(target, { a: 'old' }), put(versionFiles, { a: 'new' }))
    fs.writeFileSync(path.join(adoptionRoot, 'journal.json'), JSON.stringify({ ...journal, operations: [{ path: '../secret', before: null, after: null, backup: null }] }))
    await expect(readJournal(adoptionRoot)).rejects.toThrow()
  })

  it('does not write through a link placed in the project', async () => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(target, 'css'), 'junction')
    await expect(adopt(new Map(), put(versionFiles, { 'css/site.css': 'x' }))).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
  })
})

describe('judgePath with random inputs', () => {
  const print = fc.constantFrom(null, 'a', 'b', 'c')
  it('never overwrites or silently deletes what the customer changed', () => {
    fc.assert(fc.property(print, print, print, fc.option(print, { nil: undefined }), fc.option(print, { nil: undefined }), (base, version, target, written, settled) => {
      const verdict = judgePath({ base, version, target, written, settled })
      const touched = target !== base && target !== written
      if (touched) expect(['skip', 'conflict', 'delete-edited']).toContain(verdict)
      if (verdict === 'write' || verdict === 'conflict') expect(version).not.toBeNull()
      if (verdict.startsWith('delete')) expect(version).toBeNull()
    }), { numRuns: 2000 })
  })
})
