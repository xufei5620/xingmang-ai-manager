import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFile } from '../bounded-file'
import { attachmentName, describePickedPicture, inspectPickedFile } from '../picked-file'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertNoReparseComponents, writeAtomicSafeBinaryFile } from '../safe-local-data'
import { CanvasFailure } from './canvas-failure'
import { maximumPictureBytes } from './canvas-library'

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

/** 放进客户选的文件夹：重名的加数字，绝不盖掉原来的。写一半失败就把那半份删掉。 */
export async function addPictureToFolder(folder: string, name: string, bytes: Buffer): Promise<void> {
  if (!path.isAbsolute(folder) || path.basename(name) !== name) throw new Error('图片另存地址无效')
  const directory = resolveRelocatedPath(folder)
  assertNoReparseComponents(directory, '图片另存文件夹')
  const { name: stem, ext } = path.parse(name)
  for (let index = 1; index < 1_000; index += 1) {
    const target = path.join(directory, index === 1 ? name : `${stem} ${index}${ext}`)
    let handle: fs.promises.FileHandle
    try {
      handle = await fs.promises.open(target, 'wx', 0o644)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      await handle.writeFile(bytes)
      await handle.sync()
      await handle.close()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.promises.unlink(target).catch(() => undefined)
      throw error
    }
    return
  }
  throw new Error('同名的图片太多了')
}
