import type { ReactNode } from 'react'
import type { IconName } from '../ui/Icon'
import type { OpenFeatures, SidebarAppId, SidebarPageId } from './features'

export type ThemeChoice = 'light' | 'dark' | 'auto'
export type DesktopPlatform = 'windows' | 'macos' | 'linux'

export interface SidebarEntry {
  id: SidebarPageId
  label: string
  icon: IconName
}

export interface SidebarApp extends Omit<SidebarEntry, 'id'> {
  id: SidebarAppId
  /** 应用图标的底色，一段 CSS 渐变。 */
  background: string
  /** 图标的颜色，底色浅的（比如客户的作品）才给，不给是白色。 */
  color?: string
}

export interface SidebarAccount {
  name: string
  avatarUrl?: string
  /** 已经排好版的余额，例如 128.50。界面不做换算。还没读到或读失败时给 null，不要拿 0 顶替。 */
  balance: string | null
  /** 正在读。只在 balance 是 null 时有用：true 转圈，不给就是读失败，出重新读取的按钮。已有余额时后台刷新照旧显示原来的数。 */
  balanceLoading?: boolean
  balanceLow?: boolean
  /** 新账号，还没充过值：充值按钮醒目一些，但不当成“余额不足”来提醒。 */
  neverRecharged?: boolean
}

export interface SidebarNotice {
  tone: 'offline' | 'maintenance'
  icon: IconName
  title: string
  detail: string
  actionLabel: string
}

export interface SidebarUpdate {
  version: string
  onRestart(): void
}

export interface SidebarProps {
  /** 没在里面的入口不显示，连同“我的应用”标题、AI 智能体和充值按钮。 */
  openFeatures: OpenFeatures
  entries: ReadonlyArray<SidebarEntry>
  apps: ReadonlyArray<SidebarApp>
  account: SidebarAccount
  /** 各入口右边的待处理件数，没有的不写。 */
  counts?: Readonly<Partial<Record<SidebarAppId, number>>>
  /** 智能编程里继续工作的和等人处理的要分开显示。 */
  codingActivity?: { readonly running: number; readonly waiting: number; readonly label: string }
  activeId: string
  collapsed: boolean
  theme: 'light' | 'dark'
  notice?: SidebarNotice
  /** 新版本下好了才给，左侧栏多出“重启更新”。 */
  update?: SidebarUpdate
  /** “AI 智能体”右边的小标记，例如正在安装的进度圆环。 */
  agentsMark?: ReactNode
  /** 升级提示指着“AI 智能体”时，把那一行框出来。 */
  agentsHighlighted?: boolean
  /** 账号菜单开着。 */
  accountOpen?: boolean
  /** 搜索的快捷键怎么写，Mac 和别的系统不一样。 */
  searchShortcut?: string
  onNavigate(id: SidebarAppId): void
  onBrand(): void
  onSearch(): void
  onRecharge(): void
  onReloadBalance(): void
  onOpenAccount(): void
  /** 不给就只显示提示，不出按钮。 */
  onNoticeAction?(): void
}
