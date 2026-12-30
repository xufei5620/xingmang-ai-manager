import path from 'node:path'
import { readBoundedFile } from '../bounded-file'
import { classifyDirectory, isSafeRelativePath } from '../group-chat/file-rules'
import type { PagePictureRequest } from '../group-chat/page-picture'
import { reopenProjectFolder, resolveFolderFile, type ProjectFolder } from '../task-rollback/file-state'
import { TEAMWORK_LIMITS, type TeamworkTextPreview } from '../ui-bridge/core/teamwork-contract'
import { isHiddenPath } from './permission'

const maximumPreviewFiles = 40
const maximumFileBytes = 2 * 1024 * 1024
const maximumPreviewBytes = 8 * 1024 * 1024
const indexPage = /(^|\/)index\.html?$/i
const supportingFile = /\.(css|m?js)$/i

interface ResultPreviewRequest extends PagePictureRequest {
  isComplete(): boolean
}

function isSafePreviewPath(name: string): boolean {
  if (!isSafeRelativePath(name, 'win32') || isHiddenPath(name)) return false
  const parts = name.split('/')
  return parts.length <= 16 && parts.slice(0, -1).every((part, i) => classifyDirectory(part, i === 0) === null)
}

function isPreviewFile(name: string): boolean {
  return isSafePreviewPath(name) && /\.(html?|css|m?js)$/i.test(name)
}

/** 只看主成果本身，不读正文里引用的文件。超限或不是完整的 UTF-8 文本就留给客户在文件夹里看。 */
export async function buildTextResultPreview(
  folder: ProjectFolder,
  files: readonly string[],
  signal: AbortSignal,
  primary: string,
): Promise<TeamworkTextPreview | null> {
  if (signal.aborted || files.length > 512 || !files.includes(primary) || !isSafePreviewPath(primary)) return null
  const extension = path.posix.extname(primary).toLowerCase()
  if (extension !== '.md' && extension !== '.txt') return null
  try {
    const file = resolveFolderFile(reopenProjectFolder(folder), primary)
    if (file.relative !== primary) return null
    const bytes = await readBoundedFile(file.absolute, TEAMWORK_LIMITS.maxTextPreviewBytes, '结果文件', {
      originalPath: true, assertCurrent: () => signal.throwIfAborted(),
    })
    if (signal.aborted || bytes.includes(0)) return null
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return text.trim() ? { name: path.posix.basename(primary), format: extension === '.md' ? 'markdown' : 'text', text } : null
  } catch {
    return null
  }
}

// Check only the in-memory snapshot. A reference in untrusted HTML must never become a disk read.
// Use the same virtual address as group-chat/page-picture, without loading Electron here.
function hasPageResources(page: string, html: string, snapshot: ReadonlyMap<string, Buffer>): boolean {
  const base = new URL(page.split('/').map(encodeURIComponent).join('/'), 'https://version.invalid/')
  const tags = /<!--[\s\S]*?(?:-->|$)|<(script|style|link)(?=[\s/>])/gi
  const attribute = /\s*(?:(\/?>)|([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?)/y
  let tag
  while ((tag = tags.exec(html))) {
    if (!tag[1]) continue
    const kind = tag[1].toLowerCase()
    const values = new Map<string, string>()
    attribute.lastIndex = tags.lastIndex
    for (;;) {
      const part = attribute.exec(html)
      if (!part) return false
      if (part[1]) break
      const key = part[2].toLowerCase()
      if (['src', 'href', 'rel'].includes(key) && !values.has(key)) values.set(key, part[3] ?? part[4] ?? part[5] ?? '')
    }
    tags.lastIndex = attribute.lastIndex
    if (kind !== 'link') {
      // 脚本和样式正文里的 HTML 示例不是网页要加载的资源。
      const end = kind === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi
      end.lastIndex = tags.lastIndex
      tags.lastIndex = end.exec(html) ? end.lastIndex : html.length
    }
    if (kind === 'style' || (kind === 'link' && !values.get('rel')?.toLowerCase().split(/\s+/).includes('stylesheet'))) continue
    const reference = values.get(kind === 'link' ? 'href' : 'src')
    if (reference === undefined) continue
    const url = new URL(reference, base)
    if (url.protocol === 'data:') continue
    if (url.origin !== base.origin || url.username || url.password) return false
    const name = decodeURIComponent(url.pathname.slice(1))
    if (!(kind === 'link' ? /\.css$/i : /\.m?js$/i).test(name) || !snapshot.has(name)) return false
  }
  return true
}

/** 只把这组任务实际改过的网页和同目录样式、脚本交给画图窗口。网页发来的请求永远不碰磁盘。 */
export async function buildResultPreview(
  folder: ProjectFolder,
  files: readonly string[],
  signal: AbortSignal,
  primaryPage?: string,
): Promise<ResultPreviewRequest | null> {
  if (signal.aborted || files.length > 512) return null
  const names = [...new Set(files.filter(isPreviewFile))]
  const pages = names.filter((name) => /\.html?$/i.test(name) && (primaryPage === undefined || primaryPage === name))
    .sort((a, b) => Number(indexPage.test(b)) - Number(indexPage.test(a)))
  if (!pages.length) return null

  let remaining = maximumPreviewBytes
  async function load(name: string): Promise<Buffer> {
    signal.throwIfAborted()
    const file = resolveFolderFile(folder, name)
    if (file.relative !== name) throw new Error('网页文件位置已变更')
    const bytes = await readBoundedFile(file.absolute, Math.min(maximumFileBytes, remaining), '网页文件', {
      originalPath: true, assertCurrent: () => signal.throwIfAborted(),
    })
    remaining -= bytes.length
    return bytes
  }

  try {
    reopenProjectFolder(folder)
    for (const page of pages.slice(0, maximumPreviewFiles)) {
      // 只有没指定主成果时，才允许跳过后来删掉的网页。
      const bytes = await load(page).catch(() => null)
      if (signal.aborted) return null
      if (!bytes?.length) continue
      const directory = path.posix.dirname(page)
      const siblings = names.filter((name) => supportingFile.test(name) && path.posix.dirname(name) === directory)
      if (siblings.length + 1 > maximumPreviewFiles) return null
      const snapshot = new Map([[page, bytes]])
      for (const name of siblings) snapshot.set(name, await load(name))
      if (signal.aborted || !hasPageResources(page, bytes.toString('utf8'), snapshot)) return null
      let complete = true
      return {
        page, device: 'desktop', signal,
        isComplete: () => complete && !signal.aborted,
        hasFile(name) {
          // 动态加载和间接引用只有画图时才知道。缺少站点图标不影响结果。
          const found = snapshot.has(name)
          if (!found && supportingFile.test(name)) complete = false
          return found && !signal.aborted
        },
        async readFile(name) {
          const bytes = snapshot.get(name)
          if (!bytes || signal.aborted) throw new Error('网页文件不可用')
          return bytes
        },
      }
    }
  } catch {
    // 资源不全、目录被替换或中途取消时，仍可查看原来的分工结果。
  }
  return null
}
