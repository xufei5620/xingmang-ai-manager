import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFile } from './bounded-file'
import { isRecord } from './input-guards'

// 放进应用中心的网页小工具。整份抄成一个文件存：打开时在内存里按名字取，不再碰磁盘上的路径，
// 网页怎么写 `../` 都跑不出去；拿掉时也只删这一个文件，不用删文件夹。
export interface WorkPackage {
  /** 从哪个文件打开。 */
  readonly entry: string
  /** 相对位置（一律用 /）对应文件内容。 */
  readonly files: ReadonlyMap<string, Buffer>
}

/** 网页写的大小写可能跟文件夹里不同。只在这份清单里找，重名时只认原样写出的那个。 */
export function createWebFileResolver(files: ReadonlyMap<string, unknown>): (name: string) => string | null {
  const names = new Map<string, string | null>()
  for (const name of files.keys()) {
    const key = name.toLowerCase()
    names.set(key, names.has(key) ? null : name)
  }
  return (name) => files.has(name) ? name : names.get(name.toLowerCase()) ?? null
}

/** 挑错了、太大、里面有链接：这些话直接给客户看。 */
export class WorkPackageRejected extends Error {}

const maximumFiles = 300
const maximumListedEntries = 3_000
const maximumDepth = 8
const maximumPackageBytes = 20 * 1024 * 1024
const tooLargeMessage = '内容太大，最多 20 MB'
/** 存成文本以后大约多三分之一，再留一点给文件名。 */
export const maximumStoredPackageBytes = 30 * 1024 * 1024

/** 只抄网页用得着的。别的（表格、压缩包、写着密钥的配置）留在原处，不跟着进来。 */
const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

function extensionOf(name: string): string {
  return path.posix.extname(name).toLowerCase()
}

export function workContentType(name: string): string | null {
  return contentTypes[extensionOf(name)] ?? null
}

/**
 * 打开时回给网页的类型。老的中文网页是 GBK 的，硬说成 UTF-8 整页都是乱码：不是 UTF-8 的就不说编码，
 * 浏览器照网页自己写的 charset 读，没写就自己认；样式和脚本跟着网页走。客户的文件一个字节都不改。
 */
export function describeWorkFile(name: string, bytes: Buffer): string | null {
  const type = workContentType(name)
  if (!type?.startsWith('text/')) return type
  // 没带记号的 UTF-16，浏览器自己认不出来，看出来了就替它说。
  const wide = findUtf16(bytes)
  if (wide) return type.replace('utf-8', wide)
  return isUtf8(bytes) ? type : type.replace('; charset=utf-8', '')
}

/** 带记号的一定是；没带的看标签：每个英文字母都多占一个空字节，多在前面还是后面就是哪一种。 */
function findUtf16(bytes: Buffer): 'utf-16le' | 'utf-16be' | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  const head = bytes.toString('latin1', 0, 4_096)
  if (/^(?:[^\0]\0|[^\0]{2}){0,200}<\0[a-z!]\0/i.test(head)) return 'utf-16le'
  return /^(?:\0[^\0]|[^\0]{2}){0,200}\0<\0[a-z!]/i.test(head) ? 'utf-16be' : null
}

function decodeUtf16(bytes: Buffer, encoding: 'utf-16le' | 'utf-16be'): string {
  const even = Buffer.from(bytes.subarray(0, bytes.byteLength - bytes.byteLength % 2))
  return (encoding === 'utf-16be' ? even.swap16() : even).toString('utf16le').replace(/^\ufeff/, '')
}

function isPage(name: string): boolean {
  return extensionOf(name) === '.html' || extensionOf(name) === '.htm'
}

