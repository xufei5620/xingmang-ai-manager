import fs from 'node:fs'
import path from 'node:path'
import { resolveCheckedLocalPath } from './safe-local-data'

interface DirectoryInfo {
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface ConfigDirectoryProbe {
  lstat?: (target: string) => DirectoryInfo
  assertNoReparse?: (target: string, label: string) => void
}

/**
 * Validate a CLI config folder before handing it to the desktop shell. The
 * folder sits in the user's own writable home, so a junction planted there
 * would otherwise make Explorer open an attacker-chosen target (I8).
 *
 * 刻意不创建目录:「还没有生成」是真实状态,替用户建一个空目录只会让他以为
 * 配置已经写过了。
 */
export function assertOpenableConfigDirectory(
  directory: string,
  probe: ConfigDirectoryProbe = {},
): string {
  const label = '工具配置文件夹'
  const resolved = probe.assertNoReparse ? path.resolve(directory) : resolveCheckedLocalPath(directory, label)
  probe.assertNoReparse?.(resolved, label)
  let info: DirectoryInfo
  try {
    info = (probe.lstat ?? fs.lstatSync)(resolved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('该工具的配置文件夹尚未生成，连接当前账号或保存一次配置后将自动生成。')
    }
    throw new Error('工具配置文件夹无法读取')
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('工具配置文件夹必须是普通目录')
  return resolved
}
