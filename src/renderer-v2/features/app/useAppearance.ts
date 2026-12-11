import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from 'react'
import type { AppSettingsV2, XingmangApi } from '../../../../electron/ipc-contract'
import { errorMessage } from '../../business-common'
import { bindPlatformAppearance, platformApi } from '../../platform-api'
import { syncThemeColorMeta } from './initial-theme'
import { startupCheckFailure, type StartupNotice } from './startup-notice'
import { nextUiScale, type UiScaleShortcut } from './ui-scale-shortcut'
import type { WindowOs } from './window-os'
import type { AppApi, AppToast, Perform } from './runtime-context'

export type MotionFeel = 'apple' | 'spring' | 'crisp'

export const MOTION_FEEL_STORAGE_KEY = 'xingmang-ui-v2:motion-feel'
export const MOTION_FEEL_CHANGE_EVENT = 'xingmang:motion-feel-change'

const validMotionFeels = new Set<MotionFeel>(['apple', 'spring', 'crisp'])

export function resolveMotionFeel(value: string | null | undefined): MotionFeel {
  return value && validMotionFeels.has(value as MotionFeel) ? (value as MotionFeel) : 'apple'
}

export function readStoredMotionFeel(storage?: Pick<Storage, 'getItem'> | null): MotionFeel {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage
    return resolveMotionFeel(store?.getItem(MOTION_FEEL_STORAGE_KEY))
  } catch {
    return 'apple'
  }
}

interface MotionFeelWindow {
  localStorage?: Pick<Storage, 'getItem'>
  addEventListener?(type: string, listener: EventListener): void
  removeEventListener?(type: string, listener: EventListener): void
}

/**
 * 读取持久化手感偏好并监听设置页派发的 `'xingmang:motion-feel-change'` 与跨窗 `storage` 事件，
 * 始终同步至 `html[data-motion-feel]`（缺省或异常回退 `'apple'`）。
 */
export function bindMotionFeel(
  doc: Pick<Document, 'documentElement'>,
  win: MotionFeelWindow | undefined,
): () => void {
  const apply = (value: string | null | undefined) => {
    doc.documentElement.dataset.motionFeel = resolveMotionFeel(value)
  }
  apply(readStoredMotionFeel(win?.localStorage ?? null))
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => undefined
  }
  function onFeelChange(event: Event) {
    const detail = (event as CustomEvent<unknown>).detail
    if (typeof detail === 'string') apply(detail)
    else apply(readStoredMotionFeel(win?.localStorage ?? null))
  }
  function onStorage(event: Event) {
    const storageEvent = event as StorageEvent
    if (storageEvent.key && storageEvent.key !== MOTION_FEEL_STORAGE_KEY) return
    apply(typeof storageEvent.newValue === 'string' ? storageEvent.newValue : readStoredMotionFeel(win?.localStorage ?? null))
  }
  win.addEventListener(MOTION_FEEL_CHANGE_EVENT, onFeelChange)
  win.addEventListener('storage', onStorage)
  return () => {
    win.removeEventListener?.(MOTION_FEEL_CHANGE_EVENT, onFeelChange)
    win.removeEventListener?.('storage', onStorage)
  }
}

interface ThemeSwitchWindow {
  requestAnimationFrame?(callback: FrameRequestCallback): number
  cancelAnimationFrame?(handle: number): void
  setTimeout?(callback: () => void, ms?: number): ReturnType<typeof setTimeout>
  clearTimeout?(handle: ReturnType<typeof setTimeout>): void
}

/**
 * 切深浅色时短暂冻结全屏过渡 2 帧，确保色板原子切换不产生组件残影拖尾。
 * 返回取消函数：被新一次切色取代或组件卸载时取消旧的解锁计时。
 */
export function lockThemeTransition(
  doc: Pick<Document, 'documentElement'>,
  win: ThemeSwitchWindow | undefined,
): { cancel(release?: boolean): void } {
  const root = doc.documentElement
  root.dataset.themeSwitching = 'true'
  let active = true
  let frame1: number | undefined
  let frame2: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function release() {
    if (!active) return
    active = false
    delete root.dataset.themeSwitching
  }
  if (win && typeof win.requestAnimationFrame === 'function') {
    const raf = win.requestAnimationFrame.bind(win)
    frame1 = raf(() => {
      if (!active) return
      frame1 = undefined
      frame2 = raf(() => {
        frame2 = undefined
        release()
      })
    })
  } else if (win && typeof win.setTimeout === 'function') {
    const schedule = win.setTimeout.bind(win)
    timer = schedule(() => {
      timer = undefined
      release()
    }, 32)
  } else {
    release()
  }
  return {
    cancel(shouldRelease = false) {
      if (frame1 !== undefined) win?.cancelAnimationFrame?.(frame1)
      if (frame2 !== undefined) win?.cancelAnimationFrame?.(frame2)
      if (timer !== undefined) win?.clearTimeout?.(timer)
      frame1 = undefined
      frame2 = undefined
      timer = undefined
      if (shouldRelease) release()
      else active = false
    },
  }
}

