import path from 'node:path'
import { isRecord } from '../../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from '../../safe-local-data'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { WorkKind } from '../../ui-bridge/core/works-contract'
import { maximumStoredPackageBytes, parseWorkPackage, serializeWorkPackage, type WorkPackage } from '../../work-package'

// 应用中心里放了哪些作品，按账号分开记在软件自己的数据文件夹里。图片和视频只记编号，本体还在作品库；
// 网页是抄进来的一份，一个作品一个文件。
export interface SavedWork {
  readonly id: string
  readonly kind: WorkKind
  readonly title: string
  readonly inSidebar: boolean
}

export interface WorksStore {
  read(): Promise<SavedWork[]>
  write(works: readonly SavedWork[]): Promise<void>
  readPage(workId: string): Promise<WorkPackage>
  writePage(workId: string, work: WorkPackage): Promise<void>
  removePage(workId: string): Promise<void>
}

const label = '作品记录'
const maximumListBytes = 256 * 1024
export const workIdPattern = /^(?:page-[0-9a-f]{24}|(?:image|video)-[A-Za-z0-9_-]{43})$/

function kindOf(id: string): WorkKind {
  return id.startsWith('image-') ? 'image' : id.startsWith('video-') ? 'video' : 'web'
}

/** 坏掉的一条只丢这一条。 */
export function parseSavedWorks(text: string): SavedWork[] {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value) || !Array.isArray(value.works)) throw new Error(`${label}格式错误`)
  const seen = new Set<string>()
  return value.works.flatMap((entry): SavedWork[] => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !workIdPattern.test(entry.id) || seen.has(entry.id)
      || typeof entry.title !== 'string' || !entry.title || entry.title.length > 200) return []
    seen.add(entry.id)
    return [{ id: entry.id, kind: kindOf(entry.id), title: entry.title, inSidebar: entry.inSidebar === true }]
  })
}

export function createWorksStore(userDataDirectory: string, account: Pick<UiAccountLease, 'siteId' | 'userId'>): WorksStore {
  const directory = path.join(userDataDirectory, 'ui-works', `${account.siteId}-${account.userId}`)
  const listPath = path.join(directory, 'works.json')
  function pagePath(workId: string): string {
    // 编号是界面交来的，只认自己起的那种，别的拼不成路径。
    if (!/^page-[0-9a-f]{24}$/.test(workId)) throw new Error('作品编号格式错误')
    return path.join(directory, `${workId}.json`)
  }
  return {
    async read() {
      const text = await readSafeUtf8File(listPath, label, maximumListBytes)
      return text === null ? [] : parseSavedWorks(text)
    },
    async write(works) {
      ensureSafeDataDirectory(directory, label)
      await writeAtomicSafeUtf8File(listPath, JSON.stringify({ version: 1, works: works.map(({ id, title, inSidebar }) => ({ id, title, inSidebar })) }), label)
    },
    async readPage(workId) {
      const text = await readSafeUtf8File(pagePath(workId), '网页作品', maximumStoredPackageBytes)
      if (text === null) throw new Error('网页作品不在了')
      return parseWorkPackage(text)
    },
    async writePage(workId, work) {
      ensureSafeDataDirectory(directory, label)
      await writeAtomicSafeUtf8File(pagePath(workId), serializeWorkPackage(work), '网页作品')
    },
    removePage: (workId) => removeSafeDataFile(pagePath(workId), '网页作品'),
  }
}
