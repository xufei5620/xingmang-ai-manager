import type { UiResult } from '../../../core/common'
import type { StorageDomainService, StorageFoundFolder, StoragePlace, StorageSnapshot } from '../../../core/storage-contract'

/** 比这少的不值得客户操心。 */
export const noticeableCopyBytes = 50 * 1024 ** 2

export function formatSpace(bytes: number): string {
  const gigabytes = bytes / 1024 ** 3
  if (gigabytes >= 1024) return `${(gigabytes / 1024).toFixed(1)} TB`
  if (gigabytes >= 10) return `${Math.floor(gigabytes)} GB`
  if (gigabytes >= 1) return `${gigabytes.toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

export function describePlace({ availableBytes, onSystemDisk, syncedBy }: StoragePlace, isWindows: boolean): string {
  const parts = [availableBytes === null ? '' : `剩余 ${formatSpace(availableBytes)}`]
  if (syncedBy) parts.push(`由 ${syncedBy} 同步`)
  // 别的系统上推荐的就是个人文件夹，提醒“系统盘”没有可做的选择。
  else if (onSystemDisk && isWindows) parts.push('系统盘')
  return parts.filter(Boolean).join('，')
}

function countFound({ works, boards }: StorageFoundFolder): string {
  return [works > 0 ? `${works} 件作品` : '', boards ? `${boards} 个画布` : ''].filter(Boolean).join('、')
}

export function describeFoundTitle(found: StorageFoundFolder): string {
  const counted = countFound(found)
  if (counted) return `找到 ${counted}`
  // 画布没数出来的不说成没有。
  return found.boards === null ? '找到素材文件夹' : '这个文件夹里还没有作品'
}

export interface FolderSummary {
  title: string
  description: string
}

export function summarizeFolder({ state, displayLocation, waitingWorks, earlierFolder, missingWorks }: StorageSnapshot): FolderSummary {
  const waiting = waitingWorks > 0 ? `${waitingWorks} 件作品等待取回` : ''
  switch (state) {
    case 'checking': return { title: '正在检查素材文件夹', description: waiting }
    case 'check-failed': return { title: '素材文件夹检查失败', description: '作品记录暂时无法读取，已有的作品没有改动。请重新检查，仍不行请联系客服' }
    case 'missing': return earlierFolder
      ? { title: '找到以前的素材文件夹', description: `${[earlierFolder.displayLocation, countFound(earlierFolder)].filter(Boolean).join('，')}。如果后来换过文件夹，请选后来那个` }
      : { title: '尚未设置素材文件夹', description: waiting || '设置后可保存生成的图片和视频' }
    case 'unavailable': return missingWorks > 0
      ? { title: '素材文件夹是较早的备份', description: `缺少后来的 ${missingWorks} 件作品，未自动使用。请找回最近使用的文件夹` }
      : { title: '未找到素材文件夹', description: `${displayLocation ? `原文件夹：${displayLocation}。` : ''}硬盘可能没有接上，或文件夹已被移动、改名` }
    case 'moving': return { title: '正在更换素材文件夹', description: '原文件夹会保留' }
    case 'move-paused': return { title: '上次更换未完成', description: '继续更换，或取消并使用原文件夹' }
    case 'ready': return { title: displayLocation ?? '素材文件夹', description: '生成的图片和视频保存在此处' }
  }
}

export function movePercent(progress: StorageSnapshot['progress']): number {
  if (!progress) return 0
  if (progress.totalBytes > 0) return Math.floor(progress.bytes / progress.totalBytes * 100)
  return progress.totalFiles > 0 ? Math.floor(progress.files / progress.totalFiles * 100) : 0
}

export function describeProgress(progress: StorageSnapshot['progress']): string {
  if (!progress) return '正在准备'
  // 复制完还要登记和逐个核对，作品多时要一会儿，别让客户以为卡住了。
  if (progress.files >= progress.totalFiles) return '文件已复制，正在核对'
  return `已复制 ${progress.files}/${progress.totalFiles} 个文件`
}

/** 画面只认成没成功和那句说明，错误码由接它的一侧决定，多几种也接得住。 */
export type StorageFolderService = {
  readonly [TName in keyof StorageDomainService]: StorageDomainService[TName] extends (...args: infer TArgs) => Promise<UiResult<infer TData>>
    ? (...args: TArgs) => Promise<UiResult<TData>>
    : StorageDomainService[TName]
}
