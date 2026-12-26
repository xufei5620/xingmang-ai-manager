import type { MessageEntry } from '../pages/messages/message-list'

export const messagesNow = new Date(2026, 11, 22, 19, 40)

function at(day: number, hour: number, minute: number): string {
  return new Date(2026, 11, day, hour, minute).toISOString()
}

export const messageEntries: ReadonlyArray<MessageEntry> = [
  { id: 'pottery', category: 'waiting', title: '陶艺课预约', detail: '请求安装短信组件', at: at(22, 19, 40), unread: true, icon: 'calendar-check', tone: 'project', background: '#f3ebdd' },
  { id: 'prices', category: 'task', title: '竞品价格表', detail: '网络中断，任务已暂停', at: at(22, 19, 26), unread: true, icon: 'tag', tone: 'project', background: '#e9e8f3' },
  { id: 'orders', category: 'task', title: '订单表格', detail: '任务已完成', at: at(22, 18, 20), icon: 'table-2', tone: 'project', background: '#e4ecf6' },
  { id: 'mail', category: 'task', title: '邮件汇报', detail: '今日汇报已生成', at: at(22, 8, 0), icon: 'mail-open', tone: 'app', background: 'linear-gradient(150deg, #86bdf0, #2f6fce)' },
  { id: 'release', category: 'announcement', title: '星芒 AI 1.0 已发布', detail: '查看更新内容', at: at(21, 18, 0), icon: 'megaphone', tone: 'system' },
  { id: 'bookkeeping', category: 'task', title: '记账小工具', detail: '任务已完成', at: at(21, 15, 21), icon: 'wallet', tone: 'project', background: '#f3ebdd' },
  { id: 'recharge', category: 'billing', title: '充值成功', detail: '$100.00 已到账', at: at(20, 14, 32), icon: 'wallet', tone: 'system' },
  { id: 'service', category: 'announcement', title: '服务维护已结束', detail: '图片生成已恢复正常', at: at(20, 9, 10), icon: 'server', tone: 'system' },
  { id: 'reward', category: 'billing', title: '返利到账', detail: '好友充值，获得 $12.00', at: at(18, 11, 8), icon: 'gift', tone: 'system' },
  { id: 'model', category: 'announcement', title: '新增模型', detail: 'DeepSeek V4 Pro 已上线', at: at(16, 10, 0), icon: 'megaphone', tone: 'system' },
]

/** 点开以后去哪一页，不写的去那段对话。 */
export const messagePages: Readonly<Record<string, string>> = { mail: 'mail', release: 'updates', recharge: 'orders', service: 'help', reward: 'invite', model: 'home' }
