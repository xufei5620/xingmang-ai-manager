import fs from 'node:fs'
import path from 'node:path'

/**
 * 主进程里的 fs 被 Electron 的 asar 层改过：路径里带 `.asar` 的一律当成压缩包里的文件夹回答。
 * Node 的递归删除先 lstat 再决定怎么删，拿到「是文件夹」就对 Contents/Resources/app.asar 调 rmdir，
 * 系统回「不是目录」时它当成已经没了，最后删外层的 Resources 报 ENOTEMPTY。Codex 桌面端（Mac 上的
 * ChatGPT.app）和 Claude Desktop 都是 Electron 应用，删它们的副本次次撞上（2026-11-06 yoyo 的 Mac）。
 * Electron 自带的 original-fs 是没改过的那份；不在 Electron 里（单元测试）时 node:fs 本来就没改过。
 */
function unpatchedFileSystem(): typeof fs {
  return process.versions.electron ? require('original-fs') as typeof fs : fs
}

/**
 * 整个删掉一个目录（不在就算删完了）。跟 fs.promises.rm 一样不跟着链接走：里面的链接只删链接本身。
 * 删别家应用的副本、放过应用的暂存目录都走这里。
 */
export async function removeTree(target: string): Promise<void> {
  await unpatchedFileSystem().promises.rm(target, { recursive: true, force: true })
}

const busyCodes = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'])

function removeEntry(target: string): void {
  const files = unpatchedFileSystem()
  // lstat 把符号链接和 Windows 的联接都认作链接：只删链接本身，绝不进去。
  if (!files.lstatSync(target).isDirectory()) {
    files.unlinkSync(target)
    return
  }
  for (const name of files.readdirSync(target)) removeEntry(path.join(target, name))
  files.rmdirSync(target)
}

/**
 * 只给没法等的地方用（退出时的清理、整段都是同步的备份事务），别的一律用 removeTree。
 * 不用 fs.rmSync 的 recursive：Electron 自带的那份在 Windows 上会顺着里面的联接，把联接指向的
 * 文件夹也删空。目录不在时抛 ENOENT。`retries` 是刚好被占用时隔 20 毫秒再试几次。
 */
export function removeTreeSync(target: string, retries = 0): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      removeEntry(target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= retries || !code || !busyCodes.has(code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}
