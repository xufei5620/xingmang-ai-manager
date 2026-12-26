import { createHash } from 'node:crypto'
import { stripSiteAddresses } from './announcement-promos'
import { splitTimelineContent, timelineEntries, type TimelineMeta } from './announcement-timeline'
import type { RelayNotice } from './relay-backend'

/**
 * 站点给的公告有三种来源（时间线、带已读状态的条目、一整段系统公告），正文是 Markdown 或 HTML。
 * 1.0 的界面只显示纯文字：在这里拆成一条一条、一段一段，标签和网址都不留，界面不用再做消毒。
 */
export interface AnnouncementEntry {
  readonly id: string
  readonly title: string
  /** 原样的正文，找截止时间、拆段落都从它来。 */
  readonly text: string
  readonly publishedAt: string | null
  readonly timeline?: TimelineMeta
  /** 站点那边记着已读的才有，要告诉站点的时候用它。 */
  readonly server?: { readonly noticeId: string; readonly read: boolean }
}

export interface AnnouncementTextSection {
  readonly title: string | null
  readonly text: string
}

const maximumBodyLength = 64 * 1024
const maximumEntries = 100
const maximumCollectionLength = 4 * 1024 * 1024
const maximumTitleLength = 60
const defaultTitle = '系统公告'

const namedEntities: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return namedEntities[name.toLowerCase()] ?? whole
    const code = decimal ? Number(decimal) : Number.parseInt(hex ?? '', 16)
    return code > 0x1f && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  })
}

/** 去掉成对的 `<tag>…</tag>`，没有收尾的从那里起全去掉。逐段找，不用会来回试的正则。 */
function dropElement(text: string, tag: string): string {
  const lower = text.toLowerCase()
  let result = ''
  let from = 0
  for (;;) {
    const start = lower.indexOf(`<${tag}`, from)
    if (start < 0) return result + text.slice(from)
    result += text.slice(from, start)
    const end = lower.indexOf(`</${tag}`, start)
    const close = end < 0 ? -1 : lower.indexOf('>', end)
    if (close < 0) return result
    from = close + 1
  }
}

/** HTML 和 Markdown 都先变成一行一行的 Markdown：标题留 `#`，列表留 `-`，别的标签去掉。 */
function toPlainMarkdown(source: string): string {
  let text = source.slice(0, maximumBodyLength)
  for (const tag of ['script', 'style', 'template']) text = dropElement(text, tag)
  return decodeEntities(text
    .replace(/<!--[^>]*-->/g, ' ')
    .replace(/<h[1-6]\b[^<>]*>/gi, '\n# ')
    .replace(/<li\b[^<>]*>/gi, '\n- ')
    .replace(/<(?:br|\/?(?:p|div|ul|ol|li|tr|table|section|article|blockquote|h[1-6]))\b[^<>]*>/gi, '\n')
    .replace(/<\/?[a-z][^<>]*>/gi, ''))
}

