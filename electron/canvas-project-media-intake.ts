import {
  claimCanvasDefaultProjectFolder,
  describeCanvasDefaultProjectFolderFailure,
  releaseCanvasDefaultProjectFolderTree,
} from './canvas-default-project-folder'
import type { CanvasProjectAssetContext, CanvasProjectAssetManager } from './canvas-project-asset-manager'
import { displayCanvasProjectName, type CanvasProjectStore } from './canvas-project-store'
import type {
  AiAssetsChangedEvent,
  CanvasProjectMediaInput,
  CanvasProjectMediaResult,
  CanvasProjectMediaType,
} from './ipc-contract'

// 主窗口「添加到画布」（Phase 3 死结 ②）：把当前账号的一份图片、视频或音频抄进选中的画布项目素材库
// （或先在「文档 › 星芒画布」新建项目）。
// 边界与约束（I5 / I8 / I15 / G20）：
// - 入口仅在主窗口单向通道 canvas:add-project-media，绝不暴露给 canvas-host:*，画布页面无法自发拉取主窗口其他素材；
// - 按 mediaType 走各自受控资产库（images / videos / audios），先校验账号归属、单链接普通文件、防符号链接、魔数与大小上限；
// - 不收、不回任何绝对路径；新建项目走 claimCanvasDefaultProjectFolder + 失败原子回滚，零残留孤儿项目或文件；
// - 目标项目已有同 assetId 时幂等去重，若在回收站则自动还原；不同目录走内容寻址写入，重复添加同一素材仍只保留一份副本。

const MEDIA_LABELS: Readonly<Record<CanvasProjectMediaType, string>> = {
  image: '图片',
  video: '视频',
  audio: '音频',
}

export const canvasProjectMediaMessages = {
  projectGone: '未找到该画布项目，可能已归档或删除。',
  folderUnreachable: '该画布项目的工作文件夹当前无法访问，素材未添加。',
  unavailable: '暂时无法添加到画布，请稍后重试。',
} as const

export interface CanvasProjectMediaIntakeOptions {
  projects: Pick<CanvasProjectStore, 'list' | 'create'>
  assets: Pick<CanvasProjectAssetManager, 'holderOf' | 'forProject' | 'forNewWorkspace'>
  /** 新建项目默认落点（「文档 › 星芒画布」），与画布内新建项目一致。 */
  defaultProjectsDirectory: () => string
  /** 素材已抄进目标项目，只是来源标记写失败：不算失败，记一笔日志。 */
  onSourceError?(error: unknown, context: { userId: number; assetId: string; mediaType: CanvasProjectMediaType }): void
  /** 素材成功入库或从回收站还原后的脱敏通知钩子。 */
  onChanged?(event: AiAssetsChangedEvent): void
}

export type CanvasProjectMediaIntake = (userId: number, input: CanvasProjectMediaInput) => Promise<CanvasProjectMediaResult>

type VerifiedSourceMedia =
  | { mediaType: 'image'; bytes: Buffer }
  | { mediaType: 'video'; sourcePath: string }
  | { mediaType: 'audio'; sourcePath: string }

/**
 * 触碰任何项目之前先经各自受控资产库核验：当前账号归属、单链接普通文件、防重解析点、魔数与大小上限。
 * 视频与音频走 readOwnedRange(() => null) 做零整包读入的魔数/大小/防篡改复核，避免先为校验分配数百 MB 内存。
 */
async function verifyOwnedSourceMedia(
  holder: CanvasProjectAssetContext,
  userId: number,
  mediaType: CanvasProjectMediaType,
  assetId: string,
): Promise<VerifiedSourceMedia> {
  if (mediaType === 'image') {
    const { bytes } = await holder.images.readOwned(userId, assetId)
    return { mediaType: 'image', bytes }
  }
  if (mediaType === 'video') {
    const sourcePath = await holder.videos.resolveOwnedFilePath(userId, assetId)
    await holder.videos.readOwnedRange(userId, assetId, () => null)
    return { mediaType: 'video', sourcePath }
  }
  const sourcePath = await holder.audios.resolveOwnedFilePath(userId, assetId)
  await holder.audios.readOwnedRange(userId, assetId, () => null)
  return { mediaType: 'audio', sourcePath }
}

/** 目标项目素材库是否已经持有同编号的该类素材。 */
async function alreadyHoldsMedia(
  context: CanvasProjectAssetContext,
  userId: number,
  mediaType: CanvasProjectMediaType,
  assetId: string,
): Promise<boolean> {
  try {
    if (mediaType === 'image') await context.images.resolveOwnedFilePath(userId, assetId)
    else if (mediaType === 'video') await context.videos.resolveOwnedFilePath(userId, assetId)
    else await context.audios.resolveOwnedFilePath(userId, assetId)
    return true
  } catch {
    return false
  }
}

/** 经目标项目各自受控资产库写入导入副本（均按内容寻址去重并再查魔数与上限）。 */
async function storeVerifiedMedia(
  context: CanvasProjectAssetContext,
  userId: number,
  verified: VerifiedSourceMedia,
): Promise<string> {
  if (verified.mediaType === 'image') {
    return (await context.images.storeLocalBytes(userId, verified.bytes)).assetId
  }
  if (verified.mediaType === 'video') {
    return (await context.videos.storeLocalFile(userId, verified.sourcePath)).assetId
  }
  return (await context.audios.storeLocalFile(userId, verified.sourcePath)).assetId
}

