import fs from 'node:fs'
import path from 'node:path'

/** 同一个位置在磁盘上真正的写法。还没有的往上找到最近一级已有的。 */
export function readActualPath(target: string): string {
  const rest: string[] = []
  for (let current = target; ; current = path.dirname(current)) {
    if (existsOnDisk(current)) return path.join(fs.realpathSync.native(current), ...rest)
    rest.unshift(path.basename(current))
    if (path.dirname(current) === current) return target
  }
}

/** 上一级被客户换成了普通文件，也是没有。 */
function existsOnDisk(target: string): boolean {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return false
    throw error
  }
}

/** 按磁盘上真正的写法，target 在 root 里的相对位置。 */
export function readActualRelativePath(root: string, target: string): string {
  return path.relative(fs.realpathSync.native(root), readActualPath(target)).split(path.sep).join('/')
}
