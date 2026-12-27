import { createExternalShellLauncher, type ExternalShellLauncher } from '../../system-shell'
import type { UiDomainHostParts } from './types'

type ShellParts = Pick<UiDomainHostParts, 'platform' | 'windowsExecution'>

/** 启动时查过一次，这里不再查。没查出来的当作是管理员权限。 */
export function isElevatedProcess({ platform, windowsExecution }: ShellParts): boolean {
  return platform === 'win32' && windowsExecution.highIntegrity !== false
}

/**
 * 打开文件、文件夹、网址都用这一个，跟经典界面同一种办法：管理员权限下交给资源管理器。
 * 平常直接开，资源管理器会认错带逗号的路径和网址。
 */
export function createDomainExternalShell(
  parts: ShellParts,
  launchers: { brokered?: ExternalShellLauncher; direct?: ExternalShellLauncher } = {},
): ExternalShellLauncher {
  return isElevatedProcess(parts)
    ? launchers.brokered ?? createExternalShellLauncher({ platform: 'win32' })
    // 非 Windows 的那一份就是直接交给系统打开。
    : launchers.direct ?? createExternalShellLauncher({ platform: 'linux' })
}
