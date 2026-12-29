import { removeInvisibleCharacters, trimToLength } from './mime-decode'

/** 一封信最多留这么多字给 AI 和客户看。过滤在裁之前做，不然关键词可能正好在被裁掉的那段。 */
export const MAX_MAIL_TEXT = 4_000

const namedEntities: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', laquo: '«', raquo: '»', middot: '·', bull: '•', yen: '¥', euro: '€', pound: '£', cent: '¢',
  times: '×', divide: '÷', deg: '°', sect: '§', para: '¶', plusmn: '±', frac12: '½', frac14: '¼', rarr: '→', larr: '←', check: '✓', shy: '', zwnj: '', zwj: '',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,8});/gi, (whole, name: string) => {
    if (name[0] !== '#') return Object.hasOwn(namedEntities, name) ? namedEntities[name] : Object.hasOwn(namedEntities, name.toLowerCase()) ? namedEntities[name.toLowerCase()] : whole
    const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

/** 只留域名：客户要看得出链到哪，但点不了；完整网址里常带着能认出客户的编号，也不发给 AI。 */
export function describeLink(url: string): string {
  try {
    const host = new URL(/^www\./i.test(url) ? `http://${url}` : url).hostname.replace(/^(?:www\.)+/, '')
    if (/^[a-z0-9.-]+$/.test(host)) return `[链接：${trimToLength(host, 80)}]`
  } catch {
    // 写坏了的网址也不能原样留下。
  }
  return '[链接]'
}

const urlPattern = /(?:(?:https?|ftp):\/\/|(?<![a-z0-9.-])www\.)[^\s<>"'“”‘’`，。；、！？（）【】《》「」]+/gi

export function maskLinks(text: string): { readonly text: string; readonly count: number } {
  let count = 0
  const masked = text.replace(urlPattern, (url) => {
    count += 1
    // 句子末尾的标点和右括号不是网址的一部分。
    const tail = /[.,;:!?)\]}]{0,20}$/.exec(url)?.[0] ?? ''
    return describeLink(tail ? url.slice(0, -tail.length) : url) + tail
  })
  return { text: masked, count }
}

export function containsLink(text: string): boolean {
  return text.search(urlPattern) >= 0
}

/** 里面的内容不是给人看的。前几种没收口时浏览器会一直吞到结尾，后几种没收口就当没这个标签。 */
const rawElements = new Set(['script', 'style', 'title', 'textarea', 'iframe', 'noframes'])
const skippedElements = new Set([...rawElements, 'template', 'svg', 'math', 'object', 'select', 'audio', 'video', 'canvas'])
const voidElements = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const blockElements = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'center', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul',
])
const maximumMarkedLinks = 8

interface Tag {
  readonly name: string
  readonly closing: boolean
  readonly selfClosing: boolean
  readonly attributes: string
  readonly end: number
}

/** 从 `<` 开始读一个标签。属性值里的 `>` 不算结束；没写完的标签，后面都当成它的，跟浏览器一样。 */
function readTag(html: string, start: number): Tag {
  let index = start + 1
  const closing = html[index] === '/'
  if (closing) index += 1
  const nameStart = index
  while (index < html.length && /[a-z0-9:-]/i.test(html[index])) index += 1
  const name = html.slice(nameStart, index).toLowerCase()
  const attributesStart = index
  let quote = ''
  while (index < html.length) {
    const character = html[index]
    if (quote) {
      if (character === quote) quote = ''
    } else if (character === '>') break
    // 引号只有跟在等号后面才是属性值的开头，不然一个多余的引号会吞掉整封信。
    else if ((character === '"' || character === "'") && /=\s*$/.test(html.slice(Math.max(attributesStart, index - 8), index))) quote = character
    index += 1
  }
  return { name, closing, selfClosing: html[index - 1] === '/', attributes: html.slice(attributesStart, index), end: Math.min(html.length, index + 1) }
}

