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

/** 挑错了、太大、里面有链接：这些话直接给客户看。 */
export class WorkPackageRejected extends Error {}

const maximumFiles = 300
const maximumListedEntries = 3_000
const maximumDepth = 8
const maximumPackageBytes = 20 * 1024 * 1024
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

export async function collectWorkFile(filePath: string): Promise<WorkPackage> {
  if (!isPage(filePath)) throw new WorkPackageRejected('请选择网页文件（.html）')
  const bytes = await readBoundedFile(filePath, maximumPackageBytes, '网页文件')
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
    const bytes = await readBoundedFile(path.join(directory, name), maximumPackageBytes, '网页文件')
    total += bytes.byteLength
    if (total > maximumPackageBytes) throw new WorkPackageRejected('内容太大，最多 20 MB')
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

/** 网页自己写的名字。没写就用文件名。 */
export function readPageTitle(work: WorkPackage, fallback: string): string {
  const html = work.files.get(work.entry)?.subarray(0, 64 * 1024).toString('utf8') ?? ''
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? ''
  return cleanWorkTitle(title.replace(/&(amp|lt|gt|quot|nbsp);/g, (_match, name: string) => entities[name]), cleanWorkTitle(fallback, '网页作品'))
}
