import dns from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import https from 'node:https'
import net from 'node:net'
import zlib from 'node:zlib'
import { BotStepError } from './bot-errors'
import { readAttribute, readMarkup } from './markup'

export interface WebAnswer {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

export interface WebAddress {
  readonly address: string
  readonly family: number
}

export interface WebReaderOptions {
  readonly resolve?: (hostname: string) => Promise<readonly WebAddress[]>
  /** 只连给它的那个地址，不再自己解析域名，也不跟跳转。 */
  readonly send?: (url: URL, address: WebAddress, signal: AbortSignal, maximumBytes: number) => Promise<WebAnswer>
}

export interface Article {
  readonly url: string
  readonly title: string
  readonly text: string
}

export interface WebReader {
  /** 一个网站近期的文章：有订阅源就用订阅源，没有就读页面上的文章链接。只读这个网站自己的页面。 */
  collect(address: string, limits: { readonly articles: number; readonly textLength: number; readonly now: number }, signal: AbortSignal): Promise<readonly Article[]>
  /** 只读这一页。 */
  readPage(address: string, textLength: number, signal: AbortSignal): Promise<Article>
}

const timeoutMs = 15_000
const pageBytes = 2 * 1024 * 1024
const maximumRedirects = 3
const parallelPages = 4
const recentMs = 14 * 86_400_000
const userAgent = 'Mozilla/5.0 (compatible; XingmangReader/1.0)'
const step = '读取网页'

const privateAddresses = new net.BlockList()
// 198.18.0.0/15 不在里面：不少客户的网络软件把所有域名都解析到这一段，拦了他们就全读不到。证书照样核对。
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) privateAddresses.addSubnet(address, prefix, 'ipv4')
// 这几段里面还能再包一个 IPv4 地址，或者只是写文档用的。
for (const [address, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]] as const) privateAddresses.addSubnet(address, prefix, 'ipv6')
const publicIpv6 = new net.BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !privateAddresses.check(address, 'ipv4')
  return net.isIPv6(address) && !address.includes('%') && publicIpv6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6')
}

/** 客户填的网址。只收普通网站的 HTTPS 地址，认不出来返回 null。 */
/** 网站页面里的链接最长多少字，存的时候和点开的时候都按它。 */
export const maximumLinkLength = 2_000

export function parseSiteAddress(value: string, maximumLength = 500): URL | null {
  const text = value.trim()
  if (text === '' || text.length > maximumLength || /[\s\\\u0000-\u001f]/.test(text)) return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/:]+:\d/.test(text) ? text.replace(/^http:/i, 'https:') : `https://${text}`)
    return isAllowedUrl(url) ? url : null
  } catch {
    return null
  }
}

function isAllowedUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === ''
    && net.isIP(host.replace(/^\[|\]$/g, '')) === 0 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)
    && !/\.(?:local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid)$/.test(host)
}

function siteOf(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '')
}

export function isSameSite(first: URL, second: URL): boolean {
  return siteOf(first.hostname) === siteOf(second.hostname)
}

function resolveLink(base: URL, link: string | null): URL | null {
  if (link === null || link.length > maximumLinkLength) return null
  try {
    const url = new URL(link, base)
    if (url.protocol === 'http:') url.protocol = 'https:'
    url.hash = ''
    // 问号后面的反斜杠不会自动换，留着点开时认不出。
    if (url.search.includes('\\')) url.search = url.search.replaceAll('\\', '%5C')
    // 带中文的网址写成标准样子会变长好几倍，所以换好以后再量一次。
    return isAllowedUrl(url) && url.href.length <= maximumLinkLength && isSameSite(base, url) ? url : null
  } catch {
    return null
  }
}

function sendRequest(url: URL, { address, family }: WebAddress, signal: AbortSignal, maximumBytes: number): Promise<WebAnswer> {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'GET', signal, agent: false,
      headers: { 'User-Agent': userAgent, Accept: 'text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,text/plain;q=0.8', 'Accept-Encoding': 'gzip, deflate, br', 'Accept-Language': 'zh-CN,zh;q=0.9' },
      // 连的就是刚才核对过的那个地址。再解析一次的话，对方可以第二次换成局域网地址。
      lookup: (_host, options, callback) => {
        if (options.all) callback(null, [{ address, family }])
        else callback(null, address, family)
      },
    }, (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maximumBytes) request.destroy(new Error('页面太大'))
        else chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }))
    })
    request.on('error', reject)
    request.end()
  })
}