function isHidden(attributes: string): boolean {
  return /(?:^|\s)hidden(?:\s|=|$)/i.test(attributes)
    || /style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em|%)?\s*(?:;|["']|!))/i.test(attributes)
}

interface HtmlText {
  readonly text: string
  /** 写在标签里的链接，不含显示的字本身就是网址的。 */
  readonly links: number
  /** 到结尾还有藏起来的一段没收口：多半是标签没写全，不能当真藏掉。 */
  readonly unclosed: boolean
}

function scanHtml(html: string, skipHidden: boolean): HtmlText {
  // 位置还要拿回原文用。只折叠标签用的 ASCII 字母，避免 İ 等字符转小写后长度改变。
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
  const output: string[] = []
  let links = 0
  let shownAsUrl = 0
  let hidden: { readonly name: string; depth: number } | null = null
  let link: { readonly url: string; readonly from: number } | null = null
  let index = 0
  // 后面再也没有收口的那几种，记下来不重复找：一封全是 <svg> 的信会找上几万遍。
  const neverClosed = new Set<string>()

  function write(text: string): void {
    if (!hidden && text) output.push(text)
  }

  function closeLink(): void {
    if (!link) return
    const shown = output.slice(link.from).join('').trim()
    // 显示的字本身就是网址，后面统一会换掉；广告信一封几十个链接，只标前几个。
    if (containsLink(shown)) shownAsUrl += 1
    else if (shown && links <= maximumMarkedLinks) output.push(describeLink(link.url))
    link = null
  }

  while (index < html.length) {
    const start = html.indexOf('<', index)
    if (start < 0) {
      write(decodeEntities(html.slice(index).replace(/\s+/g, ' ')))
      break
    }
    if (start > index) write(decodeEntities(html.slice(index, start).replace(/\s+/g, ' ')))
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4)
      index = end < 0 ? html.length : end + 3
      continue
    }
    if (!/[a-z/!?]/i.test(html[start + 1] ?? '')) {
      write('<')
      index = start + 1
      continue
    }
    const tag = readTag(html, start)
    index = tag.end
    if (hidden) {
      if (tag.name === hidden.name && !tag.selfClosing) hidden.depth += tag.closing ? -1 : 1
      if (hidden.depth === 0) hidden = null
      continue
    }
    if (tag.name === 'br') write('\n')
    else if (blockElements.has(tag.name)) write('\n')
    else if (tag.name === 'td' || tag.name === 'th') write(' ')
    if (tag.closing) {
      if (tag.name === 'a') closeLink()
      continue
    }
    if (tag.selfClosing || voidElements.has(tag.name)) continue
    if (skippedElements.has(tag.name)) {
      const end = neverClosed.has(tag.name) ? -1 : lower.indexOf(`</${tag.name}`, index)
      if (end >= 0) index = readTag(html, end).end
      else if (rawElements.has(tag.name)) index = html.length
      else neverClosed.add(tag.name)
      continue
    }
    if (skipHidden && isHidden(tag.attributes)) {
      hidden = { name: tag.name, depth: 1 }
      continue
    }
    if (tag.name === 'a') {
      closeLink()
      const url = decodeEntities(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag.attributes)?.slice(1).find((value) => value !== undefined) ?? '').trim()
      if (/^https?:/i.test(url)) {
        links += 1
        link = { url, from: output.length }
      }
    }
  }
  return { text: output.join(''), links: links - shownAsUrl, unclosed: hidden !== null }
}

/** 空格、空行收拾干净；看不见的字去掉。 */
export function tidyMailText(text: string): string {
  const cleaned = removeInvisibleCharacters(text.replace(/\r\n?|[\u2028\u2029]/g, '\n'))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  // 只剩解码失败的替代符时，让收信端接着试另一份正文。部分可读的信仍保留原文。
  return /[^\s\ufffd]/.test(cleaned) ? cleaned : ''
}

export interface CleanMailText {
  readonly text: string
  readonly linkCount: number
}

export function cleanPlainText(plain: string): CleanMailText {
  const { text, count } = maskLinks(tidyMailText(plain))
  return { text, linkCount: count }
}

export function cleanHtmlText(html: string): CleanMailText {
  const visible = scanHtml(html, true)
  const scanned = visible.unclosed ? scanHtml(html, false) : visible
  const { text, count } = maskLinks(tidyMailText(scanned.text))
  return { text, linkCount: scanned.links + count }
}

const maximumParagraphs = 300

/** 段数有上限：几千个一个字的段落，翻译时光是编号就超过一次能发的长度。多出来的并进最后一段。 */
export function splitMailParagraphs(text: string): readonly string[] {
  const paragraphs = text.split(/\n+/).map((paragraph) => paragraph.trim()).filter(Boolean)
  return paragraphs.length <= maximumParagraphs ? paragraphs : [...paragraphs.slice(0, maximumParagraphs - 1), paragraphs.slice(maximumParagraphs - 1).join('\n')]
}

