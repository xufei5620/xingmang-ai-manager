import os from 'node:os'
import { staleAccountMessage } from '../account-work-gate'
import { createDeepSeekDesktopClient, type ExternalClientRuntimeOptions } from '../external-client-runtime'
import type { SystemService } from '../system-service'
import { inspectWindowsProcessorArchitecture } from '../windows-processor'
import { withDeepSeekDesktopDownload } from './deepseek-desktop-download'
import { installDeepSeekMac, uninstallDeepSeekMac } from './deepseek-desktop-mac'
import { installDeepSeekWindows, uninstallDeepSeekWindows } from './deepseek-desktop-windows'

export type DeepSeekDesktopStatus =
  | { supported: false }
  | { supported: true; installed: false }
  // path 只留在主进程：卸载时拿它认出客户确认的那一份，不交给界面，也不写进日志。
  | { supported: true; installed: true; version: string | null; path: string }

export interface DeepSeekDesktopChange {
  readonly signal: AbortSignal
  assertCurrent(): void
  assertAllowed(): Promise<void>
  report(phase: 'queued' | 'checking' | 'downloading' | 'verifying' | 'installing', percent?: number): void
}

export interface DeepSeekDesktopUninstall extends DeepSeekDesktopChange {
  /** 客户点「卸载」时页面上那一份。 */
  readonly confirmed: DeepSeekDesktopCopy
}

export interface DeepSeekDesktopCopy {
  readonly path: string
  readonly version: string | null
}

export interface DeepSeekDesktop {
  inspect(): Promise<DeepSeekDesktopStatus>
  launch(isCurrent: () => boolean): Promise<void>
  install?(request: DeepSeekDesktopChange): Promise<void>
  uninstall?(request: DeepSeekDesktopUninstall): Promise<void>
}

interface DesktopOptions extends ExternalClientRuntimeOptions {
  platform: NodeJS.Platform
  macTranslated?: boolean
  windowsProcessor?: typeof inspectWindowsProcessorArchitecture
  enqueue(launch: () => Promise<void>): Promise<void>
  enqueueChange: SystemService['enqueueDeepSeekDesktopChange']
  download?: typeof withDeepSeekDesktopDownload
  installWindows?: typeof installDeepSeekWindows
  uninstallWindows?: typeof uninstallDeepSeekWindows
  installMac?: typeof installDeepSeekMac
  uninstallMac?: typeof uninstallDeepSeekMac
}

function assertSameCopy(found: DeepSeekDesktopCopy | null, expected: DeepSeekDesktopCopy | null): void {
  if (found?.path === expected?.path && found?.version === expected?.version) return
  throw new Error('DeepSeek 桌面版的安装已变动，请重新检测。')
}

export function createDeepSeekDesktop(options: DesktopOptions): Required<DeepSeekDesktop> {
  const client = createDeepSeekDesktopClient(options)
  const arch = options.architecture ?? process.arch
  // Windows ARM 模拟 x64 时进程架构不作数。反过来，经 Rosetta 运行的星芒可以打开原生 ARM 应用。
  async function supported(): Promise<boolean> {
    if (options.platform === 'darwin') return arch === 'arm64' || options.macTranslated === true
    if (options.platform !== 'win32' || arch !== 'x64') return false
    const chip = await (options.windowsProcessor ?? inspectWindowsProcessorArchitecture)({ platform: 'win32' })
    if (!chip) throw new Error('未能确认电脑的处理器类型，请重新检测。')
    return chip === 'x64'
  }

  // Without `confirmed` this is an install and nothing may be there yet.
  function change(request: DeepSeekDesktopChange, confirmed: DeepSeekDesktopCopy | null): Promise<void> {
    const action = confirmed ? 'uninstall' : 'install'
    const { signal } = request
    const assertCurrent = () => {
      signal.throwIfAborted()
      request.assertCurrent()
    }
    return options.enqueueChange(action, async fetchImpl => {
      assertCurrent()
      request.report('checking')
      const { platform, windowsExecutionMode = 'trusted-only' } = options
      if ((platform !== 'win32' && platform !== 'darwin') || !await supported()) {
        throw new Error('此电脑暂不支持安装 DeepSeek 桌面版，请使用命令行版。')
      }
      if (platform === 'win32' && windowsExecutionMode !== 'same-user') {
        throw new Error('请以普通方式重新打开星芒，再安装或卸载 DeepSeek 桌面版。')
      }
      const installed = await client.locate()
      assertCurrent()
      if (!confirmed && installed) throw new Error('DeepSeek 桌面版已安装，请在原版内更新。')
      if (confirmed && !installed) throw new Error('未找到 DeepSeek 桌面版，请重新检测。')
      // 另一份也过得了签名核对，但客户点头的不是它。
      if (confirmed) assertSameCopy(installed, confirmed)
      if (installed?.running) throw new Error('DeepSeek 桌面版正在运行，请先退出再重试。')

      // The queue cannot prevent a customer from installing or opening the
      // original app outside Xingmang during the download or signature check.
      async function beforeChange(): Promise<void> {
        assertCurrent()
        if (action === 'install') await request.assertAllowed()
        assertCurrent()
        const current = await client.locate()
        assertCurrent()
        assertSameCopy(current, confirmed)
        if (current?.running) throw new Error('DeepSeek 桌面版正在运行，请先退出再重试。')
        request.report('installing')
      }
      const guard = { signal, assertCurrent, beforeChange }
      const userHome = options.userHome ?? os.homedir()
      if (installed) {
        if (platform === 'win32') {
          await (options.uninstallWindows ?? uninstallDeepSeekWindows)(installed.path, {
            ...guard, windowsExecutionMode, version: installed.version ?? undefined,
          })
        } else {
          await (options.uninstallMac ?? uninstallDeepSeekMac)(installed.path, { ...guard, userHome })
        }
        if (await client.locate()) throw new Error('仍检测到 DeepSeek 桌面版，请检查安装位置后重试。')
        return
      }

      await request.assertAllowed()
      assertCurrent()
      await (options.download ?? withDeepSeekDesktopDownload)({
        platform, windowsExecutionMode, fetchImpl, signal, assertCurrent,
        onProgress: percent => request.report('downloading', percent),
      }, async (file, version) => {
        assertCurrent()
        request.report('verifying')
        if (platform === 'win32') {
          await (options.installWindows ?? installDeepSeekWindows)(file, { ...guard, windowsExecutionMode, version })
        } else {
          await (options.installMac ?? installDeepSeekMac)(file, { ...guard, userHome, version })
        }
      })
      if (!await client.locate()) throw new Error('未检测到安装好的 DeepSeek 桌面版，请重新检测。')
    }, { signal, waitNotice: { waiting: () => request.report('queued') } })
  }

  return {
    install: request => change(request, null),
    uninstall: request => change(request, request.confirmed),
    async inspect() {
      if (!await supported()) return { supported: false }
      const found = await client.locate()
      return found ? { supported: true, installed: true, version: found.version, path: found.path } : { supported: true, installed: false }
    },
    launch(isCurrent) {
      return options.enqueue(async () => {
        if (!isCurrent()) throw new Error(staleAccountMessage)
        if (!await supported()) throw new Error('此电脑暂不支持打开 DeepSeek 桌面版，请使用命令行版。')
        await client.launch(isCurrent)
      })
    },
  }
}
