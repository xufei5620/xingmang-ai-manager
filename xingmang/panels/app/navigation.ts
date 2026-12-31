import type { SearchEntry } from './SearchDialog'
import type { SidebarApp, SidebarEntry } from './types'

// 左侧栏的全部入口和先后，只在这里定一次。没开放的由左侧栏自己略过，其余的先后不变，
// 以后开放了直接出现在原来的位置，客户已经记住的位置不会动。
export const sidebarEntries: ReadonlyArray<SidebarEntry> = [
  { id: 'home', label: '首页', icon: 'house' },
  { id: 'history', label: '历史对话', icon: 'history' },
  { id: 'apps', label: '应用中心', icon: 'layout-grid' },
  { id: 'inspiration', label: '灵感广场', icon: 'lightbulb' },
  { id: 'automations', label: '自动任务', icon: 'calendar-clock' },
  { id: 'skills', label: '技能插件', icon: 'puzzle' },
]

/** 应用中心里的全部应用。左侧栏显示哪几个由客户定，见 `pinnedSidebarApps`。 */
export const sidebarApps: ReadonlyArray<SidebarApp & SidebarEntry> = [
  { id: 'coding', label: '智能编程', icon: 'terminal', background: 'linear-gradient(150deg, #3f6fb0, #142c52)' },
  { id: 'canvas', label: '无限画布', icon: 'brush', background: 'linear-gradient(150deg, #ffbd85, #e4653f)' },
  { id: 'bots', label: 'Bot', icon: 'bird', background: 'linear-gradient(150deg, #f7c04a, #c9770c)' },
  { id: 'group-chat', label: 'AI 群聊', icon: 'messages-square', background: 'linear-gradient(150deg, #58bfa6, #1c7768)' },
  { id: 'mail', label: '邮件汇报', icon: 'mail-open', background: 'linear-gradient(150deg, #86bdf0, #2f6fce)' },
  { id: 'phone', label: '手机遥控', icon: 'smartphone', background: 'linear-gradient(150deg, #b6a0ee, #6a50bd)' },
]

/** 客户没改过时，左侧栏显示的应用。 */
export const defaultPinnedAppIds: ReadonlyArray<string> = ['coding', 'canvas', 'bots', 'group-chat', 'mail']

/** 打开没加到左侧栏的应用时，它临时排在最后，不然左边没有一项是亮的；离开就收走。客户的作品由 `works` 给，跟应用一样排。 */
export function pinnedSidebarApps(pinnedIds: ReadonlyArray<string>, activeId: string, works: ReadonlyArray<SidebarApp> = []): ReadonlyArray<SidebarApp> {
  const ids = pinnedIds.includes(activeId) ? pinnedIds : [...pinnedIds, activeId]
  const all = [...sidebarApps, ...works]
  return ids.flatMap((id) => all.find((app) => app.id === id) ?? [])
}

function toSearchEntry({ id, label, icon }: SidebarEntry): SearchEntry {
  return { id, label, icon, page: id }
}

export const settingsEntry: SearchEntry = { id: 'settings', label: '设置', icon: 'settings-2', page: 'settings' }

/** 搜索里能找到的页面。对话由接主程序的那一层接在后面。 */
export const pageSearchEntries: ReadonlyArray<SearchEntry> = [
  ...sidebarEntries.filter(({ id }) => id !== 'history').map(toSearchEntry),
  ...sidebarApps.map(toSearchEntry),
  { id: 'agents', label: 'AI 智能体', icon: 'bot', keywords: '安装 配置 工具 Codex Claude DeepSeek Grok Antigravity WorkBuddy', page: 'agents' },
  { id: 'help', label: '帮助与客服', icon: 'life-buoy', page: 'help' },
  { id: 'messages', label: '消息中心', icon: 'bell', page: 'messages' },
  { id: 'invite', label: '邀请好友', icon: 'gift', keywords: '返利', page: 'invite' },
  { id: 'history', label: '历史对话', icon: 'history', page: 'history' },
  settingsEntry,
]
