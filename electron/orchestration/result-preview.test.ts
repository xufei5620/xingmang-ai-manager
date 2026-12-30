import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openProjectFolder, type ProjectFolder } from '../task-rollback/file-state'
import { buildResultPreview, buildTextResultPreview } from './result-preview'

let base: string
let folder: ProjectFolder
let stop: AbortController

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-result-preview-')))
  fs.mkdirSync(path.join(base, '项目', '网站'), { recursive: true })
  folder = openProjectFolder(path.join(base, '项目'))
  stop = new AbortController()
})

afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

function write(name: string, content = name): void {
  fs.writeFileSync(path.join(folder.real, name), content)
}

describe('teamwork result preview', () => {
  it('reads a listed UTF-8 document within the byte limit, keeping line breaks and indentation', async () => {
    const name = '网站/说明.TXT'
    const text = '  说明\r\n' + 'x'.repeat(128 * 1024 - Buffer.byteLength('\ufeff  说明\r\n'))
    write(name, '\ufeff' + text)
    const prepare = () => buildTextResultPreview(folder, [name], stop.signal, name)
    expect(await prepare()).toEqual({ name: '说明.TXT', format: 'text', text })
    write(name, '\ufeff' + text + '字')
    expect(await prepare()).toBeNull()
    for (const content of [Buffer.from([0xff]), Buffer.from('abc\0def'), Buffer.from(' \t\n')]) {
      fs.writeFileSync(path.join(folder.real, name), content)
      expect(await prepare()).toBeNull()
    }
  })

  it('only previews the listed primary text file, rejecting hidden, linked or untrusted paths', async () => {
    const name = '网站/周报.md'
    write(name, '# 定稿')
    write('.hidden.md')
    write('other.pdf')
    fs.symlinkSync(path.join(folder.real, '网站'), path.join(folder.real, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    for (const other of ['.hidden.md', 'other.pdf', 'alias/周报.md', '网站/../网站/周报.md', './网站/周报.md', path.join(folder.real, name)]) {
      expect(await buildTextResultPreview(folder, [name, other], stop.signal, other), other).toBeNull()
    }
    await fc.assert(fc.asyncProperty(fc.string(), async (other) => {
      if (other !== name) expect(await buildTextResultPreview(folder, [other], stop.signal, name)).toBeNull()
    }))
    fs.linkSync(path.join(folder.real, name), path.join(base, 'other.md'))
    expect(await buildTextResultPreview(folder, [name], stop.signal, name)).toBeNull()
  })

  it('discards document data if the request is cancelled while reading', async () => {
    write('周报.md')
    const prepare = () => buildTextResultPreview(folder, ['周报.md'], stop.signal, '周报.md')
    const pending = prepare()
    stop.abort()
    expect(await pending).toBeNull()
    expect(await prepare()).toBeNull()
  })

  it('serves one snapshot of the changed page and only its listed sibling styles and scripts', async () => {
    const files = ['intro.html', '网站/index.html', '网站/样式.css', '网站/app.js', '网站/mod.mjs', '网站/other.htm', '网站/data.json', 'app.js', '网站/.env.js']
    for (const name of [...files, '网站/private.js']) write(name)
    const request = await buildResultPreview(folder, files, stop.signal)
    expect(request).toMatchObject({ page: '网站/index.html', device: 'desktop', signal: stop.signal })
    if (!request) throw new Error('missing preview')
    const allowed = ['网站/index.html', '网站/样式.css', '网站/app.js', '网站/mod.mjs']
    for (const name of allowed) {
      write(name, 'changed after preview')
      expect(request.hasFile(name)).toBe(true)
      expect(await request.readFile(name)).toEqual(Buffer.from(name))
    }
    for (const name of ['intro.html', '网站/private.js', '网站/other.htm', '网站/data.json', 'app.js', '网站/.env.js', '网站/../app.js']) {
      expect(request.hasFile(name)).toBe(false)
      await expect(request.readFile(name)).rejects.toThrow()
    }
    fc.assert(fc.property(fc.string(), (name) => {
      expect(request.hasFile(name)).toBe(allowed.includes(name))
    }))
  })

  it('skips missing pages, prefers an index and otherwise follows the main result order', async () => {
    for (const name of ['z.html', 'a.htm', '网站/INDEX.HTM']) write(name)
    const files = ['index.html', 'z.html', 'a.htm']
    expect((await buildResultPreview(folder, [...files, '网站/INDEX.HTM'], stop.signal))?.page).toBe('网站/INDEX.HTM')
    expect((await buildResultPreview(folder, files, stop.signal))?.page).toBe('z.html')
  })

  it('uses only the selected result and never substitutes an available index', async () => {
    const files = ['index.html', '网站/report.htm', 'empty.html', 'deleted.html', 'app.js', '.private.html']
    for (const name of ['index.html', '网站/report.htm', 'app.js', '.private.html', 'outside.html']) write(name)
    write('empty.html', '')
    const prepare = (page: string) => buildResultPreview(folder, files, stop.signal, page)
    expect((await prepare('网站/report.htm'))?.page).toBe('网站/report.htm')
    for (const page of ['empty.html', 'deleted.html', 'app.js', '.private.html', 'outside.html', '']) {
      expect(await prepare(page), page).toBeNull()
    }
  })

  it('requires both the referenced script and style to be in the approved sibling snapshot', async () => {
    const page = '网站/index.html'
    const css = '网站/样式.css'
    const script = '网站/app.js'
    write(page, `<LINK href='./%E6%A0%B7%E5%BC%8F.css?v=1' rel="StyleSheet">
      <div id="root"></div><script defer SRC = ./app.js#start></script>`)
    write(css)
    write(script)
    for (const files of [[page, css], [page, script], [page]]) {
      expect(await buildResultPreview(folder, files, stop.signal, page)).toBeNull()
    }
    const request = await buildResultPreview(folder, [page, css, script], stop.signal, page)
    expect(request?.isComplete()).toBe(true)
  })

  it('does not substitute an allowed sibling for an unavailable reference', async () => {
    const files = ['网站/index.html', '网站/app.js', 'app.js']
    for (const name of files) write(name)
    for (const src of ['../app.js', 'https://example.invalid/app.js', 'unknown.mjs', '%zz.js']) {
      write(files[0], `<script type="module" src="${src}"></script>`)
      expect(await buildResultPreview(folder, files, stop.signal), src).toBeNull()
    }
  })

  it('ignores inline content, commented references and unrelated links', async () => {
    write('index.html', `<!-- <link rel="stylesheet" href="draft.css"> -->
      <link rel="icon" href="logo.ico"><style>body { color: red }</style>
      <script data-src="lazy.js">const sample = '<link rel="stylesheet" href="notes.css">'</script>`)
    expect((await buildResultPreview(folder, ['index.html'], stop.signal))?.page).toBe('index.html')
  })

  it.each(['chunk.js', 'modules/lazy.mjs', 'theme.CSS'])('keeps the result incomplete after the page requests missing %s', async (name) => {
    write('index.html')
    const request = await buildResultPreview(folder, ['index.html'], stop.signal)
    if (!request) throw new Error('missing preview')
    expect(request.hasFile('favicon.ico')).toBe(false)
    expect(request.isComplete()).toBe(true)
    expect(request.hasFile(name)).toBe(false)
    expect(request.hasFile('index.html')).toBe(true)
    expect(request.isComplete()).toBe(false)
  })

  it('skips an empty page instead of drawing a blank preview', async () => {
    write('index.html', '')
    write('other.htm')
    expect(await buildResultPreview(folder, ['index.html'], stop.signal)).toBeNull()
    expect((await buildResultPreview(folder, ['index.html', 'other.htm'], stop.signal))?.page).toBe('other.htm')
  })

  it('does not discover a page by scanning the folder or normalizing an unsafe path', async () => {
    write('index.html')
    write('.env.html')
    write('style.css')
    const files = ['style.css', '.env.html', './index.html', '网站/../index.html', path.join(folder.real, 'index.html')]
    expect(await buildResultPreview(folder, files, stop.signal)).toBeNull()
  })

  it('rejects a linked directory even when it points to another page in the same project', async () => {
    write('网站/index.html')
    fs.symlinkSync(path.join(folder.real, '网站'), path.join(folder.real, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await buildResultPreview(folder, ['alias/index.html'], stop.signal)).toBeNull()
  })

  it('rejects hard links in the page and its supporting scripts', async () => {
    write('index.html')
    write('app.js')
    fs.linkSync(path.join(folder.real, 'app.js'), path.join(base, 'other.js'))
    expect(await buildResultPreview(folder, ['index.html', 'app.js'], stop.signal)).toBeNull()
    fs.linkSync(path.join(folder.real, 'index.html'), path.join(base, 'other.html'))
    expect(await buildResultPreview(folder, ['index.html'], stop.signal)).toBeNull()
  })

  it('does not serve files after the project directory becomes a link', async () => {
    write('index.html')
    const moved = path.join(base, 'moved')
    fs.renameSync(folder.real, moved)
    fs.symlinkSync(moved, folder.real, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await buildResultPreview(folder, ['index.html'], stop.signal)).toBeNull()
  })

  it('bounds the page size, total bytes and number of resources', async () => {
    const chunk = 'x'.repeat(2 * 1024 * 1024)
    write('index.html', chunk + 'x')
    expect(await buildResultPreview(folder, ['index.html'], stop.signal)).toBeNull()
    write('index.html')
    const names = Array.from({ length: 41 }, (_, i) => i + '.js')
    for (const name of names) write(name)
    expect(await buildResultPreview(folder, ['index.html', ...names], stop.signal)).toBeNull()
    for (const name of names.slice(0, 4)) write(name, chunk)
    expect(await buildResultPreview(folder, ['index.html', ...names.slice(0, 4)], stop.signal)).toBeNull()
  })

  it('stops preparing on cancellation and revokes an already prepared request', async () => {
    write('index.html')
    const request = await buildResultPreview(folder, ['index.html'], stop.signal)
    if (!request) throw new Error('missing preview')
    const preparing = buildResultPreview(folder, ['index.html'], stop.signal)
    stop.abort()
    expect(await preparing).toBeNull()
    expect(await buildResultPreview(folder, ['index.html'], stop.signal)).toBeNull()
    expect(request.hasFile('index.html')).toBe(false)
    expect(request.isComplete()).toBe(false)
    await expect(request.readFile('index.html')).rejects.toThrow()
  })
})
