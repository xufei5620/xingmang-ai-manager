import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chooseEntryPage, cleanWorkTitle, collectWorkFile, collectWorkFolder, createWebFileResolver, describeWorkFile, parseWorkPackage, readPageTitle, serializeWorkPackage, usesOnlineContent, WorkPackageRejected, type WorkPackage } from './work-package'

describe('work package', () => {
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-work-package-')) })
  afterEach(async () => { await fs.promises.rm(root, { recursive: true, force: true }) })

  // “记账”的 GBK 字节：这份编码 Node 只会读，不会写。
  const gbkTitle = Buffer.from([0xbc, 0xc7, 0xd5, 0xcb])

  function page(html: string | Buffer, more: Record<string, string> = {}): WorkPackage {
    return { entry: 'index.html', files: new Map([['index.html', Buffer.from(html)], ...Object.entries(more).map(([name, text]) => [name, Buffer.from(text)] as const)]) }
  }

  function write(name: string, content: string | Buffer = 'x') {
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

  it('keeps the spelling of imported names and resolves only files collected from that folder', async () => {
    write('index.html', '<img src="img/logo.png">')
    write('Img/Logo.PNG')
    write('.hidden/Logo.PNG')
    const copy = parseWorkPackage(serializeWorkPackage(await collectWorkFolder(root)))
    const resolve = createWebFileResolver(copy.files)
    expect(resolve('img/logo.png')).toBe('Img/Logo.PNG')
    expect(resolve('.HIDDEN/logo.png')).toBeNull()
    expect(copy.files.has('img/logo.png')).toBe(false)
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

  it('says a file is too large, whether it was picked alone or came with a folder', async () => {
    write('index.html', Buffer.alloc(20 * 1024 * 1024 + 1))
    // 只有这一种错会原样告诉客户，别的都是“没有添加成功”。
    const tooLarge = new WorkPackageRejected('内容太大，最多 20 MB')
    await expect(collectWorkFile(path.join(root, 'index.html'))).rejects.toStrictEqual(tooLarge)
    await expect(collectWorkFolder(root)).rejects.toStrictEqual(tooLarge)
    write('index.html', '<p>hi</p>')
    write('video.mp4', Buffer.alloc(20 * 1024 * 1024 + 1))
    await expect(collectWorkFolder(root)).rejects.toStrictEqual(tooLarge)
    // 正好 20 MB 的收得下。
    write('note.html', Buffer.alloc(20 * 1024 * 1024, '<p>hi</p>'))
    await expect(collectWorkFile(path.join(root, 'note.html'))).resolves.toMatchObject({ entry: 'index.html' })
  })

  describe('what is in the file', () => {
    const utf16 = (text: string, order: 'le' | 'be', mark = true) => {
      const bytes = Buffer.from(`${mark ? '\ufeff' : ''}${text}`, 'utf16le')
      return order === 'be' ? bytes.swap16() : bytes
    }
    /** 改了扩展名的别的文件，只留开头和一段压缩过的内容。 */
    const noise = Buffer.from(Array.from({ length: 4_000 }, (_item, index) => (index * index * 31 + index * 7) % 256))
    const starting = (...start: Array<string | number[]>) => Buffer.concat([...start.map((part) => typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part)), noise])

    async function pick(name: string, content: string | Buffer): Promise<string | null> {
      write(name, content)
      return collectWorkFile(path.join(root, name)).then(() => null, (error: unknown) => {
        expect(error).toBeInstanceOf(WorkPackageRejected)
        return (error as Error).message
      })
    }

    it('says an empty file is empty', async () => {
      for (const content of ['', '\r\n  \r\n', '\ufeff', '\ufeff\r\n', '\x1a', utf16('', 'le'), utf16(' \r\n', 'le'), utf16('', 'be'), '\0'.repeat(4_096)]) {
        expect(await pick('空.html', content), JSON.stringify(content)).toBe('这个文件是空的，打不开')
      }
    })

    it('says a renamed picture, document or program is not a page', async () => {
      const others: Record<string, Buffer> = {
        png: starting([0x89], 'PNG\r\n\x1a\n', [0, 0, 0, 13], 'IHDR'), jpg: starting([0xff, 0xd8, 0xff, 0xe0, 0, 16], 'JFIF'), gif: starting('GIF89a'), webp: starting('RIFF', [1, 2, 3, 4], 'WEBPVP8 '),
        pdf: Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj'), docx: starting('PK\x03\x04'), rtf: Buffer.from('{\\rtf1\\ansi hello}'), exe: starting('MZ', [0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 0xff, 0xff, 0, 0]),
        doc: starting([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 0, 0]), mp4: starting([0, 0, 0, 0x20], 'ftypisom', [0, 0, 2, 0]), heic: starting([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0]), mp3: starting('ID3', [3, 0, 0, 0, 0, 0, 0x7f]),
        ico: starting([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0]), encrypted: noise,
        // 一张白色的位图：除了开头，全是一样的字节。
        bmp: Buffer.concat([Buffer.from('BM'), Buffer.from([0x36, 0x10, 0x0e, 0, 0, 0, 0, 0, 0x36, 0, 0, 0, 0x28, 0, 0, 0, 0x80, 2, 0, 0, 0xe0, 1, 0, 0, 1, 0, 24, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.alloc(100_000, 0xff)]),
      }
      expect(await pick('零.html', Buffer.alloc(200_000))).toBe('这个文件不是网页，打不开')
      for (const [name, content] of Object.entries(others)) expect(await pick(`${name}.html`, content), name).toBe('这个文件不是网页，打不开')
    })

    it('takes old pages, unusual encodings and a few words without a single tag', async () => {
      const pages: Record<string, string | Buffer> = {
        gbk: Buffer.concat([Buffer.from('<meta charset="gb2312"><title>'), gbkTitle, Buffer.from('</title>')]), 'gbk words': gbkTitle, big5: Buffer.from([0xb0, 0x4f, 0xb1, 0x62]),
        'utf-8 with a mark': '\ufeff<p>记账</p>', 'utf-16 little': utf16('<p>记账</p>', 'le'), 'utf-16 big': utf16('<p>记账</p>', 'be'), 'utf-16 words': utf16('记账', 'le'), 'utf-16 words, big': utf16('记账', 'be'),
        'utf-16 without a mark': utf16('\r\n<!DOCTYPE html><p>记账</p>', 'le', false), 'utf-16 big without a mark': utf16('<html><p>记账</p>', 'be', false),
        words: '记账', letter: 'a', 'words that look like a picture': 'BMW 汽车保养记录', 'marks at the end': '<p>记账</p>\x1a\0\0', '600 zeros at the end': `<p>记账</p>${'\0'.repeat(600)}`, '4096 zeros at the end': `<p>记账</p>${'\0'.repeat(4_096)}`, 'more zeros than we look at': `<p>记账</p>${'\0'.repeat(200_000)}`, 'utf-16 with zeros at the end': utf16(`<p>记账</p>${'\0'.repeat(4_096)}`, 'le'), 'a stray mark': '记\0账', japanese: Buffer.from([0x1b, 0x24, 0x42, 0x24, 0x22, 0x1b, 0x28, 0x42]),
        svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'starts with many blank lines': `${'\n'.repeat(70_000)}<p>记账</p>`, 'picture inside': `<img src="data:image/png;base64,${'iVBORw0KGgo'.repeat(200)}">`,
      }
      for (const [name, content] of Object.entries(pages)) expect(await pick('page.html', content), name).toBeNull()
    })

    it('looks at the page a folder opens with, not at the others', async () => {
      write('beside.html', '')
      write('index.html', '')
      await expect(collectWorkFolder(root)).rejects.toStrictEqual(new WorkPackageRejected('文件夹里的 index.html 是空的，打不开'))
      write('index.html', starting([0x89], 'PNG\r\n\x1a\n'))
      await expect(collectWorkFolder(root)).rejects.toStrictEqual(new WorkPackageRejected('文件夹里的 index.html 不是网页，打不开'))
      write('index.html', '<p>hi</p>')
      await expect(collectWorkFolder(root)).resolves.toMatchObject({ entry: 'index.html' })
    })

    it('tells the browser about UTF-16 it could not find out by itself, and reads the name', () => {
      const html = '<!DOCTYPE html><html><head><title>记账</title></head></html>'
      for (const [order, encoding] of [['le', 'utf-16le'], ['be', 'utf-16be']] as const) {
        for (const mark of [true, false]) {
          expect(describeWorkFile('index.html', utf16(html, order, mark))).toBe(`text/html; charset=${encoding}`)
          expect(readPageTitle(page(utf16(html, order, mark)), '网页')).toBe('记账')
        }
      }
      expect(describeWorkFile('index.html', Buffer.from(html))).toBe('text/html; charset=utf-8')
    })
  })

  it('reads the name of an old page in its own encoding, and never rewrites the page', async () => {
    const titled = (head: string, title: Buffer) => Buffer.concat([Buffer.from(`${head}<title>`), title, Buffer.from('</title>')])
    for (const head of ['<meta charset="gb2312">', "<META HTTP-EQUIV='Content-Type' CONTENT='text/html; charset=GBK'>", '', '<meta charset="no-such-thing">']) {
      expect(readPageTitle(page(titled(head, gbkTitle)), '网页'), head).toBe('记账')
    }
    // 写着 gb2312、其实存成了 UTF-8 的，按真的来。
    expect(readPageTitle(page('<meta charset="gb2312"><title>记账</title>'), '网页')).toBe('记账')
    expect(readPageTitle(page(titled('<meta charset="big5">', Buffer.from([0xb0, 0x4f, 0xb1, 0x62]))), '网页')).toBe('記帳')
    expect(readPageTitle(page(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<title>记账</title>', 'utf16le')])), '网页')).toBe('记账')
    // 名字读的是前面一段，切在一个字中间也不能当成别的编码。
    expect(readPageTitle(page(`<title>记账</title>${'账'.repeat(40_000)}`), '网页')).toBe('记账')

    const original = titled('<meta charset="gb2312">', gbkTitle)
    write('old.html', original)
    const work = parseWorkPackage(serializeWorkPackage(await collectWorkFile(path.join(root, 'old.html'))))
    expect(work.files.get('index.html')).toEqual(original)
  })

  it('names the encoding only when the file really is in it, and leaves the rest to the page', () => {
    for (const [name, type] of [['a.html', 'text/html'], ['a.htm', 'text/html'], ['a.css', 'text/css'], ['a.js', 'text/javascript'], ['a.mjs', 'text/javascript']] as const) {
      expect(describeWorkFile(name, Buffer.from('记账'))).toBe(`${type}; charset=utf-8`)
      expect(describeWorkFile(name, gbkTitle)).toBe(type)
    }
    expect(describeWorkFile('a.png', gbkTitle)).toBe('image/png')
    expect(describeWorkFile('a.exe', gbkTitle)).toBeNull()
  })

  it('knows a page that needs the internet from one that only links to it', () => {
    const online = [
      '<script src="https://cdn.example.test/vue.js"></script>',
      '<SCRIPT defer SRC=//cdn.example.test/vue.js></SCRIPT>',
      "<link rel='stylesheet' href='https://fonts.example.test/css?family=A'>",
      '<link href="http://a.test/x.css" rel="preload stylesheet">',
      '<img class="a" alt="1 > 0" data-x src="https://a.test/1.png">',
      '<img srcset="https://a.test/1.png 2x, b.png">',
      '<video poster="https://a.test/1.png"></video>',
      '<iframe src="https://map.test/"></iframe>',
      '<style>body{background:url( "https://a.test/1.png")}</style>',
      '<style>@import "https://a.test/x.css";</style>',
      '<div style="background-image:url(//a.test/1.png)"></div>',
      '<script type="module">import { a } from "https://esm.test/a"</script>',
      '<script type="importmap">{"imports":{"a":"https://esm.test/a"}}</script>',
      "<script>await import('https://esm.test/a')</script>",
      '<script>fetch(`https://api.test/v1`)</script>',
      '<script>new WebSocket("wss://a.test")</script>',
      '<script>x.open("GET", "https://a.test")</script>',
      '<script>img.src = "https://a.test/1.png"</script>',
    ]
    for (const html of online) expect(usesOnlineContent(page(html)), html).toBe(true)
    const offline = [
      '<a href="https://a.test/">去看看</a>',
      '<link rel="canonical" href="https://a.test/">',
      '<link rel="preconnect" href="https://a.test/">',
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1.dtd">',
      '<!-- <script src="https://cdn.example.test/vue.js"></script> --><script src="vue.js"></script>',
      '<!-- <img src="https://a.test/1.png">',
      '<script src="/js/a.js"></script><img src="data:image/png;base64,AA//">',
      '<script>// 用法见 https://a.test/\nlocation.href</script>',
      '<p>src="https://a.test/1.png"</p>',
    ]
    for (const html of offline) expect(usesOnlineContent(page(html)), html).toBe(false)
    expect(usesOnlineContent(page('<p>hi</p>', { 'a.css': '@import url(https://a.test/x.css);' }))).toBe(true)
    expect(usesOnlineContent(page('<p>hi</p>', { 'a.js': 'import a from"https://esm.test/a"' }))).toBe(true)
    expect(usesOnlineContent(page('<p>hi</p>', { 'a.json': '{"src":"https://a.test/1.png"}' }))).toBe(false)
  })

  it('counts only what a browser would load, and only looks at the front of a large work', () => {
    const map = '{"imports":{"a":"https://esm.test/a"}}'
    for (const html of [`<script type=importmap>${map}</script>`, `<script async type = 'importmap' data-a="1">${map}</script>`]) expect(usesOnlineContent(page(html)), html).toBe(true)
    // 标签没收尾、importmap 后面没有收尾，浏览器都不会去拿。
    for (const html of [`<script type=importmap ${map}`, `<script type=importmap>${map}`, `<script type="text/plain">${map}</script>`, '<img src="https://a.test/1.png"', '<link rel="canonical" data-rel="stylesheet" href="https://a.test/">']) {
      expect(usesOnlineContent(page(html)), html).toBe(false)
    }
    const online = '<img src="https://a.test/1.png">'
    const megabyte = 1024 * 1024
    expect(usesOnlineContent(page(' '.repeat(megabyte - 100) + online))).toBe(true)
    expect(usesOnlineContent(page(' '.repeat(megabyte) + online))).toBe(false)
    // 旁边的文件再大，要打开的那一页也看得到；整个作品看满份额就不再看。
    const large = (count: number) => Array.from({ length: count }, (_item, index) => [`a${index}.css`, Buffer.alloc(megabyte, ' ')] as const)
    expect(usesOnlineContent({ entry: 'index.html', files: new Map([...large(9), ['index.html', Buffer.from(online)]]) })).toBe(true)
    const last = ['z.html', Buffer.from(online)] as const
    expect(usesOnlineContent({ entry: 'a0.css', files: new Map([...large(3), last]) })).toBe(true)
    expect(usesOnlineContent({ entry: 'a0.css', files: new Map([...large(4), last]) })).toBe(false)
  })

  describe('with content built to be slow', () => {
    const spaces = (start: string, end = '') => (size: number) => Buffer.from(start + ' '.repeat(size - start.length - end.length) + end)
    const repeated = (start: string, piece: string, end = '') => (size: number) => Buffer.concat([Buffer.from(start), Buffer.alloc(size - start.length - end.length, piece), Buffer.from(end)])
    const worst: Readonly<Record<string, (size: number) => Buffer>> = {
      'script tags that never end': repeated('', '<script'),
      'script tags that never end, with a space': repeated('', '<script '),
      'one script tag and spaces': spaces('<script '),
      'one tag that says importmap over and over': repeated('<script ', 'type=importmap '),
      'the same in a tag that ends': repeated('<script ', 'type=importmap ', '></script>'),
      'import maps that never end': repeated('', '<script type=importmap>'),
      'one import map that never ends': repeated('<script type=importmap>', '"a":1,'),
      'a quote that is never closed': repeated('<script a="', 'x '),
      'quotes that do not pair up': repeated('<script ', '"a" \' '),
      'nothing but quotes': repeated('<img ', '"'),
      'comments that never end': repeated('', '<!--'),
      'many empty comments': repeated('', '<!---->'),
      'an import and spaces': spaces('@import'),
      'an import, a quote and spaces': spaces('@import "'),
      'many imports': repeated('', '@import '),
      'many urls': repeated('', 'url( '),
      'from and spaces': spaces('from'),
      'import( and spaces': spaces('import('),
      'fetch( over and over': repeated('', 'fetch ( '),
      '.open and spaces': spaces('.open("GET"'),
      '.src = and spaces': spaces('.src ='),
      'a link with many rels': repeated('<link', ' rel=', '>'),
      'a link with a rel and spaces': spaces('<link rel=', '>'),
      'a style link with an address of spaces': spaces('<link rel=stylesheet href="', '">'),
      'a picture with many addresses': repeated('<img', ' src= ', '>'),
      'titles that never end': repeated('', '<title'),
      'titles without a name': repeated('', '<title>'),
    }

    // 不只看毫秒，慢的电脑上也量得准。内容放大 16 倍：只往前走一遍的约 16 倍，从头找的约 256 倍，拿 96 分开。
    // 不能只放大一倍去比三倍：机器忙的时候大的那份慢得更多，好好的也会过三倍。小的不到一毫秒，抖一下倍数就很大，
    // 所以再让出四分之一秒；写坏了的规则在大的那份上都要一秒以上。
    function expectSteady(what: string, prepare: (size: number) => () => void, small: number): void {
      const runs = [prepare(small), prepare(small * 16)]
      const best = [Infinity, Infinity]
      for (let round = 0; round < 3; round += 1) {
        for (const [index, run] of runs.entries()) {
          const started = performance.now()
          run()
          best[index] = Math.min(best[index], performance.now() - started)
        }
      }
      expect(best[1], `${what}: ${best.map((ms) => ms.toFixed(2)).join(' -> ')} ms`).toBeLessThan(best[0] * 96 + 250)
    }

    const kilobyte = 1024

    it.each(Object.entries(worst))('takes time in proportion to its size: %s', (_what, make) => {
      const look = (size: number) => {
        const work = page(make(size))
        return () => { expect(usesOnlineContent(work)).toBe(false) }
      }
      // 从小的量起，写坏了的规则在小的上就红，不用等大的跑完。再大的只看前面 1 MB，上面那条看过了。
      for (const size of [16 * kilobyte, 64 * kilobyte]) expectSteady(`from ${size / kilobyte} KB`, look, size)
      expectSteady('300 files', (total) => {
        const bytes = make(Math.floor(total / 300))
        const files = new Map(Array.from({ length: 300 }, (_item, index) => [`${index}.${['html', 'css', 'js'][index % 3]}`, bytes] as const))
        return () => { expect(usesOnlineContent({ entry: '0.html', files })).toBe(false) }
      }, 256 * kilobyte)
      expectSteady('the name', (size) => {
        const work = page(make(size))
        return () => { for (let time = 0; time < 5; time += 1) readPageTitle(work, '作品') }
      }, 4 * kilobyte)
    })

    it('takes time in proportion to its size: an old page that never says which encoding', () => {
      expectSteady('spaces after charset', (size) => {
        const work = page(Buffer.concat([repeated('', '<meta ')(240), spaces('charset=')(size), gbkTitle]))
        return () => { for (let time = 0; time < 20; time += 1) readPageTitle(work, '作品') }
      }, 225)
    })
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

describe('web file names with random inputs', () => {
  it('returns only exact or unique case-insensitive matches from the current list', () => {
    const variants = fc.subarray(['logo.png', 'Logo.png', 'LOGO.PNG', 'logo.PNG'])
    fc.assert(fc.property(fc.string(), variants, (directory, names) => {
      const files = new Map(names.map((name) => [`${directory}/${name}`, true] as const))
      const resolve = createWebFileResolver(files)
      for (const name of files.keys()) expect(resolve(name)).toBe(name)
      expect(resolve(`${directory}/LoGo.PnG`)).toBe(names.length === 1 ? `${directory}/${names[0]}` : null)
      expect(resolve(`${directory}/other/logo.png`)).toBeNull()
    }))
  })
})
