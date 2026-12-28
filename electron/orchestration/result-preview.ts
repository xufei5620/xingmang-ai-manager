import path from 'node:path'
import { readBoundedFile } from '../bounded-file'
import { classifyDirectory, isSafeRelativePath } from '../group-chat/file-rules'
import type { PagePictureRequest } from '../group-chat/page-picture'
import { reopenProjectFolder, resolveFolderFile, type ProjectFolder } from '../task-rollback/file-state'
import { isHiddenPath } from './permission'

const maximumPreviewFiles = 40
const maximumFileBytes = 2 * 1024 * 1024
const maximumPreviewBytes = 8 * 1024 * 1024
const indexPage = /(^|\/)index\.html?$/i

function isPreviewFile(name: string): boolean {
  if (!isSafeRelativePath(name, 'win32') || isHiddenPath(name) || !/\.(html?|css|m?js)$/i.test(name)) return false
  const parts = name.split('/')
  return parts.length <= 16 && parts.slice(0, -1).every((part, i) => classifyDirectory(part, i === 0) === null)
}

/** 只把这组任务实际改过的网页和同目录样式、脚本交给画图窗口。网页发来的请求永远不碰磁盘。 */
export async function buildResultPreview(
  folder: ProjectFolder,
  files: readonly string[],
  signal: AbortSignal,
): Promise<PagePictureRequest | null> {
  if (signal.aborted || files.length > 512) return null
  const names = [...new Set(files.filter(isPreviewFile))]
  const pages = names.filter((name) => /\.html?$/i.test(name))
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
      // 改过的文件里也有后来删掉的，首页不在了就试下一页。
      const bytes = await load(page).catch(() => null)
      if (signal.aborted) return null
      if (!bytes?.length) continue
      const directory = path.posix.dirname(page)
      const siblings = names.filter((name) => /\.(css|m?js)$/i.test(name) && path.posix.dirname(name) === directory)
      if (siblings.length + 1 > maximumPreviewFiles) return null
      const snapshot = new Map([[page, bytes]])
      for (const name of siblings) snapshot.set(name, await load(name))
      if (signal.aborted) return null
      return {
        page, device: 'desktop', signal,
        hasFile: (name) => !signal.aborted && snapshot.has(name),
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
