import type { PlatformSystemService } from './system-service'

// 系统设置（主题、高对比度、开机启动、通知和隐私开关）由 desktop-entry.ts 那一侧建起来，1.0 界面的
// 设置接口在 main.ts 这一侧。两边同进程、互不 import，照 host-notification-bridge.ts 留一个转接口。
// 主窗口建出来以前是 null。
let current: PlatformSystemService | null = null

export function platformSystemService(): PlatformSystemService | null {
  return current
}

export function attachPlatformSystemService(service: PlatformSystemService): void {
  current = service
}

export function detachPlatformSystemService(service: PlatformSystemService): void {
  // 只摘得掉自己：后接上的那个不受影响。
  if (current === service) current = null
}
