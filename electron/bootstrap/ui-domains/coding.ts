import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dialog } from 'electron'
import { createProjectChangesReader } from '../../code-workbench/git-changes'
import { createCodeWorkbench } from '../../code-workbench/service'
import { createCodeWorkbenchStore } from '../../code-workbench/store'
import { activeRelocatedFolderPolicy } from '../../relocated-folders'
import { createExternalShellLauncher } from '../../system-shell'
import type { CodeWorkbenchDomainService } from '../../ui-bridge/core/code-workbench-contract'
import { resolveCodexRemoteAvailability } from '../codex-remote'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** Mac 上有些文件夹双击是运行程序（.app 这一类），不当成工作文件夹打开。 */
const runnableFolder = /\.(?:app|command|workflow|prefpane|pkg|mpkg|action|bundle|plugin|kext|service|saver)$/i

function isFolder(folder: string): boolean {
  if (process.platform === 'darwin' && runnableFolder.test(folder)) return false
  try {
    return path.isAbsolute(folder) && fs.statSync(folder).isDirectory()
  } catch {
    return false
  }
}

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

/** 出错时只记是哪一步、哪一类错：系统的报错里带着客户的完整路径。 */
function describeError(error: unknown): string {
  const { name, code } = error instanceof Error ? error as Error & { readonly code?: unknown } : { name: typeof error, code: undefined }
  return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? `${name} ${code}` : name
}

type CodingEnvironment = Pick<
  UiDomainEnvironment,
  'userDataDirectory' | 'platform' | 'windowsExecution' | 'runtimeLog' | 'accountSessionReady' | 'captureAccount' | 'mainWindow' | 'nativeChat'
>

/** 经典界面里没有首页那一份对话服务，不出入口。 */
export function createCodingRuntime(environment: CodingEnvironment): UiDomainRuntime<CodeWorkbenchDomainService> | null {
  const { nativeChat: chat, runtimeLog } = environment
  if (!chat) return null
  // 管理员身份或者说不清时交给资源管理器去开：自己直接开，会把管理员权限带给打开的窗口。跟手机遥控用同一个结论。
  const elevated = resolveCodexRemoteAvailability(environment.platform, environment.windowsExecution) !== null
  const folderShell = elevated ? createExternalShellLauncher() : createExternalShellLauncher({ platform: 'linux' })
  let disposed = false

  const workbench = createCodeWorkbench({
    chat,
    store: createCodeWorkbenchStore(environment.userDataDirectory),
    // 按管理员身份处理时没有这一条（relocated-folders.ts）。那时不对工作文件夹运行 Git。
    readChanges: createProjectChangesReader({ allowed: () => activeRelocatedFolderPolicy() !== null }),
    homeDirectory: os.homedir(),
    captureAccount: environment.captureAccount,
    async chooseFolder() {
      const window = environment.mainWindow()
      if (!window) return null
      const result = await dialog.showOpenDialog(window, { title: '选择工作文件夹', properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    async confirmCleanup({ name, tasks, unfinished }) {
      const window = environment.mainWindow()
      if (!window) return false
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        title: '清理旧项目',
        message: `已达数量上限，清理已从列表移除的「${name}」吗？`,
        detail: `将永久删除这个项目的 ${tasks} 条任务，其中 ${unfinished} 条未完成。项目里的对话列表、窗口布局和已查看标记也会清除。文件夹和对话内容会保留。`,
        buttons: ['取消', '清理并继续'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return response === 1
    },
    isFolder,
    openFolder: (folder) => folderShell.openPath(folder),
    now: () => new Date(),
    createId: randomUUID,
    setTimer: startTimer,
    onError: (step, error) => runtimeLog.log('warn', 'main', 'coding.step-failed', '智能编程有一步没有完成', { step, error: describeError(error) }),
  })

  function follow(): void {
    if (!disposed) void workbench.followAccount()
  }

  void environment.accountSessionReady.then(follow, () => undefined)

  return {
    service: workbench.service,
    quiesce: workbench.quiesce,
    accountChanged({ userChanged }) {
      if (userChanged) workbench.forgetAccount()
    },
    transitionSettled: follow,
    prepareToQuit: workbench.prepareToQuit,
    // 准备退出时对话停了不发事件，正在写的那条要对一遍，不然一直显示进行中。
    quitAborted: follow,
    dispose() {
      disposed = true
      workbench.dispose()
    },
  }
}
