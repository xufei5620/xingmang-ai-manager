import type { App } from 'electron'
import { createLinuxAutostart } from './linux-autostart'
import { loginLaunchArgument } from './login-launch'

export interface StartAtLoginOptions {
  readonly app: Pick<App, 'getLoginItemSettings' | 'isPackaged'>
  readonly platform: NodeJS.Platform
  readonly executablePath: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** “开机自动启动”现在真的管用没有。只看不改，改在设置里（platform/system-service.ts）。读不出来当没开。 */
export function inspectStartAtLogin({ app, platform, executablePath, env }: StartAtLoginOptions): boolean {
  if (!app.isPackaged) return false
  try {
    if (platform === 'win32') {
      const state = app.getLoginItemSettings({ path: executablePath, args: [loginLaunchArgument] })
      return state.openAtLogin && state.executableWillLaunchAtLogin
    }
    if (platform === 'darwin') {
      const state = app.getLoginItemSettings()
      return state.openAtLogin && state.status !== 'requires-approval'
    }
    return createLinuxAutostart({ env, executablePath }).inspect().enabled
  } catch {
    return false
  }
}
