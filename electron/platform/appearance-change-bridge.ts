export interface PlatformAppearanceSnapshot {
  theme: 'light' | 'dark'
  highContrast: boolean
}

// 设置「高对比度」或「主题」在平台系统服务层变化后（install-system-api.ts），同步通知主进程刷新
// 主窗口标题栏按钮调色板与画布外观（main.ts）。沿用 privacy-change-bridge.ts 模式，零新增 IPC。
type AppearanceChangeListener = (appearance: PlatformAppearanceSnapshot) => void

let listener: AppearanceChangeListener | null = null
// 平台服务每变一样（通知、隐私开关这些）都会推一次整份状态；外观没变时不再叫主进程重刷标题栏、
// 也不再给画布窗口重发一遍外观。
let lastDelivered: PlatformAppearanceSnapshot | null = null

/** 返回摘掉自己的函数；只摘得掉自己，后接上的那个不受影响。 */
export function attachAppearanceChangeListener(next: AppearanceChangeListener): () => void {
  listener = next
  return () => {
    if (listener === next) listener = null
  }
}

export function notifyAppearanceChanged(appearance: PlatformAppearanceSnapshot): void {
  if (lastDelivered && lastDelivered.theme === appearance.theme && lastDelivered.highContrast === appearance.highContrast) return
  lastDelivered = { theme: appearance.theme, highContrast: appearance.highContrast }
  listener?.(appearance)
}
