import fs from 'node:fs'
import { uiPageNames } from './ui-page-names'

// D29（推测，没在真机上核）：Mac 上「桌面」「文稿」「下载」受系统保护，星芒自己查里面的
// 文件夹在不在也要过「文件和文件夹」授权。客户点过「不允许」以后，stat 拿到的是 EPERM /
// EACCES，文件夹其实还在；以前 existsSync 把它当成「不存在」，客户重新选同一个文件夹，
// 下次重开星芒又报。终端那边的授权另算（cli-exit-hint.ts），所以这句让客户两项都打开。
export const macosWorkspaceAccessDeniedMessage = `Mac 未允许星芒访问该文件夹。请打开「系统设置 › 隐私与安全性 › 文件和文件夹」，开启「星芒AI管理工具」和「终端」两项，然后再次${uiPageNames().openAgain}。`

function isAccessDenied(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EACCES'
}

/**
 * 打开工具前查一次项目文件夹。不在、不是文件夹，报 missingMessage：界面认的是这句里的
 * 「项目文件夹不存在」（老说法「工作目录不存在」也认），认出来就退回目录选择器（recent-workspaces.ts 的 isMissingWorkspace）。
 * Mac 上不让看时报上面那句，不退回选择器：换个文件夹解决不了授权，重选同一个下次照样报。
 * Windows、Linux 不让看照旧当成不存在，跟以前 existsSync 的结果一样。
 */
export function assertWorkspaceDirectory(
  workspace: string,
  platform: NodeJS.Platform,
  missingMessage: string,
  statSync: (target: string) => fs.Stats = fs.statSync,
): void {
  let stats: fs.Stats
  try {
    stats = statSync(workspace)
  } catch (error) {
    if (platform === 'darwin' && isAccessDenied(error)) {
      throw new Error(macosWorkspaceAccessDeniedMessage, { cause: error })
    }
    throw new Error(missingMessage, { cause: error })
  }
  if (!stats.isDirectory()) throw new Error(missingMessage)
}

/**
 * 给自己管项目的 Codex 桌面端用：记着的文件夹不在、不是文件夹，返回 null，调用方不带文件夹打开，
 * Codex 回到它自己上次的项目（Windows 那边一直是这样）。照 assertWorkspaceDirectory 报「项目文件夹不存在，
 * 请重新选择」行不通：桌面端那张卡上没有地方选，点「重试」还是同一句（0.2.24 Mac 真机）。
 * Mac 上不让看照旧报上面那句授权：文件夹还在，不带它打开会让人以为项目丢了。
 */
export function existingWorkspaceDirectory(
  workspace: string,
  platform: NodeJS.Platform,
  statSync: (target: string) => fs.Stats = fs.statSync,
): string | null {
  let stats: fs.Stats
  try {
    stats = statSync(workspace)
  } catch (error) {
    if (platform === 'darwin' && isAccessDenied(error)) {
      throw new Error(macosWorkspaceAccessDeniedMessage, { cause: error })
    }
    return null
  }
  return stats.isDirectory() ? workspace : null
}
