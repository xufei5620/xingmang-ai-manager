import path from 'node:path'
import { DEFAULT_MAXIMUM_IMAGE_BYTES } from './ai-asset-store'
import { stashedImageFileName } from './ai-unsaved-image-stash'
import { MAXIMUM_VIDEO_TASK_FILE_BYTES, parseRecoveryVideoTasks } from './ai-video-task-store'
import { assertRecoveryPath, readRecoveryFile, recoveryDirectoryExists } from './recovery-files'
import { parseStrictJson, validRequestId } from './recovery-inbox-v1'
import { scanRecoveryDirectory } from './recovery-record-index'
import { assertSafeDataFiles } from './safe-local-data'

const IMAGE_BATCH_SIZE = 32
const MAXIMUM_IMAGE_NAMES = 4_096
const MAXIMUM_STASH_BYTES = 512 * 1024 * 1024
const IMAGE_NAME = /^[a-f0-9]{64}\.(png|jpg|webp)$/

type VideoSource = ReturnType<typeof parseRecoveryVideoTasks> & {
  /** The file is there but its contents cannot be read. The lists are empty because nothing is known, not because nothing was ordered. */
  damaged?: true
}
export interface RecoverySources {
  'chat-video': VideoSource
  'canvas-video': VideoSource
}

function accountDirectory(oldRoot: string, area: string, userId: number): string {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('找回作品的账号标识无效')
  // Check the caller's root before join can normalize a relative segment away.
  assertRecoveryPath(oldRoot)
  return path.join(oldRoot, area, 'user-' + userId)
}

// One table that a power cut left empty or half written must not take the other
// table and the images with it. The file itself is never repaired or removed.
function readableVideoSource(raw: Buffer | null, userId: number): VideoSource {
  if (raw === null) return { tasks: [], finished: [], unconfirmed: [] }
  try { return parseVideoSource(raw, userId) }
  catch { return { tasks: [], finished: [], unconfirmed: [], damaged: true } }
}

function parseVideoSource(raw: Buffer, userId: number): VideoSource {
  const source = parseRecoveryVideoTasks(parseStrictJson(raw, MAXIMUM_VIDEO_TASK_FILE_BYTES), userId)
  const { tasks, finished, unconfirmed } = source
  // Use the same unique keys as the old writer. An unconfirmed retry can
  // coexist with another list's entry. The inbox must see both pieces of evidence.
  if (new Set(tasks.map((task) => task.taskId)).size !== tasks.length
    || new Set(finished.map((entry) => entry.requestId)).size !== finished.length
    || new Set(unconfirmed.map((entry) => entry.requestId)).size !== unconfirmed.length
    || [...tasks, ...finished, ...unconfirmed].some((entry) => !validRequestId(entry.requestId))) {
    throw new Error('无法核对旧版视频任务记录')
  }
  return source
}

export async function readRecoverySources(oldRoot: string, userId: number, assertCurrent: () => void): Promise<RecoverySources> {
  assertCurrent()
  const chat = path.join(accountDirectory(oldRoot, 'chat-video-tasks', userId), 'video-tasks.json')
  const chatBytes = await readRecoveryFile(chat, MAXIMUM_VIDEO_TASK_FILE_BYTES)
  assertCurrent()
  const chatSource = readableVideoSource(chatBytes, userId)
  const canvas = path.join(accountDirectory(oldRoot, 'canvas-video-tasks', userId), 'video-tasks.json')
  const canvasBytes = await readRecoveryFile(canvas, MAXIMUM_VIDEO_TASK_FILE_BYTES)
  assertCurrent()
  return { 'chat-video': chatSource, 'canvas-video': readableVideoSource(canvasBytes, userId) }
}

function assertImageName(name: string): void {
  if (typeof name !== 'string' || !IMAGE_NAME.test(name)) throw new Error('暂存图片的文件名无效')
}

export async function listRecoveryImages(oldRoot: string, userId: number, assertCurrent: () => void): Promise<string[]> {
  assertCurrent()
  const directory = accountDirectory(oldRoot, 'ai-unsaved-images', userId)
  if (!recoveryDirectoryExists(directory)) return []
  const names: string[] = []
  const digests = new Set<string>()
  let bytes = 0
  let batch: string[] = []
  // Check metadata only. Opening image bodies belongs to the individual
  // delivery attempt, after the inbox has persisted the intent.
  function checkBatch(): void {
    assertRecoveryPath(directory)
    const sizes = assertSafeDataFiles(directory, batch, '暂存图片')
    for (const [index, size] of sizes.entries()) {
      // An empty or impossibly large file holds no image to bring back.
      if (!size || size > DEFAULT_MAXIMUM_IMAGE_BYTES) continue
      bytes += size
      if (bytes > MAXIMUM_STASH_BYTES) throw new Error('暂存图片总量超过安全上限')
      names.push(batch[index])
    }
    batch = []
  }
  await scanRecoveryDirectory(directory, assertCurrent, async (entry) => {
    // Unfinished writes of the old app and files of the system itself, such as
    // desktop.ini. They are left alone and must not block the real images.
    if (!entry.isFile() || !IMAGE_NAME.test(entry.name)) return
    const digest = entry.name.slice(0, 64)
    if (digests.has(digest) || digests.size >= MAXIMUM_IMAGE_NAMES) throw new Error('无法核对暂存图片目录')
    digests.add(digest)
    batch.push(entry.name)
    if (batch.length === IMAGE_BATCH_SIZE) checkBatch()
  })
  assertCurrent()
  if (batch.length) checkBatch()
  return names.sort()
}

export async function readRecoveryImage(oldRoot: string, userId: number, name: string): Promise<Buffer> {
  assertImageName(name)
  const file = path.join(accountDirectory(oldRoot, 'ai-unsaved-images', userId), name)
  const bytes = await readRecoveryFile(file, DEFAULT_MAXIMUM_IMAGE_BYTES)
  if (!bytes || stashedImageFileName(bytes) !== name) throw new Error('无法核对暂存图片内容')
  return bytes
}
