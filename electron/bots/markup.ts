/** 只认标签、属性和文字的小读法，给表格、Word、订阅源、网页共用。不解析 DTD，不展开自定义实体，不联网。 */
export type MarkupToken =
  | { readonly type: 'open'; readonly name: string; readonly attributes: string; readonly closed: boolean }
  | { readonly type: 'close'; readonly name: string }
  | { readonly type: 'text'; readonly text: string }

const namedEntities: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–', middot: '·', yen: '¥', copy: '©', times: '×',
}

export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return namedEntities[name] ?? whole
    const code = decimal === undefined ? Number.parseInt(hex!, 16) : Number(decimal)
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

/** 里面的 < 不是标签。 */
const rawElements = new Set(['script', 'style', 'noscript', 'template', 'svg'])

function findTagEnd(source: string, start: number): number {
  let quote = ''
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!
    if (quote !== '') {
      if (character === quote) quote = ''
    } else if (character === '"' || character === "'") quote = character
    else if (character === '>') return index
  }
  return -1
}

/** 去掉命名空间前缀，名字一律小写。 */
function readName(tag: string): string {
  const name = /^[^\s/>]+/.exec(tag)?.[0] ?? ''
  return name.slice(name.lastIndexOf(':') + 1).toLowerCase()
}

export function* readMarkup(source: string, isHtml = false): Generator<MarkupToken> {
  let position = 0
  while (position < source.length) {
    const start = source.indexOf('<', position)
    if (start < 0) {
      yield { type: 'text', text: decodeEntities(source.slice(position)) }
      return
    }
    if (start > position) yield { type: 'text', text: decodeEntities(source.slice(position, start)) }
    if (source.startsWith('<!--', start)) {
      const end = source.indexOf('-->', start + 4)
      position = end < 0 ? source.length : end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', start)) {
      const end = source.indexOf(']]>', start + 9)
      yield { type: 'text', text: source.slice(start + 9, end < 0 ? source.length : end) }
      position = end < 0 ? source.length : end + 3
      continue
    }
    const next = source[start + 1] ?? ''
    if (!/[a-zA-Z/!?]/.test(next)) {
      yield { type: 'text', text: '<' }
      position = start + 1
      continue
    }
    const end = findTagEnd(source, start + 1)
    if (end < 0) return
    position = end + 1
    if (next === '!' || next === '?') continue
    if (next === '/') {
      yield { type: 'close', name: readName(source.slice(start + 2, end)) }
      continue
    }
    const tag = source.slice(start + 1, end)
    const name = readName(tag)
    const closed = tag.endsWith('/')
    if (isHtml && rawElements.has(name) && !closed) {
      const closing = new RegExp(`</${name}[\\s>]`, 'gi')
      closing.lastIndex = position
      const found = closing.exec(source)
      if (!found) return
      const closingEnd = source.indexOf('>', found.index)
      position = closingEnd < 0 ? source.length : closingEnd + 1
      continue
    }
    yield { type: 'open', name, attributes: tag, closed }
  }
}

export function readAttribute(attributes: string, wanted: string): string | null {
  // 名字和值各认各的，认过的字不回头再认：合成一条正则去搜，很长的标签会越读越慢。
  const nameAt = /[\s"'=<>/]*([^\s"'=<>/]+)\s*(=?)\s*/y
  const valueAt = /"([^"]*)"|'([^']*)'|([^\s"'>]+)/y
  for (let match = nameAt.exec(attributes); match; match = nameAt.exec(attributes)) {
    if (match[2] === '') continue
    valueAt.lastIndex = nameAt.lastIndex
    const value = valueAt.exec(attributes)
    if (!value) continue
    if (match[1]!.toLowerCase() === wanted) return decodeEntities(value[1] ?? value[2] ?? value[3] ?? '')
    nameAt.lastIndex = valueAt.lastIndex
  }
  return null
}
