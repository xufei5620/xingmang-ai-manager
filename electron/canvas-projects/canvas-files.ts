import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { copyBoundedFileExclusive, readBoundedFile } from '../bounded-file'
import { attachmentName, describePickedPicture, inspectPickedFile } from '../picked-file'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertNoReparseComponents, assertSafeDataFile, renameWithTransientRetry, writeAtomicSafeBinaryFile } from '../safe-local-data'
import { CanvasFailure } from './canvas-failure'
import { maximumPictureBytes, maximumVideoBytes } from './canvas-library'

// 路径只从系统的选文件窗口来，用完就丢，不交给界面、不记日志。

export async function readPickedPicture(filePath: string): Promise<{ readonly name: string; readonly bytes: Buffer }> {
  const bytes = await readBoundedFile(filePath, maximumPictureBytes, '图片').catch(() => null)
  if (bytes?.length) return { name: path.basename(filePath), bytes }
  const problem = bytes ? 'empty' : await inspectPickedFile(filePath, maximumPictureBytes)
  throw new CanvasFailure('PICTURE_UNSUPPORTED', describePickedPicture(problem, attachmentName(filePath), maximumPictureBytes))
}

/** 客户在另存为窗口里已经同意覆盖。别的软件也要能打开，所以权限按普通文件给。 */
export async function writePickedPicture(filePath: string, bytes: Buffer): Promise<void> {
  if (!path.isAbsolute(filePath)) throw new Error('图片另存地址无效')
  await writeAtomicSafeBinaryFile(filePath, bytes, '图片另存文件', { mode: 0o644 })
}

/** 视频可能有几百 MB，按文件抄，不读进内存。先在旁边抄好再换上去：抄一半断电，原来那份还在。 */
export async function copyPickedVideo(source: string, filePath: string): Promise<void> {
  if (!path.isAbsolute(filePath)) throw new Error('视频另存地址无效')
  const target = resolveRelocatedPath(filePath)
  const directory = path.dirname(target)
  function assertTarget(): void {
    assertNoReparseComponents(directory, '视频另存文件夹')
    assertSafeDataFile(target, '视频另存文件')
  }
  assertTarget()
  const part = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`)
  try {
    await copyBoundedFileExclusive(source, part, maximumVideoBytes, '视频')
    await fs.promises.chmod(part, 0o644)
    await renameWithTransientRetry(part, target, assertTarget)
  } catch (error) {
    await fs.promises.unlink(part).catch(() => undefined)
    throw error
  }
}

/** 放进客户选的文件夹：重名的加数字，绝不盖掉原来的。写一半失败就把那半份删掉。 */
export function addPictureToFolder(folder: string, name: string, bytes: Buffer): Promise<void> {
  return addToFolder(folder, name, async (target) => {
    const handle = await fs.promises.open(target, 'wx', 0o644)
    try {
      await handle.writeFile(bytes)
      await handle.sync()
      await handle.close()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.promises.unlink(target).catch(() => undefined)
      throw error
    }
  })
}

export function addVideoToFolder(folder: string, name: string, source: string): Promise<void> {
  return addToFolder(folder, name, async (target) => {
    // 没抄完的它自己会删掉。
    await copyBoundedFileExclusive(source, target, maximumVideoBytes, '视频')
    await fs.promises.chmod(target, 0o644)
  })
}

/** `write` 只新建，已经有同名的抛 EEXIST。 */
async function addToFolder(folder: string, name: string, write: (target: string) => Promise<void>): Promise<void> {
  if (!path.isAbsolute(folder) || path.basename(name) !== name) throw new Error('图片另存地址无效')
  const directory = resolveRelocatedPath(folder)
  assertNoReparseComponents(directory, '图片另存文件夹')
  const { name: stem, ext } = path.parse(name)
  for (let index = 1; index < 1_000; index += 1) {
    try {
      return await write(path.join(directory, index === 1 ? name : `${stem} ${index}${ext}`))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('同名的文件太多了')
}