function unpack({ headers, body }: WebAnswer): Buffer {
  const limits = { maxOutputLength: pageBytes }
  switch ((headers['content-encoding'] ?? '').trim().toLowerCase()) {
    case '': case 'identity': return body
    case 'gzip': case 'x-gzip': return zlib.gunzipSync(body, limits)
    case 'deflate': return zlib.inflateSync(body, limits)
    case 'br': return zlib.brotliDecompressSync(body, limits)
    default: throw new Error('页面的压缩方式不认识')
  }
}

function decodeBody(body: Buffer, contentType: string): string {
  const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /(?:charset|encoding)\s*=\s*["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1]
  try {
    return new TextDecoder(declared ?? 'utf-8').decode(body)
  } catch {
    return new TextDecoder('utf-8').decode(body)
  }
}

/** * 可以是任意几个字，$ 只在末尾有意义。一段一段往后找，不用正则，免得对方写出跑不完的规则。 */
function matchesRule(path: string, rule: string): boolean {
  const anchored = rule.endsWith('$')
  const parts = (anchored ? rule.slice(0, -1) : rule).split('*')
  let position = 0
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!path.startsWith(part)) return false
      position = part.length
    } else if (anchored && index === parts.length - 1) {
      return path.length - part.length >= position && path.endsWith(part)
    } else {
      const found = path.indexOf(part, position)
      if (found < 0) return false
      position = found + part.length
    }
  }
  return !anchored || position === path.length
}

const maximumRuleWork = 200_000_000

