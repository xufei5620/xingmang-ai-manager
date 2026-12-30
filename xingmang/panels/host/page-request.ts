import type { SettingsSectionId } from '../app/settings'
import type { UiRequestedPage } from './bridge'

/** 托盘和系统菜单可以在设置上请求换页，不能越过设置上面的确认框。 */
export function resolveMenuRequest(page: UiRequestedPage, editingSettings: boolean, hasDialog: (except?: 'settings') => boolean): 'open' | 'guard' | 'ignore' {
  if (editingSettings && page !== 'settings' && page !== 'updates') return 'ignore'
  // 没在编辑时，只有「检查更新」需要切换已经打开的设置窗口。
  if (hasDialog(editingSettings || page === 'updates' ? 'settings' : undefined)) return 'ignore'
  return editingSettings ? 'guard' : 'open'
}

export interface PageRequest<T> {
  ask(value: T): void
  /** 取一次就没了，下次自己打开那一页照旧停在上次看的地方。 */
  take(): T | null
  watch(listener: () => void): () => void
}

/** 从别的页面点进来，要看的是那一页里的哪一处。那一页自己来取；本来就开着的，等人叫。 */
export function createPageRequest<T>(): PageRequest<T> {
  let requested: T | null = null
  const listeners = new Set<() => void>()
  return {
    ask(value) {
      requested = value
      for (const listener of [...listeners]) listener()
    },
    take() {
      const value = requested
      requested = null
      return value
    },
    watch(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** 群聊那一页：看哪一个群聊。 */
export const groupRequest = createPageRequest<string>()
/** 设置：打开哪一页。 */
export const settingsRequest = createPageRequest<SettingsSectionId>()
/** 帮助那一页：直接打开「检测修复」。 */
export const diagnosisRequest = createPageRequest<true>()

// 只在本次登录的页面之间传编号。换人或续期换了接口，未取走的请求也一起失效。
const mailRequests = new WeakMap<object, PageRequest<string>>()
export function mailReminderRequest(domains: object): PageRequest<string> {
  const request = mailRequests.get(domains) ?? createPageRequest<string>()
  mailRequests.set(domains, request)
  return request
}