async function removeStoredMedia(
  context: CanvasProjectAssetContext,
  userId: number,
  mediaType: CanvasProjectMediaType,
  assetId: string,
): Promise<void> {
  if (mediaType === 'image') await context.images.removeOwned(userId, assetId)
  else if (mediaType === 'video') await context.videos.removeOwned(userId, assetId)
  else await context.audios.removeOwned(userId, assetId)
}

async function markImported(
  context: CanvasProjectAssetContext,
  userId: number,
  assetId: string,
  mediaType: CanvasProjectMediaType,
  onSourceError: CanvasProjectMediaIntakeOptions['onSourceError'],
  notify: boolean,
): Promise<void> {
  // setSource 同时会清掉回收站里的 deletedAt 标记：客户重新添加它时立刻回到素材库。
  const write = notify
    ? context.media.setSource(userId, assetId, 'imported')
    : context.media.setSource(userId, assetId, 'imported', undefined, { notify: false })
  await write.catch((error) => onSourceError?.(error, { userId, assetId, mediaType }))
}

export function createCanvasProjectMediaIntake(options: CanvasProjectMediaIntakeOptions): CanvasProjectMediaIntake {
  async function intoNewProject(
    userId: number,
    name: string,
    verified: VerifiedSourceMedia,
  ): Promise<CanvasProjectMediaResult> {
    let directory: string
    try {
      directory = claimCanvasDefaultProjectFolder(options.defaultProjectsDirectory(), name)
    } catch (error) {
      throw new Error(`无法在「星芒画布」文件夹中新建项目（${describeCanvasDefaultProjectFolderFailure(error)}），${MEDIA_LABELS[verified.mediaType]}未添加。请在画布中新建项目后重试。`)
    }
    // 素材先写进新文件夹，最后才登记项目：任意一步出错就原子移除刚写入的素材并收回整个空文件夹树。
    let context: CanvasProjectAssetContext | undefined
    let storedAssetId: string | undefined
    try {
      context = options.assets.forNewWorkspace(directory)
      storedAssetId = await storeVerifiedMedia(context, userId, verified)
      const created = await options.projects.create(userId, name, directory)
      await markImported(context, userId, storedAssetId, verified.mediaType, options.onSourceError, !options.onChanged)
      options.onChanged?.({ mediaType: verified.mediaType, reason: 'imported', assetId: storedAssetId })
      return {
        projectId: created.project.id,
        projectName: displayCanvasProjectName(created.project.name),
        created: true,
        assetId: storedAssetId,
        mediaType: verified.mediaType,
      }
    } catch (error) {
      if (context && storedAssetId) {
        await removeStoredMedia(context, userId, verified.mediaType, storedAssetId).catch(() => undefined)
      }
      releaseCanvasDefaultProjectFolderTree(directory)
      throw error
    }
  }

  return async function addMediaToCanvasProject(userId, input) {
    // 1. 先按媒体类型找到来源库并核验资产归属、魔数与上限；不合法则不碰任何项目或目录。
    const holder = await options.assets.holderOf(userId, input.mediaType, input.assetId)
    const verified = await verifyOwnedSourceMedia(holder, userId, input.mediaType, input.assetId)
    if ('newProjectName' in input) return intoNewProject(userId, input.newProjectName, verified)

    // 2. 项目编号只在当前账号未归档项目中认领（I5）。
    const project = (await options.projects.list(userId)).find((entry) => entry.id === input.projectId && !entry.archivedAt)
    if (!project) throw new Error(canvasProjectMediaMessages.projectGone)

    let target: CanvasProjectAssetContext
    try {
      target = await options.assets.forProject(userId, project.id)
    } catch {
      // 不透出系统错误和路径，统一替换为可上屏中文说明。
      throw new Error(canvasProjectMediaMessages.folderUnreachable)
    }

    // 3. 同库或目标项目已持有同 assetId：幂等去重；若在回收站则自动还原。
    if (target === holder || await alreadyHoldsMedia(target, userId, input.mediaType, input.assetId)) {
      if ((await target.metadata.getAll(userId))[input.assetId]?.deletedAt) {
        if (options.onChanged) await target.media.restore(userId, input.assetId, { notify: false })
        else await target.media.restore(userId, input.assetId)
        options.onChanged?.({ mediaType: input.mediaType, reason: 'restored', assetId: input.assetId })
      }
      return {
        projectId: project.id,
        projectName: displayCanvasProjectName(project.name),
        created: false,
        assetId: input.assetId,
        mediaType: input.mediaType,
      }
    }

    // 4. 跨目录导入：内容寻址去重写入并记为 imported（若该项目回收站中已有同内容副本，setSource 自动还原）。
    const storedAssetId = await storeVerifiedMedia(target, userId, verified)
    await markImported(target, userId, storedAssetId, input.mediaType, options.onSourceError, !options.onChanged)
    options.onChanged?.({ mediaType: input.mediaType, reason: 'imported', assetId: storedAssetId })
    return {
      projectId: project.id,
      projectName: displayCanvasProjectName(project.name),
      created: false,
      assetId: storedAssetId,
      mediaType: input.mediaType,
    }
  }
}
