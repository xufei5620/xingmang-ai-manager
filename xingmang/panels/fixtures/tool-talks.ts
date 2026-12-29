import type { ColumnTool, ToolConversation, ToolConversations, ToolProject } from '../pages/tool-column/types'

export type SampleToolId = 'codex' | 'claude-code' | 'deepseek'

/** 示例数据里的此刻。 */
export const toolNow = new Date(2025, 11, 26, 16, 20, 0)

export const sampleTools: ReadonlyArray<ColumnTool & { id: SampleToolId }> = [
  { id: 'codex', name: 'Codex', logo: 'openai', status: 'running' },
  { id: 'claude-code', name: 'Claude Code', logo: 'claude-code', status: 'waiting' },
  { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek' },
]

export interface SampleTalks {
  pinned: ReadonlyArray<ToolConversation>
  projects: ReadonlyArray<ToolProject>
}

type Line = string | readonly [title: string, extra: Partial<ToolConversation>]

const older = ['补全缺失的商品编码', '生成月度汇总图表', '清理重复的客户记录', '按地区统计销量', '检查库存差异', '整理退货原因', '更新价格表', '合并三家门店数据', '标记超期未付款', '对比两版合同', '改写商品标题', '提取发票金额', '拆分大文件', '批量改文件名', '找出漏记的订单', '做一页年终总结', '翻译英文说明书', '核对快递单号', '汇总员工加班', '计算每单毛利', '列出缺货商品', '整理会议记录', '生成标签打印页', '重算运费', '检查重复付款', '导出未开票清单', '写补货说明', '合并地址信息', '修正日期格式', '核对收款账户']

/** 越往后越早：第一条是刚才，隔几个小时一条，后面的隔几天。 */
function timeOf(projectIndex: number, index: number): string {
  const hours = projectIndex * 5 + (index < 4 ? index * 1.6 : index * 19)
  return new Date(toolNow.getTime() - (hours + 1.8) * 3_600_000).toISOString()
}

const looseId = 'loose'

/** 前面几条写清楚，剩下的凑够数；每个项目从不同的地方接着排，免得几个项目里全是同样的几条。 */
function project(id: string, name: string, lines: ReadonlyArray<Line>, total: number, more: Partial<ToolProject> = {}): Omit<ToolProject, 'conversations'> & { lines: ReadonlyArray<Line> } {
  const start = [...id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) * 7
  const filled = [...lines, ...Array.from({ length: Math.max(0, total - lines.length) }, (_, index) => older[(start + index) % older.length] ?? '')]
  return { id, name, total: filled.length, lines: filled, ...(id === looseId ? { loose: true } : { path: `D:\\工作\\${name}` }), ...more }
}

function lay(projects: ReadonlyArray<ReturnType<typeof project>>, pinned: ReadonlyArray<ToolConversation> = []): SampleTalks {
  return {
    pinned,
    projects: projects.map(({ lines, ...rest }, projectIndex) => ({
      ...rest,
      conversations: lines.map((line, index) => {
        const [title, extra] = typeof line === 'string' ? [line, {}] : line
        return { id: `${rest.id}-${index}`, title, updatedAt: timeOf(projectIndex, index), ...(rest.loose ? {} : { projectName: rest.name }), ...extra }
      }),
    })),
  }
}

const pinnedInCodex: ReadonlyArray<ToolConversation> = [{ id: 'pinned-0', title: '记账小工具', updatedAt: new Date(2025, 11, 24, 10, 12).toISOString(), projectName: '小店官网' }]

export const sampleTalks: Readonly<Record<SampleToolId, SampleTalks>> = {
  codex: lay([
    project('orders', '进货表整理', ['合并订单与退货记录', ['按供应商拆分明细', { openInNativeApp: true }], ['核对 12 月进货单价', { status: 'running' }], ['导出客户名单', { unread: true }], '修正金额列的格式'], 12),
    project('pottery', '陶艺课网站', [['手机上按钮太小', { status: 'waiting' }], '图片加载很慢'], 8),
    project(looseId, '未选择文件夹', ['把这张表转成 Excel'], 6),
    project('books', '12 月对账', [], 6),
    project('photos', '商品照片', [], 3),
    project('shop', '小店官网', [], 5),
  ], pinnedInCodex),
  'claude-code': lay([
    project('pottery', '陶艺课网站', [['报名页面改成两步', { status: 'waiting' }], '加一个课程日历', ['首页换成新照片', { unread: true }], '检查手机上的样式'], 4),
    project('orders', '进货表整理', [['找出漏记的订单', { status: 'running' }], '按客户合并订单', ['检查库存差异', { openInNativeApp: true }]], 5),
    project(looseId, '未选择文件夹', ['解释这份租房合同'], 7),
    project('contract', '合同模板', [], 4),
  ], [{ id: 'pinned-0', title: '每日销售报表', updatedAt: new Date(2025, 11, 26, 8, 0).toISOString() }]),
  deepseek: lay([
    project(looseId, '未选择文件夹', ['写一封催款邮件', '周末去杭州怎么安排', '给孩子出 10 道口算题', '翻译英文说明书', '改写商品标题'], 18),
    project('orders', '进货表整理', [['写一份补货提醒模板', { unread: true }], '汇总年底两个月订单', '写补货说明'], 3),
    project('scripts', '短视频脚本', [], 9),
  ]),
}

const names = [['pottery', '陶艺课网站'], ['shop', '小店官网'], ['books', '12 月对账'], ['photos', '商品照片'], ['clients', '客户资料'], ['scripts', '短视频脚本'], ['contract', '合同模板'], ['ledger', '记账小工具'], ['signup', '活动报名表']] as const

/** 10 个项目，每个 30 条。 */
export const manyTalks: SampleTalks = lay([
  project('orders', '进货表整理', ['合并订单与退货记录', ['核对 12 月进货单价', { status: 'running' }], ['按供应商拆分明细', { openInNativeApp: true }]], 30),
  ...names.map(([id, name]) => project(id, name, id === 'pottery' ? [['报名页面改成两步', { status: 'waiting' }]] : id === 'photos' ? [['批量去掉背景', { status: 'running' }]] : [], 30)),
], pinnedInCodex)

export const longTalks: SampleTalks = lay([
  project('orders', '2026 年第四季度华东区经销商返利核算与对账材料（最终版）', [
    '把 9 月到 12 月所有经销商的返利明细按省份合并，并找出跟财务口径对不上的',
    ['核对返利比例是否跟合同一致，差异超过 1% 的单独列出来', { status: 'running' }],
    ['Summarize Q4 distributor rebates and highlight mismatches', { openInNativeApp: true }],
    '写给区域经理的说明，语气客气一点，附上三个最大的差异',
  ], 4),
  project('site', 'xingzhou-pottery-studio-booking-website-v2', [['报名页面改成两步', { status: 'waiting' }], '手机上按钮太小'], 2),
  project(looseId, '未选择文件夹', [], 9),
  project('books', '新建文件夹 (3)', [], 6),
], [{ id: 'pinned-0', title: '每周一早上把上周的退货单按原因分类，再写一段说明', updatedAt: new Date(2025, 11, 22, 9, 5).toISOString(), projectName: '2026 年第四季度华东区经销商返利核算与对账材料（最终版）' }])

export const missingTalks: SampleTalks = lay([
  project('usb', '展会照片', ['按展位整理照片', '挑出模糊的', '写展会小结'], 3, { missing: true, path: 'E:\\展会照片' }),
  project('orders', '进货表整理', [['合并订单与退货记录', { status: 'running' }]], 12),
  project(looseId, '未选择文件夹', [], 9),
  project('pottery', '陶艺课网站', [], 8),
], pinnedInCodex)

export const twinTalks: SampleTalks = lay([
  project('orders', '进货表整理', ['合并订单与退货记录', '按供应商拆分明细'], 12, { parentName: '2026 年', path: undefined }),
  project('orders-old', '进货表整理', [['核对去年的进货单', { unread: true }]], 5, { parentName: '2025 年归档', path: undefined }),
  project('rebate', '2026 年第四季度经销商返利核算', [], 3, { parentName: '华东区', path: undefined }),
  project('rebate-south', '2026 年第四季度经销商返利核算', [], 4, { parentName: '华南区与西南区合并后的资料', path: undefined }),
  project(looseId, '未选择文件夹', [], 6),
])

/** 照主程序那样，从同一份对话排出“按时间”的一列。 */
export function toToolConversations({ pinned, projects }: SampleTalks): ToolConversations {
  const recent = [...pinned, ...projects.flatMap(({ conversations }) => conversations)].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  return { status: 'ready', pinned, projects, recent }
}
