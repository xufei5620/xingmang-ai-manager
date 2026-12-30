import { namePicture } from '../picked-file'
import type { CanvasErrorCode } from '../ui-bridge/core/canvas-contract'

/** 能直接给客户看的失败。没包成这个的，一律按「没读到」「没存上」说，不把系统原话交出去。 */
export class CanvasFailure extends Error {
  constructor(readonly code: CanvasErrorCode, message: string) { super(message) }
}

/** 图片自己有问题的写出是哪一张；文件夹、硬盘的问题跟哪一张没关系，照原话说。 */
export function nameFailure(failure: CanvasFailure, name: string): CanvasFailure {
  return failure.code === 'PICTURE_UNSUPPORTED' ? new CanvasFailure(failure.code, namePicture(failure.message, name)) : failure
}

export const canvasMessages = {
  groupUnread: '有一组没读到，点一下重试。',
  folderMoving: '正在更换素材文件夹，请稍等。一直没换好的，请到「设置 › 数据隐私」看一下。',
  folderNotReady: '素材文件夹还不能用，请到「设置 › 数据隐私」看一下。',
  readFailed: '没有读出来，请稍后再试。',
  writeFailed: '没有存上，请看看硬盘空间，再试一次。',
  projectMissing: '没有找到这个画布，可能已经删掉了。',
  projectDamaged: '这个画布的文件坏了，打不开。原文件还留着，可以联系客服帮忙看。',
  projectNewer: '这个画布是用更新的版本存的，请先更新星芒再打开。',
  projectChanged: '文件夹里已经有另一份，这次没有存。',
  projectLimit: '画布太多了，请先删掉不用的再新建。',
  assetMissing: '没有找到这张图片，可能已经移走了。',
  assetElsewhere: '素材在原来的素材文件夹里，接上那块硬盘后再试。',
  pictureElsewhere: '图片在原来的素材文件夹里，接上那块硬盘后再试。',
  videoElsewhere: '视频在原来的素材文件夹里，接上那块硬盘后再试。',
  videoMissing: '没有找到这段视频，可能已经移走了。',
  pictureUnsupported: '这张图片打不开，请换成 PNG、JPG 或 WebP 再试。',
  pictureTooLarge: '图片太大了，请换一张 64 MB 以内的。',
  pictureTooManyPixels: '这张图片的尺寸太大了，请换一张小一点的。',
} as const
