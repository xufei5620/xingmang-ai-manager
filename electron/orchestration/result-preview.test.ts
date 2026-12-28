import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openProjectFolder, type ProjectFolder } from '../task-rollback/file-state'
import { buildResultPreview } from './result-preview'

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
    await expect(request.readFile('index.html')).rejects.toThrow()
  })
})