export function bindReducedTransparency(
  doc: Pick<Document, 'documentElement'>,
  win: Pick<Window, 'matchMedia'> | undefined,
): () => void {
  if (!win || typeof win.matchMedia !== 'function') return () => undefined
  const query = win.matchMedia('(prefers-reduced-transparency: reduce)')
  function sync() {
    if (query.matches) doc.documentElement.dataset.reduceTransparency = 'true'
    else delete doc.documentElement.dataset.reduceTransparency
  }
  sync()
  if (typeof query.addEventListener !== 'function') return () => undefined
  query.addEventListener('change', sync)
  return () => query.removeEventListener('change', sync)
}

interface AppearanceOptions {
  native: XingmangApi
  app: AppApi
  boot: 'loading' | 'ready' | 'failed'
  settings: AppSettingsV2 | null
  setSettings: Dispatch<SetStateAction<AppSettingsV2 | null>>
  os: WindowOs
  noteStartupCheck(notice: StartupNotice): void
  perform: Perform
  toast: AppToast
}

/** 深浅色、减少动效、大字、跟随系统外观、动效手感与降透明、界面缩放：都挂在根节点上，整个窗口跟着变。 */
export function useAppearance({ native, app, boot, settings, setSettings, os, noteStartupCheck, perform, toast }: AppearanceOptions) {
  const lastThemeRef = useRef<AppSettingsV2['theme'] | null>(null)
  const themeLockRef = useRef<{ cancel(release?: boolean): void } | null>(null)
  const armThemeLock = useCallback(() => {
    if (typeof document === 'undefined') return
    themeLockRef.current?.cancel(false)
    themeLockRef.current = lockThemeTransition(document, typeof window !== 'undefined' ? window : undefined)
  }, [])
  useEffect(() => () => {
    themeLockRef.current?.cancel(true)
    themeLockRef.current = null
  }, [])
  useLayoutEffect(() => {
    if (!settings) return
    const root = document.documentElement
    const previousTheme = lastThemeRef.current ?? (root.dataset.theme === 'dark' || root.dataset.theme === 'light' ? root.dataset.theme : null)
    if (previousTheme && previousTheme !== settings.theme) armThemeLock()
    lastThemeRef.current = settings.theme
    root.dataset.theme = settings.theme
    root.dataset.reducedMotion = String(settings.reducedMotion === true)
    root.dataset.largeText = String(settings.largeText === true)
    root.style.colorScheme = settings.theme
    syncThemeColorMeta(document, settings.theme, root.classList.contains('hc'))
  }, [settings, armThemeLock])
  useEffect(() => {
    if (typeof document === 'undefined') return
    const win = typeof window !== 'undefined' ? window : undefined
    const stopFeel = bindMotionFeel(document, win)
    const stopTransparency = bindReducedTransparency(document, win)
    return () => {
      stopFeel()
      stopTransparency()
    }
  }, [])
  useEffect(() => {
    const system = platformApi()
    if (!system || boot !== 'ready') return
    return bindPlatformAppearance(
      system,
      native,
      (theme) => {
        if (lastThemeRef.current && lastThemeRef.current !== theme) armThemeLock()
        setSettings((current) => current ? { ...current, theme } : current)
      },
      (cause) => noteStartupCheck(startupCheckFailure('appearance', errorMessage(cause, '系统外观同步失败'))),
    )
  }, [boot, native, noteStartupCheck, setSettings, armThemeLock])
  useLayoutEffect(() => { document.documentElement.dataset.os = os }, [os])
  // 连按几下 Ctrl 加号时，保存还没回来，下一下要接着上一下算，不能都从旧设置起步。
  const uiScaleRef = useRef<AppSettingsV2['uiScale']>(undefined)
  useEffect(() => { uiScaleRef.current = settings?.uiScale }, [settings?.uiScale])
  const changeUiScale = useCallback((shortcut: UiScaleShortcut) => {
    const step = nextUiScale(uiScaleRef.current, shortcut, os)
    toast.show(step.message)
    const next = step.next
    if (next === null) return
    uiScaleRef.current = next === 'auto' ? undefined : next
    void perform('保存界面缩放', async () => setSettings(await app.savePreferences({ version: 2, uiScale: next })))
  }, [app, os, perform, toast, setSettings])
  // 顶栏和欢迎页窗口条上那颗深浅色切换走同一条保存路径。
  const toggleTheme = settings ? () => {
    const next = settings.theme === 'dark' ? 'light' : 'dark'
    const system = platformApi()
    void perform('保存外观', async () => { if (system) await system.setThemePreference(next); else setSettings(await app.savePreferences({ version: 2, theme: next })) })
  } : undefined
  return { changeUiScale, toggleTheme }
}