/** 跟 AI 引用的原话比对用：只收拾空白，不改任何一个字。 */
export function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export interface MailTextRange {
  readonly paragraph: number
  readonly start: number
  readonly end: number
}

/** 引用的原话在第几段、第几个字到第几个字。跨段时只标前一段里的那部分；引的是标题就没有位置。 */
export function locateQuote(paragraphs: readonly string[], quote: string): MailTextRange | null {
  const needle = normalizeSpace(quote)
  if (!needle) return null
  let joined = ''
  const places: { readonly paragraph: number; readonly offset: number }[] = []
  for (const [paragraph, text] of paragraphs.entries()) {
    if (joined) {
      joined += ' '
      places.push({ paragraph, offset: 0 })
    }
    let afterSpace = false
    for (let offset = 0; offset < text.length; offset += 1) {
      const isSpace = /\s/.test(text[offset])
      if (isSpace && afterSpace) continue
      afterSpace = isSpace
      joined += isSpace ? ' ' : text[offset]
      places.push({ paragraph, offset })
    }
  }
  const found = joined.indexOf(needle)
  if (found < 0) return null
  const first = places[found]
  let last = first
  for (let index = found; index < found + needle.length && places[index].paragraph === first.paragraph; index += 1) last = places[index]
  return { paragraph: first.paragraph, start: first.offset, end: last.offset + 1 }
}

const languageWords: readonly { readonly name: string; readonly words: RegExp }[] = [
  { name: '英文', words: /\b(?:the|and|you|your|for|with|this|that|are|will|have|please|would|could|from|we|is|to|of)\b/gi },
  { name: '法文', words: /\b(?:le|la|les|des|et|vous|nous|pour|avec|est|votre|une|dans|sur|merci|bonjour)\b/gi },
  { name: '德文', words: /\b(?:der|die|das|und|sie|wir|ihr|ihre|mit|für|ist|nicht|ein|eine|bitte|danke|von)\b/gi },
  { name: '西班牙文', words: /\b(?:el|los|las|y|usted|para|con|por|una|gracias|hola|que|del|está|nos|su)\b/gi },
  { name: '意大利文', words: /\b(?:il|gli|per|con|una|grazie|che|della|sono|non|ciao|vostro|di|è)\b/gi },
  { name: '葡萄牙文', words: /\b(?:os|as|você|para|com|uma|obrigado|obrigada|não|do|da|em|seu|olá)\b/gi },
]

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/** 不是中文的说是哪种，中文和看不出来的给 null。只在本机判断，不发给 AI。 */
export function detectForeignLanguage(text: string): string | null {
  // 自己写进去的“链接”两个字不算。
  const sample = text.replace(/\[链接[^\]]{0,90}\]/g, ' ').slice(0, 8_000)
  const han = countMatches(sample, /\p{Script=Han}/gu)
  const kana = countMatches(sample, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu)
  const hangul = countMatches(sample, /\p{Script=Hangul}/gu)
  if (kana >= 5 && kana >= han * 0.15) return '日文'
  if (hangul >= 5 && hangul >= han) return '韩文'
  const words = countMatches(sample, /[\p{Script=Latin}]{2,}/gu)
  const others: readonly (readonly [string, number])[] = [
    ['俄文', countMatches(sample, /\p{Script=Cyrillic}{2,}/gu)], ['阿拉伯文', countMatches(sample, /\p{Script=Arabic}{2,}/gu)], ['泰文', countMatches(sample, /\p{Script=Thai}{2,}/gu)],
    ['希腊文', countMatches(sample, /\p{Script=Greek}{2,}/gu)],
  ]
  for (const [name, count] of others) if (count >= 3 && count > words && count > han) return name
  // 中文信里常夹着型号和公司名，一个英文词顶三四个汉字。
  if (words < 3 || han > words * 0.4) return null
  const scores = languageWords.map(({ name, words: pattern }) => ({ name, score: countMatches(sample, pattern) })).sort((left, right) => right.score - left.score)
  if (scores[0].score === 0) return /[^\x00-\x7f]/.test(sample.replace(/\p{Script=Han}/gu, '')) ? '外文' : '英文'
  return scores[0].name
}