/** 收进来的名字和存着的名字都走这一条：没有往上走的、没有盘符、没有空的一段。 */
function isPlainRelativeName(name: string): boolean {
  return name.length > 0 && name.length <= 400 && !/[\\\0:]/.test(name)
    && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** 文件夹里从哪个网页打开：index.html 优先，只有一个网页时就是它，几个里挑不出来就不猜。 */
export function chooseEntryPage(names: readonly string[]): string | null {
  const top = names.filter((name) => !name.includes('/') && isPage(name))
  return top.find((name) => /^index\.html?$/i.test(name)) ?? (top.length === 1 ? top[0] : null)
}

/** 这些一看开头就知道不是网页。别的（程序、表格、录音）里面都有一大堆不会出现在文字里的字节，下面数出来。 */
const otherFileStarts = /^(?:\x89PNG|\xff\xd8\xff|GIF8[79]a|%PDF-|PK\x03\x04|\{\\rtf|Rar!\x1a|7z\xbc\xaf|\x1f\x8b|RIFF[\s\S]{4}(?:WEBP|WAVE|AVI ))/

function countControls(text: string): number {
  return text.match(/[\0-\x08\x0b\x0e-\x1a\x1c-\x1f]/g)?.length ?? 0
}

/** 老软件会在结尾补一大串零或者结束记号，浏览器不理它们。 */
function dropPadding(text: string): string {
  let end = text.length
  while (end > 0 && (text[end - 1] === '\0' || text[end - 1] === '\x1a')) end -= 1
  return text.slice(0, end)
}

/** 老软件写的网页会夹一两个，不能当成别的文件。 */
function hasTooManyControls(text: string): boolean {
  const controls = countControls(text)
  return controls > 2 && controls > text.length / 50
}

/**
 * 只看扩展名会把空文件、改了名字的图片也收进来，打开是白的或者一片乱码。只挑一定打不开的拦：没有标签、只有几个字的、
 * 不知道是什么编码的，浏览器都显示得出来，照样收。
 */
export function whyNotAPage(bytes: Buffer): '是空的' | '不是网页' | null {
  const wide = findUtf16(bytes)
  const head = bytes.subarray(0, 64 * 1024)
  const whole = wide ? decodeUtf16(head, wide) : head.toString('latin1').replace(/^\xef\xbb\xbf/, '')
  const text = dropPadding(whole)
  if (text.trim() === '') {
    if (bytes.byteLength <= head.byteLength) return '是空的'
    // 开头一大段都是空行的照样收，一大段都是零的不是网页。
    return text === whole ? null : '不是网页'
  }
  if (!wide && otherFileStarts.test(text)) return '不是网页'
  // 图片这类文件不带文字的多半在开头，后面大片一样的颜色会把比例冲淡，所以开头单独数一次。
  return hasTooManyControls(text) || hasTooManyControls(text.slice(0, 512)) ? '不是网页' : null
}

async function readPageFile(filePath: string): Promise<Buffer> {
  // 先看大小，好告诉客户是太大；真读的时候还会再核对一次。
  const { size } = await fs.promises.lstat(filePath)
  if (size > maximumPackageBytes) throw new WorkPackageRejected(tooLargeMessage)
  return readBoundedFile(filePath, maximumPackageBytes, '网页文件')
}

export async function collectWorkFile(filePath: string): Promise<WorkPackage> {
  if (!isPage(filePath)) throw new WorkPackageRejected('请选择网页文件（.html）')
  const bytes = await readPageFile(filePath)
  const problem = whyNotAPage(bytes)
  if (problem) throw new WorkPackageRejected(`这个文件${problem}，打不开`)
  return { entry: 'index.html', files: new Map([['index.html', bytes]]) }
}

export async function collectWorkFolder(directory: string): Promise<WorkPackage> {
  const names: string[] = []
  let listed = 0
  async function walk(prefix: string, depth: number): Promise<void> {
    const entries = await fs.promises.readdir(path.join(directory, prefix), { withFileTypes: true })
    listed += entries.length
    if (listed > maximumListedEntries || depth > maximumDepth) throw new WorkPackageRejected('文件夹里的东西太多，请只选放着这个网页的文件夹')
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const name = prefix ? `${prefix}/${entry.name}` : entry.name
      // 链接和目录联接会把别处的文件带进来（I8）。
      if (entry.isSymbolicLink()) throw new WorkPackageRejected('文件夹里有链接到别处的内容，为了安全没有添加')
      if (entry.isDirectory()) await walk(name, depth + 1)
      else if (entry.isFile() && workContentType(entry.name) && isPlainRelativeName(name)) names.push(name)
    }
  }
  await walk('', 0)
  const entry = chooseEntryPage(names)
  if (!entry) throw new WorkPackageRejected('没有找到要打开的网页，文件夹里要有一个 index.html')
  if (names.length > maximumFiles) throw new WorkPackageRejected('文件夹里的东西太多，请只选放着这个网页的文件夹')
  const files = new Map<string, Buffer>()
  let total = 0
  for (const name of names) {
    const bytes = await readPageFile(path.join(directory, name))
    total += bytes.byteLength
    if (total > maximumPackageBytes) throw new WorkPackageRejected(tooLargeMessage)
    const problem = name === entry ? whyNotAPage(bytes) : null
    if (problem) throw new WorkPackageRejected(`文件夹里的 ${entry} ${problem}，打不开`)
    files.set(name, bytes)
  }
  return { entry, files }
}

export function serializeWorkPackage(work: WorkPackage): string {
  return JSON.stringify({ version: 1, entry: work.entry, files: Object.fromEntries([...work.files].map(([name, bytes]) => [name, bytes.toString('base64')])) })
}

export function parseWorkPackage(text: string): WorkPackage {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value) || value.version !== 1 || typeof value.entry !== 'string' || !isRecord(value.files)) throw new Error('作品文件格式错误')
  const files = new Map(Object.entries(value.files).map(([name, content]) => {
    if (!isPlainRelativeName(name) || typeof content !== 'string') throw new Error('作品文件格式错误')
    return [name, Buffer.from(content, 'base64')] as const
  }))
  if (!files.has(value.entry)) throw new Error('作品文件格式错误')
  return { entry: value.entry, files }
}

