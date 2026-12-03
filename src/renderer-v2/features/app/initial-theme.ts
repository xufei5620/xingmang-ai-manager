import type { AppSettingsV2 } from '../../../../electron/ipc-contract'

export interface InitialAppearance {
  theme: AppSettingsV2['theme']
  highContrast: boolean
  largeText: boolean
  reducedMotion: boolean
}

/**
 * 第一帧用哪套颜色和无障碍外观。主进程开窗时把解析出的深浅色与高对比度/大字/减少动画
 * 拼进地址查询参数（main.ts 的 resolveMainWindowUrl），设置要等启动那一轮 IPC 回来才有；
 * 以前这里只写浅色，选了深色、「跟随系统」或高对比度的人开窗先闪一帧旧配色。
 */
export function initialTheme(search: string): AppSettingsV2['theme'] {
  return new URLSearchParams(search).get('theme') === 'dark' ? 'dark' : 'light'
}

export function initialAppearance(search: string): InitialAppearance {
  const params = new URLSearchParams(search)
  return {
    theme: initialTheme(search),
    highContrast: params.get('hc') === '1',
    largeText: params.get('largeText') === '1',
    reducedMotion: params.get('reducedMotion') === '1',
  }
}

export function syncThemeColorMeta(doc: Document, theme: 'light' | 'dark', highContrast = false): void {
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) return
  meta.content = highContrast
    ? theme === 'dark' ? '#07080A' : '#FFFFFF'
    : theme === 'dark' ? '#101116' : '#FBFAF6'
}