function plainLine(line: string): string {
  return stripSiteAddresses(line
    .replace(/!\[[^\][]*\]\([^()]*\)/g, ' ')
    .replace(/\[([^\][]+)\]\([^()]*\)/g, '$1')
    .replace(/^\s{0,3}>\s?/, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/\*\*|__|~~|`/g, ''))
}

function headingOf(line: string): string | null {
  const trimmed = line.trim()
  const heading = /^#{1,6}\s+(\S.*)$/.exec(trimmed)?.[1] ?? /^\*\*([^*]+)\*\*[:：]?$/.exec(trimmed)?.[1]
  return heading ? plainLine(heading.replace(/[:：]$/, '')) || null : null
}

/** 正文拆成一段一段：单独成行的加粗、`#` 开头的算小标题。 */
export function buildAnnouncementSections(text: string): AnnouncementTextSection[] {
  const sections: AnnouncementTextSection[] = []
  let title: string | null = null
  let lines: string[] = []
  function flush(): void {
    const body = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    if (title || body) sections.push({ title, text: body })
    lines = []
  }
  for (const line of toPlainMarkdown(text).split(/\r?\n/)) {
    if (/^\s*(?:```|~~~|(?:[-*_]\s*){3,}$)/.test(line)) continue
    const heading = headingOf(line)
    if (heading) {
      flush()
      title = heading
      continue
    }
    const plain = plainLine(line)
    // 列表项前面留一个点，不然几条连成一片；缩进、编号照原样。
    lines.push(plain && /^\s*[-*+]\s+/.test(line) ? `• ${plain}` : plain)
  }
  flush()
  return sections
}

/** 列表里那一行：正文的第一句。 */
export function buildAnnouncementPreview(text: string): string {
  for (const section of buildAnnouncementSections(text)) {
    const line = section.text.split('\n').find((candidate) => candidate.trim())
    if (!line) continue
    const characters = [...line.replace(/^• /, '')]
    return characters.length > 80 ? `${characters.slice(0, 80).join('')}…` : characters.join('')
  }
  return ''
}

/** 正文里第一张图的地址和说明；是不是官网自己的图由 announcement-image.ts 核对。 */
export function findAnnouncementImage(text: string): { url: string; title: string } | null {
  const source = text.slice(0, maximumBodyLength)
  const markdown = /!\[([^\][]*)\]\(\s*<?([^\s()<>]+)/.exec(source)
  const tag = /<img\b[^<>]*>/i.exec(source)
  if (markdown && (!tag || markdown.index < tag.index)) return { url: markdown[2], title: plainLine(markdown[1]) }
  const url = tag && /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag[0])?.[1]
  if (!tag || !url) return null
  return { url: decodeEntities(url), title: plainLine(decodeEntities(/\balt\s*=\s*["']([^"']*)["']/i.exec(tag[0])?.[1] ?? '')) }
}

function cleanTitle(title: string): string {
  const characters = [...plainLine(toPlainMarkdown(title).replace(/\s+/g, ' ').replace(/^\s*#+\s*/, ''))]
  return (characters.length > maximumTitleLength ? `${characters.slice(0, maximumTitleLength).join('')}…` : characters.join('')) || '公告'
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * 老式合集：一整段 HTML 里包着好几条。编号只由这一条自己的标题和正文算出来，别的条目增减不影响它，
 * 也跟经典界面的算法一样，升级前读过的认得出。缺标题、缺正文的那一条跳过。
 */
function readCollection(html: string): AnnouncementEntry[] {
  const entries = new Map<string, AnnouncementEntry>()
  for (const chunk of html.slice(0, maximumCollectionLength).split(/<details\b(?=[^<>]*\bcollection-entry\b)/i).slice(1)) {
    const heading = /\bcollection-entry-title\b[^<>]*>([^<]*(?:<(?!\/)[^<]*)*)</.exec(chunk)
    const start = /\bcollection-body\b[^<>]*>/.exec(chunk)
    if (!heading || !start) continue
    const rest = chunk.slice(start.index + start[0].length)
    const closing = rest.lastIndexOf('</details>')
    const inner = closing < 0 ? rest : rest.slice(0, closing)
    const last = inner.lastIndexOf('</div>')
    const body = (last < 0 ? inner : inner.slice(0, last)).trim()
    const title = decodeEntities(heading[1].replace(/<[^<>]*>/g, '')).replace(/\s+/g, ' ').trim()
    if (!title || !body) continue
    const id = `newapi-${digest(JSON.stringify([title, body]))}`
    if (!entries.has(id)) entries.set(id, { id, title: cleanTitle(title), text: body, publishedAt: null })
    if (entries.size >= maximumEntries) break
  }
  return [...entries.values()]
}

function readSystemNotice(notice: RelayNotice): AnnouncementEntry[] {
  if (!notice.text.trim()) return []
  if (/\bdata-newapi-collection\s*=/i.test(notice.text)) return readCollection(notice.text)
  // 编号跟经典界面记已读用的是同一个，升级前读过的这里也算读过。
  const id = `legacy-${digest(notice.id)}`
  const plain = toPlainMarkdown(notice.text).trim()
  if (!plain) return []
  const { title, body } = splitTimelineContent(plain)
  // 只有一行的公告，标题就是全文。
  return [{ id, title: body === plain ? defaultTitle : cleanTitle(title), text: body, publishedAt: null }]
}

/** 编号不认识的不要：已读记录和界面传回来的都只认短的单行编号。 */
function isEntryId(id: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(id) && !id.includes('..')
}

function validDate(value: string | undefined): string | null {
  return value && Number.isFinite(Date.parse(value)) ? value : null
}

/** 新的在前；没有发布时间的系统公告排在后面。 */
export function buildAnnouncementEntries(notice: RelayNotice | null): AnnouncementEntry[] {
  if (!notice) return []
  const bulletins = timelineEntries(notice.bulletins ?? []).map((entry): AnnouncementEntry => ({
    id: entry.id,
    title: cleanTitle(entry.title),
    text: entry.timeline.extra ? `${entry.text}\n\n${entry.timeline.extra}` : entry.text,
    publishedAt: validDate(entry.timeline.publishedAt),
    timeline: entry.timeline,
  }))
  const served = (notice.entries ?? []).map((entry): AnnouncementEntry => ({
    id: entry.id,
    title: cleanTitle(entry.title),
    text: entry.text,
    publishedAt: validDate(entry.publishedAt),
    server: { noticeId: notice.id, read: entry.read },
  }))
  // 有条目时 text 是同样内容的合并版，不再单列一条。
  const system = notice.entries ? [] : readSystemNotice(notice)
  const unique = new Map<string, AnnouncementEntry>()
  for (const entry of [...bulletins, ...served]
    .sort((left, right) => (Date.parse(right.publishedAt ?? '') || 0) - (Date.parse(left.publishedAt ?? '') || 0))
    .concat(system)) {
    if (isEntryId(entry.id) && !unique.has(entry.id)) unique.set(entry.id, entry)
  }
  return [...unique.values()].slice(0, maximumEntries)
}