export function cleanWorkTitle(value: string, fallback: string): string {
  // Control characters and direction marks could make one name pass for another in the list.
  const title = [...value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim()]
  return title.length === 0 ? fallback : title.length > 40 ? `${title.slice(0, 39).join('')}…` : title.join('')
}

const entities: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' }

/** 只为认出名字。跟打开时一样先看是不是 UTF-8，再看网页自己写的编码；没写的多半是 GBK。 */
function decodePageHead(page: Buffer): string {
  const head = page.subarray(0, 64 * 1024)
  const wide = findUtf16(page)
  if (wide) return decodeUtf16(head, wide)
  if (isUtf8(page)) return head.toString('utf8')
  const named = /<meta[^<>]{0,400}?charset\s*=\s*(?:["']\s*)?([\w-]{1,40})/i.exec(head.toString('latin1', 0, 4_096))?.[1]
  for (const encoding of [named, 'gb18030']) {
    try {
      if (encoding) return new TextDecoder(encoding).decode(head)
    } catch {
      // 网页写了个不存在的编码，换下一个。
    }
  }
  return ''
}

/** 网页自己写的名字。没写就用文件名。 */
export function readPageTitle(work: WorkPackage, fallback: string): string {
  const html = decodePageHead(work.files.get(work.entry) ?? Buffer.alloc(0))
  const title = /<title[^<>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? ''
  return cleanWorkTitle(title.replace(/&(amp|lt|gt|quot|nbsp);/g, (_match, name: string) => entities[name]), cleanWorkTitle(fallback, '网页作品'))
}

function withoutComments(html: string): string {
  const kept: string[] = []
  for (let from = 0; ;) {
    const start = html.indexOf('<!--', from)
    if (start < 0) return kept.join('') + html.slice(from)
    kept.push(html.slice(from, start))
    const end = html.indexOf('-->', start + 4)
    if (end < 0) return kept.join('')
    from = end + 3
  }
}

/** 打开就要去网上拿东西的那几种标签。只是指过去的链接（a、rel=canonical）不算，点了才去。 */
function tagWantsInternet(name: string, attributes: string): boolean {
  if (name.toLowerCase() === 'link') {
    const rel = /\srel\s*=\s*(?:"([^"]{0,60})|'([^']{0,60})|([^\s"'>]{1,60}))/i.exec(attributes)
    return /\b(?:stylesheet|icon|preload|modulepreload)\b/i.test(rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? '') && /\shref\s*=\s*(?:["']\s*)?(?:https?:)?\/\//i.test(attributes)
  }
  return /\s(?:src|srcset|poster|data|(?:xlink:)?href)\s*=\s*(?:["']\s*)?(?:https?:)?\/\//i.test(attributes)
}

const onlineStyle = /(?:@import|\burl\()\s*(?:["']\s*)?(?:https?:)?\/\//i
const onlineScript = new RegExp([
  String.raw`\b(?:from|import)\s*(?:\(\s*)?["'\x60]https?:\/\/`,
  String.raw`\b(?:fetch|WebSocket|EventSource|Worker)\s*\(\s*["'\x60](?:http|ws)s?:\/\/`,
  String.raw`\.open\s*\(\s*["'\x60][a-z]{1,10}["'\x60]\s*,\s*["'\x60]https?:\/\/`,
  String.raw`\.src\s*=\s*["'\x60]https?:\/\/`,
].join('|'), 'i')

function pageWantsInternet(text: string): boolean {
  const html = withoutComments(text)
  if (onlineStyle.test(html) || onlineScript.test(html)) return true
  // 只认收了尾的整个标签。属性里不许有 <，所以一段没收尾的不会从每个开头都一路找到底。
  for (const { 0: whole, 1: tag, 2: attributes, index } of html.matchAll(/<(script|link|img|iframe|video|audio|source|track|embed|object|input|image|use)(\s[^<>"']*(?:(?:"[^"<]*"|'[^'<]*')[^<>"']*)*)>/gi)) {
    if (tagWantsInternet(tag, attributes)) return true
    if (tag.toLowerCase() !== 'script' || !/\stype\s*=\s*["']?importmap\b/i.test(attributes)) continue
    const start = index + whole.length
    const end = html.indexOf('<', start)
    if (end >= 0 && /https?:\/\//i.test(html.slice(start, end))) return true
  }
  return false
}

const maximumScannedFileBytes = 1024 * 1024
const maximumScannedBytes = 4 * maximumScannedFileBytes

/**
 * 网页里有没有要从网上拿的东西。这里拿不到，打开以后会缺一块，得告诉客户为什么。只为说这一句，认不全没关系，
 * 不能把都带齐了的说成缺东西。
 * 内容是不可信的，又是在主进程里当场看完的：每条规则都只往前走一遍（两段可有可无的空白不能挨着写，一段里不能
 * 再套着从头找），每个文件、整个作品都只看前面一截，专门写来拖慢的也卡不住。
 */
export function usesOnlineContent(work: WorkPackage): boolean {
  let left = maximumScannedBytes
  // 要打开的那一页先看，别让旁边的大文件把份额用完。
  for (const name of [work.entry, ...[...work.files.keys()].filter((other) => other !== work.entry)]) {
    const wantsInternet = isPage(name) ? pageWantsInternet
      : /\.css$/i.test(name) ? (text: string) => onlineStyle.test(text)
        : /\.m?js$/i.test(name) ? (text: string) => onlineScript.test(text) : null
    const bytes = work.files.get(name)
    if (!wantsInternet || !bytes) continue
    const seen = bytes.subarray(0, Math.min(maximumScannedFileBytes, left))
    left -= seen.byteLength
    if (wantsInternet(seen.toString('latin1'))) return true
    if (left <= 0) return false
  }
  return false
}
