import type { HistoryEntry } from '../pages/history/history-list'

/** 示例数据里的此刻。 */
export const historyNow = new Date(2025, 11, 26, 14, 32, 0)

const providers = {
  codex: { id: 'codex', name: 'Codex', logo: 'openai' },
  claude: { id: 'claude-code', name: 'Claude Code', logo: 'claude-code' },
  deepseek: { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek' },
} as const

function minutesAgo(minutes: number): string {
  return new Date(historyNow.getTime() - minutes * 60_000).toISOString()
}

function on(day: number): string {
  return new Date(2025, 11, day, 11, 0).toISOString()
}

export const historyEntries: ReadonlyArray<HistoryEntry> = [
  { id: 'pottery', title: '陶艺课预约', summary: '制作一个陶艺课预约网页，支持在线选择时间', provider: providers.codex, icon: 'calendar-check', background: '#f3ebdd', status: { kind: 'waiting', label: '待确认', answer: false }, updatedAt: minutesAgo(0) },
  { id: 'sales', title: '每日销售报表', summary: '每天早上生成前一天的销售报表', provider: providers.claude, icon: 'chart-column', background: '#e4ecf6', status: { kind: 'running', label: '进行中' }, updatedAt: minutesAgo(2) },
  { id: 'prices', title: '竞品价格表', summary: '查询 4 家同行的价格并生成对比表', provider: providers.codex, icon: 'tag', background: '#e9e8f3', status: { kind: 'failed', label: '网络中断' }, updatedAt: minutesAgo(20) },
  { id: 'orders', title: '订单表格', summary: '合并 D 盘中的订单表并去重', provider: providers.deepseek, icon: 'table-2', background: '#e4ecf6', updatedAt: minutesAgo(200) },
  { id: 'bookkeeping', title: '记账小工具', summary: '记账工具启动时闪退，请定位原因并修复', provider: providers.codex, icon: 'wallet', background: '#f3ebdd', updatedAt: on(25) },
  { id: 'photos', title: '照片整理', summary: '将杭州的照片按地点和时间重命名', provider: providers.claude, icon: 'images', background: '#e6eef0', updatedAt: on(25) },
  { id: 'signup', title: '活动报名表', summary: '制作一份周末活动报名表，支持手机填写', provider: providers.codex, icon: 'clipboard-list', background: '#e9e8f3', updatedAt: on(18) },
  { id: 'shop', title: '小店官网', summary: '为香水店制作官网', provider: providers.claude, icon: 'globe', background: '#e6eef0', updatedAt: on(15) },
  { id: 'stock', title: '录入订单', summary: '将 12 月订单录入进销存', provider: providers.deepseek, icon: 'boxes', background: '#e2efe9', updatedAt: on(13) },
]
