import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { readAttribute, readMarkup } from './markup'
import { createWebReader, htmlToText, isAllowedByRobots, isPublicAddress, parseSiteAddress, type WebAnswer } from './web-reader'

const signal = new AbortController().signal
const limits = { articles: 20, textLength: 1_500, now: Date.parse('2026-12-24T00:00:00Z') }
const html = (body: string, headers: Record<string, string> = {}): WebAnswer => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body: Buffer.from(body) })
const missing: WebAnswer = { status: 404, headers: {}, body: Buffer.alloc(0) }
const words = '这是一段足够长的正文，用来说明这篇文章讲了什么内容，里面没有别的东西，只是凑够字数。'.repeat(8)

function setup(pages: Record<string, WebAnswer>, addresses: Record<string, string[]> = {}) {
  const asked: string[] = []
  const web = createWebReader({
    resolve: async (host) => (addresses[host] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    async send(url) {
      asked.push(url.href)
      return pages[url.href] ?? missing
    },
  })
  return { web, asked }
}

describe('web reader', () => {
  it('accepts ordinary sites only', () => {
    expect(parseSiteAddress('example.com')?.href).toBe('https://example.com/')
    expect(parseSiteAddress('http://news.example.com/a')?.href).toBe('https://news.example.com/a')
    for (const address of ['localhost', '192.168.1.1', 'https://[::1]/', 'example.com:8080', 'file:///etc/passwd', 'https://a:b@example.com', 'router.local', 'javascript:alert(1)', '例子', '']) expect(parseSiteAddress(address), address).toBeNull()
  })

  it('knows which addresses are on the inside', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.9', '169.254.169.254', '100.64.1.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '2002:7f00:1::', '0.0.0.0']) expect(isPublicAddress(address), address).toBe(false)
    for (const address of ['93.184.216.34', '198.18.0.5', '2606:4700::1111']) expect(isPublicAddress(address), address).toBe(true)
  })

  it('does not connect when any of the addresses is on the local network', async () => {
    const { web, asked } = setup({}, { 'example.com': ['93.184.216.34', '192.168.1.1'] })
    await expect(web.readPage('example.com', 100, signal)).rejects.toThrow('无法读取 example.com')
    expect(asked).toEqual([])
  })

  it('does not follow a redirect to another site or to the local network', async () => {
    for (const location of ['https://evil.example/x', 'http://192.168.1.1/']) {
      const { web, asked } = setup({ 'https://example.com/': { status: 302, headers: { location }, body: Buffer.alloc(0) } })
      await expect(web.readPage('example.com', 100, signal)).rejects.toThrow()
      expect(asked.every((url) => url.startsWith('https://example.com/'))).toBe(true)
    }
  })

  it('reads the feed of a site and only follows links on that site', async () => {
    const item = (title: string, link: string, date: string, text = words) => `<item><title>${title}</title><link>${link}</link><pubDate>${date}</pubDate><description><![CDATA[<p>${text}</p>]]></description></item>`
    const { web, asked } = setup({
      'https://example.com/': html('<head><link rel="alternate" type="application/rss+xml" href="/feed"></head>'),
      'https://example.com/feed': { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: Buffer.from(`<rss><channel>${item('新的', 'https://example.com/1', 'Wed, 23 Dec 2026 00:00:00 GMT')}${item('别人的', 'https://evil.example/2', 'Wed, 23 Dec 2026 00:00:00 GMT')}${item('旧的', 'https://example.com/3', 'Wed, 01 Jan 2025 00:00:00 GMT')}</channel></rss>`) },
    })
    expect((await web.collect('example.com', limits, signal)).map(({ title, url }) => [title, url])).toEqual([['新的', 'https://example.com/1']])
    expect(asked.some((url) => url.includes('evil'))).toBe(false)
  })

  it('still reads the page when robots.txt never answers', async () => {
    const timers: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const timer = new AbortController()
      timers.push(timer)
      return timer.signal
    })
    try {
      const web = createWebReader({
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        async send(url) {
          if (url.pathname !== '/robots.txt') return html(`<title>公开</title><p>${words}</p>`)
          for (const timer of timers) timer.abort(new Error('到时间了'))
          throw new Error('到时间了')
        },
      })
      expect((await web.readPage('example.com', 500, signal)).title).toBe('公开')
    } finally {
      timeout.mockRestore()
    }
  })

  it('checks robots.txt again wherever a redirect leads', async () => {
    const robots: WebAnswer = { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('User-agent: *\nDisallow: /private') }
    const { web, asked } = setup({
      'https://example.com/robots.txt': robots,
      'https://www.example.com/robots.txt': robots,
      'https://example.com/public': { status: 302, headers: { location: '/private' }, body: Buffer.alloc(0) },
      'https://example.com/other': { status: 302, headers: { location: 'https://www.example.com/private' }, body: Buffer.alloc(0) },
      'https://example.com/moved': { status: 302, headers: { location: '/open' }, body: Buffer.alloc(0) },
      'https://example.com/open': html(`<title>公开</title><p>${words}</p>`),
    })
    await expect(web.readPage('example.com/public', 500, signal)).rejects.toThrow('无法读取 example.com')
    await expect(web.readPage('example.com/other', 500, signal)).rejects.toThrow('无法读取 example.com')
    expect(asked.filter((url) => url.endsWith('/private'))).toEqual([])
    expect((await web.readPage('example.com/moved', 500, signal)).title).toBe('公开')
  })

  it('reads article links when there is no feed, and respects robots.txt', async () => {
    const { web, asked } = setup({
      'https://example.com/robots.txt': { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('User-agent: *\nDisallow: /private') },
      'https://example.com/': html('<a href="/a">一篇标题足够长的文章</a><a href="/private/b">另一篇标题足够长的文章</a><a href="/about">关于</a>'),
      'https://example.com/a': html(`<nav>导航</nav><article><p>${words}</p></article><aside>推荐</aside>`),
    })
    const articles = await web.collect('example.com', limits, signal)
    expect(articles).toHaveLength(1)
    expect(articles[0]!.text).not.toMatch(/导航|推荐/)
    expect(asked).not.toContain('https://example.com/private/b')
  })

  it('stops waiting for a name lookup that never answers', async () => {
    const web = createWebReader({ resolve: () => new Promise(() => undefined), send: async () => missing })
    const stopped = new AbortController()
    const reading = web.readPage('example.com', 100, stopped.signal)
    stopped.abort(new Error('客户停下'))
    await expect(reading).rejects.toThrow('客户停下')
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('到时间了')))
    try {
      await expect(web.readPage('example.com', 100, signal)).rejects.toThrow('无法读取 example.com')
    } finally {
      timeout.mockRestore()
    }
  })

  it('records addresses that can be opened again', async () => {
    const { web } = setup({
      'https://example.com/': html(String.raw`<a href="/a?x=1\2">一篇标题足够长的文章</a>`),
      'https://example.com/a?x=1%5C2': html(`<article><p>${words}</p></article>`),
    })
    const [article] = await web.collect('example.com', limits, signal)
    expect(article!.url).toBe('https://example.com/a?x=1%5C2')
    expect(parseSiteAddress(article!.url)?.href).toBe(article!.url)
  })

  it('gives up on a page that unpacks into something huge', async () => {
    const { web } = setup({ 'https://example.com/': { status: 200, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024, 97)) } })
    await expect(web.readPage('example.com', 100, signal)).rejects.toThrow('无法读取')
  })

  it('applies the longest robots rule and is not slowed down by a hostile one', () => {
    expect(isAllowedByRobots('User-agent: *\nDisallow: /a\nAllow: /a/b', '/a/b/c')).toBe(true)
    expect(isAllowedByRobots('User-agent: *\nDisallow: /*.pdf$', '/x.pdf')).toBe(false)
    const start = Date.now()
    isAllowedByRobots(`User-agent: *\nDisallow: /${'*a'.repeat(5_000)}$`, `/${'a'.repeat(20_000)}b`)
    expect(Date.now() - start).toBeLessThan(1_000)
  })

  it('reads 5,000 robots rules for many agents in linear time', () => {
    const agents = Array.from({ length: 2_500 }, (_, index) => `User-agent: bot${index}`).join('\n')
    const rules = `${'Disallow: /private\n'.repeat(2_498)}Allow: /private/open\n`
    const start = process.cpuUsage()
    expect(isAllowedByRobots(`User-agent: *\n${agents}\n${rules}`, '/private/x')).toBe(false)
    expect(isAllowedByRobots(`${agents}\nUser-agent: *\n${rules}`, '/private/open')).toBe(true)
    expect(isAllowedByRobots(`User-agent: *\n${`Disallow: /*b${'a'.repeat(400)}\n`.repeat(4_999)}`, `/${'a'.repeat(1_900)}`)).toBe(false)
    expect(process.cpuUsage(start).user).toBeLessThan(1_000_000)
  })

  it.each([
    ['a tag full of names without values', `<a ${'x '.repeat(1_000_000)}>`],
    ['one endless name', `<a ${'x'.repeat(2_000_000)}>`],
    ['one endless gap', `<a x${' '.repeat(2_000_000)}y>`],
    ['quotes that never pair up', `<a ${`x=' y= `.repeat(250_000)}'">`],
    ['many small links', '<a href=/1>'.repeat(180_000)],
  ])('reads a 2 MB page in linear time: %s', (_, html) => {
    const start = process.cpuUsage()
    for (const token of readMarkup(html, true)) if (token.type === 'open') readAttribute(token.attributes, 'href')
    htmlToText(html)
    expect(process.cpuUsage(start).user).toBeLessThan(1_000_000)
  })

  it('reads attributes however they are written', () => {
    const tag = `a disabled HREF = '/1?a=b' title="x &amp; 'y'" rel=next data-x=`
    expect(['href', 'title', 'rel', 'disabled', 'data-x'].map((name) => readAttribute(tag, name))).toEqual(['/1?a=b', "x & 'y'", 'next', null, null])
  })

  it('leaves scripts and styles out of the text', () => {
    expect(htmlToText('<style>a{}</style><p>你好</p><script>alert("<p>坏</p>")</script>')).toBe('你好')
  })
})
