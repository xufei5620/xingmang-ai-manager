import type { Announcement } from '../app/AnnouncementDialog'
import type { MessageItem } from '../app/MessagesPanel'
import { pageSearchEntries } from '../app/navigation'
import type { SearchEntry } from '../app/SearchDialog'
import announcementPicture from '../assets/announcements/release-1.0.webp'
import type { SidebarAccount, SidebarNotice, SidebarProps } from '../app/types'
import { toMessageItems } from '../pages/messages/message-list'
import { messageEntries, messagesNow } from './messages'

export { sidebarApps, sidebarEntries } from '../app/navigation'

// 界面稿里的示例数据，只给截图比对和离线预览用，正式界面不许引用这个目录。
export const sidebarAccount: SidebarAccount = { name: 'Alex', balance: '128.50' }
export const lowBalanceAccount: SidebarAccount = { ...sidebarAccount, balance: '0.86', balanceLow: true }
export const unreadBalanceAccount: SidebarAccount = { ...sidebarAccount, balance: null }
export const loadingBalanceAccount: SidebarAccount = { ...unreadBalanceAccount, balanceLoading: true }

/** 界面稿里各入口的待处理件数。 */
export const sampleCounts: NonNullable<SidebarProps['counts']> = { history: 1, automations: 2, bots: 3 }

export const offlineNotice: SidebarNotice = { tone: 'offline', icon: 'wifi-off', title: '网络已断开', detail: '正在重新连接', actionLabel: '检测' }
export const maintenanceNotice: SidebarNotice = { tone: 'maintenance', icon: 'server', title: '服务维护中', detail: '预计 20:30 恢复', actionLabel: '查看' }

export const announcement: Announcement = {
  dateLabel: '12 月 23 日更新',
  title: ['星芒 AI 1.0', '全新发布'],
  sections: [
    { title: '与各家 AI 直接对话', text: '支持 DeepSeek、Codex 和 Claude Code，模型、思考强度与权限均与官方一致。' },
    { title: '智能编程', text: '在同一窗口使用 Claude Code、Codex 和 Grok，协作完成项目。' },
    { title: '无限画布', text: '图片生成、编辑、商品套图与视频制作，在一张画布上完成。' },
  ],
  imageUrl: announcementPicture,
  imageTitle: '想做什么，交给星芒',
  actionLabel: '立即体验',
}

/** 窗口顶上那一行公告。 */
export const sampleNews = '系统维护：1 月 3 日 02:00 至 04:00 暂停服务'

export const searchEntries: ReadonlyArray<SearchEntry> = [
  ...pageSearchEntries,
  { id: 'pottery', label: '陶艺课预约', icon: 'calendar-check', page: 'history' },
  { id: 'sales', label: '每日销售报表', icon: 'chart-column', page: 'history' },
  { id: 'prices', label: '竞品价格表', icon: 'tag', page: 'history' },
  { id: 'orders', label: '订单表格', icon: 'table-2', page: 'history' },
  { id: 'bookkeeping', label: '记账小工具', icon: 'wallet', page: 'history' },
]

/** 铃铛里只放最近的几条，全部的在消息中心。 */
export const messages: ReadonlyArray<MessageItem> = toMessageItems(messageEntries, messagesNow).slice(0, 6)