/** 照网站写的 robots.txt。越长的规则越优先，一样长算允许。规则多到算不过来的，当作不允许。 */
export function isAllowedByRobots(robots: string, path: string): boolean {
  // 只留跟星芒有关的两组，别家的规则再多也不占地方。
  const groups = { own: null as RobotsRule | null, all: null as RobotsRule | null }
  const named = { own: false, all: false }
  let agents = new Set<'own' | 'all'>()
  let readingRules = false
  let work = 0
  for (const line of robots.split(/\r?\n/).slice(0, 5_000)) {
    const match = /^\s*(user-agent|allow|disallow)\s*:\s*([^#]*)/i.exec(line)
    if (!match) continue
    const value = match[2]!.trim()
    if (match[1]!.toLowerCase() === 'user-agent') {
      if (readingRules) agents = new Set()
      readingRules = false
      const agent = value.toLowerCase()
      if (agent === 'xingmangreader') agents.add('own')
      else if (agent === '*') agents.add('all')
      continue
    }
    readingRules = true
    if (value === '' || agents.size === 0) continue
    for (const agent of agents) named[agent] = true
    if (value.includes('*')) work += value.length * path.length
    if (work > maximumRuleWork) return false
    if (!matchesRule(path, value)) continue
    const rule = { allow: match[1]!.toLowerCase() === 'allow', length: value.length }
    for (const agent of agents) {
      const best = groups[agent]
      if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) groups[agent] = rule
    }
  }
  return (named.own ? groups.own : groups.all)?.allow ?? true
}

interface RobotsRule {
  readonly allow: boolean
  readonly length: number
}

interface FeedItem {
  readonly title: string
  readonly link: string | null
  readonly date: number
  readonly text: string
}

export function htmlToText(html: string): string {
  const skipped = new Set(['nav', 'header', 'footer', 'aside', 'form', 'button', 'select', 'head', 'iframe', 'figure'])
  const blocks = new Set(['p', 'div', 'br', 'li', 'tr', 'section', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote'])
  let depth = 0
  let text = ''
  for (const token of readMarkup(html, true)) {
    if (token.type === 'text') {
      if (depth === 0) text += token.text
    } else if (skipped.has(token.name)) {
      if (token.type === 'close') depth = Math.max(0, depth - 1)
      else if (!token.closed) depth += 1
    } else if (blocks.has(token.name)) text += '\n'
  }
  return text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim()
}

/** 有正文标签就只看正文，免得把推荐阅读也算进来。 */
function readArticlePage(html: string): { title: string; text: string } {
  let title = ''
  let inTitle = false
  for (const token of readMarkup(html, true)) {
    if (token.type === 'open' && token.name === 'title') inTitle = true
    else if (token.type === 'close' && token.name === 'title') break
    else if (token.type === 'text' && inTitle) title += token.text
  }
  for (const name of ['article', 'main']) {
    const start = html.search(new RegExp(`<${name}[\\s>]`, 'i'))
    const end = html.toLowerCase().lastIndexOf(`</${name}`)
    if (start >= 0 && end > start) {
      const text = htmlToText(html.slice(start, end))
      if (text.length >= 200) return { title: title.trim(), text }
    }
  }
  return { title: title.trim(), text: htmlToText(html) }
}

export function parseFeed(xml: string): readonly FeedItem[] | null {
  if (!/<(?:\w+:)?(?:rss|feed|rdf)[\s>]/i.test(xml.slice(0, 5_000))) return null
  const items: FeedItem[] = []
  let current: { title: string; link: string | null; date: string; summary: string; content: string } | null = null
  let field = ''
  for (const token of readMarkup(xml)) {
    if (token.type === 'open') {
      if (token.name === 'item' || token.name === 'entry') current = { title: '', link: null, date: '', summary: '', content: '' }
      else if (current) {
        if (token.name === 'link') {
          const target = readAttribute(token.attributes, 'href')
          if (target !== null && (readAttribute(token.attributes, 'rel') ?? 'alternate') === 'alternate') current.link = target
        }
        if (!token.closed) field = token.name
      }
    } else if (token.type === 'close') {
      field = ''
      if ((token.name === 'item' || token.name === 'entry') && current) {
        const { title, link, date, summary, content } = current
        items.push({ title: htmlToText(title), link: link?.trim() ?? null, date: Date.parse(date.trim()), text: htmlToText(content || summary) })
        current = null
        if (items.length >= 200) break
      }
    } else if (current) {
      if (field === 'title') current.title += token.text
      else if (field === 'link') current.link = (current.link ?? '') + token.text
      else if (field === 'pubdate' || field === 'date' || field === 'published' || field === 'updated') current.date ||= token.text
      else if (field === 'encoded' || field === 'content') current.content += token.text
      else if (field === 'description' || field === 'summary') current.summary += token.text
    }
  }
  return items
}

function findFeedLink(html: string, base: URL): URL | null {
  for (const token of readMarkup(html, true)) {
    if (token.type !== 'open' || token.name !== 'link') continue
    if (/(?:rss|atom)\+xml/i.test(readAttribute(token.attributes, 'type') ?? '') && /alternate/i.test(readAttribute(token.attributes, 'rel') ?? '')) {
      const url = resolveLink(base, readAttribute(token.attributes, 'href'))
      if (url) return url
    }
  }
  return null
}

function findArticleLinks(html: string, base: URL): readonly { url: URL; title: string }[] {
  const found = new Map<string, { url: URL; title: string }>()
  let url: URL | null = null
  let title = ''
  for (const token of readMarkup(html, true)) {
    if (token.type === 'open' && token.name === 'a') {
      url = resolveLink(base, readAttribute(token.attributes, 'href'))
      title = ''
    } else if (token.type === 'text' && url) title += token.text
    else if (token.type === 'close' && token.name === 'a' && url) {
      const text = title.replace(/\s+/g, ' ').trim()
      // 栏目、登录这类链接都很短，文章标题很少短于 8 个字。
      if (text.length >= 8 && url.pathname.length > 1 && url.href !== base.href && !found.has(url.href)) found.set(url.href, { url, title: text.slice(0, 200) })
      url = null
    }
  }
  return [...found.values()]
}

/** 查网址对应的地址这一步停不下来，所以到时间就不等它了。 */
function untilAborted<TResult>(work: Promise<TResult>, signal: AbortSignal): Promise<TResult> {
  return new Promise((resolve, reject) => {
    function onAbort(): void {
      reject(signal.reason)
    }
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function createWebReader(options: WebReaderOptions = {}): WebReader {
  const resolve = options.resolve ?? ((hostname: string) => dns.lookup(hostname, { all: true }))
  const send = options.send ?? sendRequest

  async function fetchText(start: URL, signal: AbortSignal, assertReadable?: (url: URL) => Promise<void>): Promise<{ url: URL; text: string; contentType: string; status: number }> {
    let url = start
    for (let redirects = 0; ; redirects += 1) {
      if (!isAllowedUrl(url)) throw new Error('网址不能读取')
      // 跳转到的每一处都要看，不然能从允许读的页面绕到不允许读的。
      await assertReadable?.(url)
      // 看 robots.txt 另有自己的时限，等它的时间不算在读这一页里。
      const limited = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      const addresses = await untilAborted(resolve(url.hostname), limited)
      // 有一个是局域网地址就整个不连，不挑剩下的。
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) throw new Error('网址指向本机或局域网')
      const answer = await send(url, addresses[0]!, limited, pageBytes)
      if (answer.status >= 300 && answer.status < 400 && answer.status !== 304) {
        const next = resolveLink(url, answer.headers.location ?? null)
        if (!next || redirects >= maximumRedirects) throw new Error('跳转到了别的网站')
        url = next
        continue
      }
      const contentType = answer.headers['content-type'] ?? ''
      const readable = answer.status === 200 && /^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|rss\+xml|atom\+xml|rdf\+xml|xml))\b/i.test(contentType.trim())
      return { url, contentType, status: answer.status, text: readable ? decodeBody(unpack(answer), contentType) : '' }
    }
  }

  /** 一次运行里每个网站只看一次 robots.txt。没有这个文件就是都能读。 */
  function createSession(signal: AbortSignal) {
    const robots = new Map<string, Promise<string>>()
    async function assertReadable(url: URL): Promise<void> {
      const known = robots.get(url.host) ?? fetchText(new URL('/robots.txt', url), signal).then(({ text }) => text, () => '')
      robots.set(url.host, known)
      if (!isAllowedByRobots(await known, url.pathname + url.search)) throw new Error('这个网站不允许自动读取')
      signal.throwIfAborted()
    }
    return async function open(url: URL): Promise<{ url: URL; text: string }> {
      const page = await fetchText(url, signal, assertReadable)
      if (page.text === '') throw new Error('没有读到内容')
      return page
    }
  }

  function requireAddress(address: string): URL {
    const url = parseSiteAddress(address)
    if (!url) throw new BotStepError('other', step, '网址不能读取')
    return url
  }

  async function openFirst(open: (url: URL) => Promise<{ url: URL; text: string }>, address: string, signal: AbortSignal) {
    const url = requireAddress(address)
    try {
      return await open(url)
    } catch {
      signal.throwIfAborted()
      throw new BotStepError('other', step, `无法读取 ${siteOf(url.hostname)}，请确认这台电脑能直接访问`)
    }
  }

  return {
    async readPage(address, textLength, signal) {
      const { url, text } = await openFirst(createSession(signal), address, signal)
      const feed = parseFeed(text)
      if (feed) return { url: url.href, title: siteOf(url.hostname), text: feed.map((item) => `${item.title}\n${item.text}`).join('\n\n').slice(0, textLength) }
      const page = readArticlePage(text)
      return { url: url.href, title: page.title || siteOf(url.hostname), text: page.text.slice(0, textLength) }
    },

    async collect(address, { articles: maximum, textLength, now }, signal) {
      const open = createSession(signal)
      const page = await openFirst(open, address, signal)
      let base = page.url
      let feed = parseFeed(page.text)
      if (!feed) {
        const link = findFeedLink(page.text, base)
        const found = link && await open(link).catch(() => null)
        signal.throwIfAborted()
        feed = found ? parseFeed(found.text) : null
        if (found && feed) base = found.url
      }
      const candidates = feed
        ? feed.filter(({ date }) => Number.isNaN(date) || now - date < recentMs).flatMap(({ title, link, text }) => {
          const url = resolveLink(base, link)
          return url && title ? [{ url, title, text }] : []
        })
        : findArticleLinks(page.text, base).map((link) => ({ ...link, text: '' }))
      const queue = candidates.slice(0, maximum).entries()
      const articles: (Article | null)[] = []
      await Promise.all(Array.from({ length: parallelPages }, async () => {
        for (const [index, { url, title, text }] of queue) {
          signal.throwIfAborted()
          // 订阅源里已经有全文的，不用再读一次页面。
          let body = text
          if (body.length < 300) {
            const read = await open(url).then((opened) => readArticlePage(opened.text).text, () => '')
            if (read.length > body.length) body = read
          }
          articles[index] = body.length >= 40 ? { url: url.href, title, text: body.slice(0, textLength) } : null
        }
      }))
      return articles.filter((article): article is Article => Boolean(article))
    },
  }
}
