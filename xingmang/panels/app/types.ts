import type { IconName } from '../ui/Icon'
import type { OpenFeatures, SidebarPageId } from './features'

export type ThemeChoice = 'light' | 'dark' | 'auto'
export type DesktopPlatform = 'windows' | 'macos' | 'linux'

export interface SidebarEntry {
  id: SidebarPageId
  label: string
  icon: IconName
}

export interface SidebarApp extends SidebarEntry {
  /** 应用图标的底色，一段 CSS 渐变。 */
  background: string
}

export interface SidebarAccount {
  name: string
  avatarUrl?: string
  /** 已经排好版的余额，例如 128.50。界面不做换算。还没读到或读失败时给 null，不要拿 0 顶替。 */
  balance: string | null
  /** 正在读。只在 balance 是 null 时有用：true 转圈，不给就是读失败，出重新读取的按钮。已有余额时后台刷新照旧显示原来的数。 */
  balanceLoading?: boolean
  balanceLow?: boolean
  unreadCount: number
}

export interface SidebarNotice {
  tone: 'offline' | 'maintenance'
  icon: IconName
  title: string
  detail: string
  actionLabel: string
}

export interface SidebarProps {
  /** 没在里面的入口不显示，连同“我的应用”标题、AI 智能体、消息和充值按钮。 */
  openFeatures: OpenFeatures
  entries: ReadonlyArray<SidebarEntry>
  apps: ReadonlyArray<SidebarApp>
  account: SidebarAccount
  /** 各入口右边的待处理件数，没有的不写。 */
  counts?: Readonly<Partial<Record<SidebarPageId, number>>>
  activeId: string
  collapsed: boolean
  theme: 'light' | 'dark'
  notice?: SidebarNotice
  openPanel?: 'account' | 'messages'
  /** 搜索的快捷键怎么写，Mac 和别的系统不一样。 */
  searchShortcut?: string
  onNavigate(id: SidebarPageId): void
  onBrand(): void
  onSearch(): void
  onRecharge(): void
  onReloadBalance(): void
  onOpenAccount(): void
  onOpenMessages(): void
  /** 不给就只显示提示，不出按钮。 */
  onNoticeAction?(): void
}
