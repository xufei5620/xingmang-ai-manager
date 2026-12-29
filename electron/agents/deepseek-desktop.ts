import { staleAccountMessage } from '../account-work-gate'
import { createDeepSeekDesktopClient, type ExternalClientRuntimeOptions } from '../external-client-runtime'
import { inspectWindowsProcessorArchitecture } from '../windows-processor'

export type DeepSeekDesktopStatus =
  | { supported: false }
  | { supported: true; installed: false }
  | { supported: true; installed: true; version: string | null }

export interface DeepSeekDesktop {
  inspect(): Promise<DeepSeekDesktopStatus>
  launch(isCurrent: () => boolean): Promise<void>
}

interface DesktopOptions extends ExternalClientRuntimeOptions {
  platform: NodeJS.Platform
  macTranslated?: boolean
  windowsProcessor?: typeof inspectWindowsProcessorArchitecture
  enqueue(launch: () => Promise<void>): Promise<void>
}

export function createDeepSeekDesktop(options: DesktopOptions): DeepSeekDesktop {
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

  return {
    async inspect() {
      if (!await supported()) return { supported: false }
      return { supported: true, ...await client.inspect() }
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
