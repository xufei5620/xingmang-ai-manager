import type { ChatDroppedFile } from '../../core/chat-contract'
import type { DroppedFiles } from '../ui/use-file-drop'

export const folderDropHint = '暂不支持拖入文件夹，请在新建时选择工作文件夹'
export const dropAgainHint = '上一次选的还在添加，请稍后再拖一次'

// 跟主进程那份 chatDropLimits 一样：超过的它也不收，不用读出来。
const maximumFiles = 32
const maximumBytes = 20 * 1024 * 1024
const headBytes = 16

/** 太大的、比能加的还多的都不读内容，只交开头几个字节。为什么没加上由主进程说。 */
export async function readDroppedFiles({ files }: Pick<DroppedFiles, 'files'>, remaining: number): Promise<ChatDroppedFile[]> {
  return Promise.all(files.slice(0, maximumFiles).map(async (file) => {
    const whole = files.length <= remaining && file.size <= maximumBytes
    // 正被别的软件占着、刚被挪走的读不出来，照样交名字和大小，让客户知道是哪一个。
    const bytes = await (whole ? file : file.slice(0, headBytes)).arrayBuffer().catch(() => new ArrayBuffer(0))
    return { name: file.name || '附件', sizeBytes: file.size, bytes: new Uint8Array(bytes) }
  }))
}
