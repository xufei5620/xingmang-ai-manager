import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chooseEntryPage, cleanWorkTitle, collectWorkFile, collectWorkFolder, parseWorkPackage, readPageTitle, serializeWorkPackage } from './work-package'

describe('work package', () => {
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-work-package-')) })
  afterEach(async () => { await fs.promises.rm(root, { recursive: true, force: true }) })

  function write(name: string, content = 'x') {
    const target = path.join(root, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }

  it('takes only what a page needs and leaves everything else behind', async () => {
    write('index.html', '<title>记账 &amp; 对账</title>')
    write('js/app.js')
    write('img/a.PNG')
    write('.env', 'KEY=1')
    write('data.xlsx')
    write('node_modules/x/index.js')
    write('.git/index.html')
    const work = await collectWorkFolder(root)
    expect(work.entry).toBe('index.html')
    expect([...work.files.keys()].sort()).toEqual(['img/a.PNG', 'index.html', 'js/app.js'])
    expect(readPageTitle(work, 'folder')).toBe('记账 & 对账')
    const again = parseWorkPackage(serializeWorkPackage(work))
    expect([...again.files].map(([name, bytes]) => [name, bytes.toString()])).toEqual([...work.files].map(([name, bytes]) => [name, bytes.toString()]))
  })

  it('refuses a folder without a clear page to open', async () => {
    await expect(collectWorkFolder(root)).rejects.toThrow('没有找到要打开的网页')
    write('a.html')
    expect((await collectWorkFolder(root)).entry).toBe('a.html')
    write('b.html')
    await expect(collectWorkFolder(root)).rejects.toThrow('没有找到要打开的网页')
    expect(chooseEntryPage(['a.html', 'Index.HTML', 'sub/index.html'])).toBe('Index.HTML')
    expect(chooseEntryPage(['sub/index.html'])).toBeNull()
  })

  it('refuses links that would bring in files from somewhere else', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-work-outside-'))
    try {
      fs.writeFileSync(path.join(outside, 'secret.html'), 'secret')
      write('index.html')
      fs.symlinkSync(outside, path.join(root, 'linked'), 'junction')
      await expect(collectWorkFolder(root)).rejects.toThrow('链接到别处')
      fs.unlinkSync(path.join(root, 'linked'))
      fs.linkSync(path.join(outside, 'secret.html'), path.join(root, 'hard.html'))
      await expect(collectWorkFolder(root)).rejects.toThrow()
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true })
    }
  })

  it('takes a single page by itself and only a page', async () => {
    write('note.html', '<p>hi</p>')
    write('beside.js')
    const work = await collectWorkFile(path.join(root, 'note.html'))
    expect([...work.files.keys()]).toEqual(['index.html'])
    expect(readPageTitle(work, 'note')).toBe('note')
    write('note.exe')
    await expect(collectWorkFile(path.join(root, 'note.exe'))).rejects.toThrow('请选择网页文件')
  })

  it('rejects a stored copy that names files outside itself', () => {
    const stored = (files: unknown, entry = 'index.html') => JSON.stringify({ version: 1, entry, files })
    for (const name of ['../x.js', 'a/../../x.js', '/x.js', 'C:x.js', 'a\\b.js', '']) {
      expect(() => parseWorkPackage(stored({ 'index.html': '', [name]: '' })), name).toThrow('作品文件格式错误')
    }
    expect(() => parseWorkPackage(stored({ 'a.html': '' }))).toThrow('作品文件格式错误')
    expect(() => parseWorkPackage(stored({ 'index.html': 1 }))).toThrow('作品文件格式错误')
  })

  it('keeps names short and free of tricks', () => {
    expect(cleanWorkTitle(' a\u202Eb\n\tc ', '网页')).toBe('a b c')
    expect(cleanWorkTitle('\u0000', '网页')).toBe('网页')
    expect([...cleanWorkTitle('字'.repeat(80), '网页')]).toHaveLength(40)
  })
})
