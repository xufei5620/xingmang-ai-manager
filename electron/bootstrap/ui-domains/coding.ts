import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dialog, shell } from 'electron'
import { connectWorkbenchChat } from '../../code-workbench/chat-host'
import { createProjectChangesReader } from '../../code-workbench/git-changes'
import { createCodeWorkbench } from '../../code-workbench/service'
import { createCodeWorkbenchStore } from '../../code-workbench/store'
import { activeRelocatedFolderPolicy } from '../../relocated-folders'
import type { CodeWorkbenchDomainService } from '../../ui-bridge/core/code-workbench-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** Mac 上有些文件夹双击是运行程序（.app 这一类），不当成项目文件夹打开。 */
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
  UiDomainEnvironment, 'userDataDirectory' | 'runtimeLog' | 'accountSessionReady' | 'captureAccount' | 'mainWindow' | 'nativeChat' | 'hostOptions'
>

/** 对话服务还没有给主进程用的那几样时回 null，跟没接通一样，不出入口。 */
export function createCodingRuntime(environment: CodingEnvironment): UiDomainRuntime<CodeWorkbenchDomainService> | null {
  const chat = connectWorkbenchChat(environment.nativeChat)
  if (!chat) return null
  const { runtimeLog } = environment
  let disposed = false

  const workbench = createCodeWorkbench({
    chat,
    store: createCodeWorkbenchStore(environment.userDataDirectory),
    // 按管理员身份处理时没有这一条（relocated-folders.ts）。那时不对项目文件夹运行 Git。
    readChanges: createProjectChangesReader({ allowed: () => activeRelocatedFolderPolicy() !== null }),
    homeDirectory: os.homedir(),
    captureAccount: environment.captureAccount,
    async chooseFolder() {
      const window = environment.mainWindow()
      if (!window) return null
      const result = await dialog.showOpenDialog(window, { title: '选择项目文件夹', properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    isFolder,
    async openFolder(folder) {
      const { externalShell } = environment.hostOptions
      if (externalShell) return externalShell.openPath(folder)
      if (await shell.openPath(folder) !== '') throw new Error('文件夹未能打开')
    },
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
    dispose() {
      disposed = true
      workbench.dispose()
    },
  }
}
