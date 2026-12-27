import cline from '../assets/code/tools/cline.svg'
import codebuddy from '../assets/code/tools/codebuddy.svg'
import copilot from '../assets/code/tools/copilot.svg'
import cursor from '../assets/code/tools/cursor.svg'
import kimi from '../assets/code/tools/kimi.svg'
import kiro from '../assets/code/tools/kiro.svg'
import mimo from '../assets/code/tools/mimo.svg'
import minimax from '../assets/code/tools/minimax.png'
import qoder from '../assets/code/tools/qoder.svg'
import qwen from '../assets/code/tools/qwen.svg'
import trae from '../assets/code/tools/trae.svg'
import zcode from '../assets/code/tools/zcode.png'
import potteryGlaze from '../assets/samples/pottery-glaze.webp'
import potteryWheel from '../assets/samples/pottery-wheel.webp'
import potterySite from '../assets/code/pottery-site.webp'
import type { AddDeviceStep, ServerForm } from '../pages/code/AddDeviceDialog'
import type { CodeDevice } from '../pages/code/ToolsPage'
import type {
  ChangedFile, CodeCapabilities, CodeConversation, CodeConversationState, CodeLine, CodePanelId, CodeProject, CodeSectionId, CodeTask, CodeTool, CodeToolId,
  FilePreview, MergeRequest, ProjectEntry, ProjectFile, ProjectFileKind, RecentWork, RemoteDevice, RemoteWork, RunningWork, TeamMessage,
} from '../pages/code/types'

export interface CodeScenario {
  /** 从首页点进来看项目，还是停在某个功能页。 */
  view: { projectId: string } | { section: CodeSectionId }
  /** 不写就是首页。 */
  backLabel?: string
  projectsOpen?: boolean
  columnCollapsed?: boolean
  windowIds?: ReadonlyArray<string>
  panel?: CodePanelId
  device?: { step: AddDeviceStep; kind?: 'computer' | 'server'; form?: Partial<ServerForm> }
}

export const allCapabilities: CodeCapabilities = { terminal: true, handoff: true, separateCopy: true, desktopApps: true, moreTools: true, mergeRequests: true, remote: true }

export const codeTools: ReadonlyArray<CodeTool> = [
  { id: 'deepseek', name: 'DeepSeek', fullName: 'DeepSeek Harness', logo: 'deepseek', installed: true, desktopAppName: 'DeepSeek 桌面端' },
  { id: 'codex', name: 'Codex', fullName: 'Codex', logo: 'openai', installed: true, desktopAppName: 'Codex 桌面端' },
  { id: 'claude-code', name: 'Claude Code', fullName: 'Claude Code', logo: 'claude-code', installed: true, desktopAppName: 'Claude Desktop' },
  { id: 'grok', name: 'Grok', fullName: 'Grok', logo: 'grok', installed: true },
  { id: 'antigravity', name: 'Antigravity', fullName: 'Antigravity', logo: 'antigravity', installed: false },
]

export const moreToolIcons = [
  { id: 'cursor', name: 'Cursor', imageUrl: cursor },
  { id: 'kimi', name: 'Kimi', imageUrl: kimi },
  { id: 'qwen', name: 'Qwen Code', imageUrl: qwen },
  { id: 'copilot', name: 'GitHub Copilot', imageUrl: copilot },
  { id: 'trae', name: 'Trae', imageUrl: trae },
  { id: 'minimax', name: 'MiniMax Code', imageUrl: minimax },
  { id: 'qoder', name: 'Qoder CLI', imageUrl: qoder },
  { id: 'codebuddy', name: 'CodeBuddy', imageUrl: codebuddy },
  { id: 'mimo', name: 'MiMo Code', imageUrl: mimo },
  { id: 'zcode', name: 'ZCode', imageUrl: zcode },
  { id: 'cline', name: 'Cline', imageUrl: cline },
  { id: 'kiro', name: 'Kiro', imageUrl: kiro },
]

function talk(id: string, toolId: CodeToolId, title: string, state: CodeConversationState = 'done', parentId?: string): CodeConversation {
  return { id, toolId, title, state, parentId }
}

export const codeProjects: ReadonlyArray<CodeProject> = [
  {
    id: 'pottery', name: '陶艺课预约', icon: 'calendar-check', background: '#f3ebdd', folderLabel: 'D:\\项目\\陶艺课预约',
    conversations: [
      talk('pottery-page', 'claude-code', '陶艺课预约网页', 'running'),
      talk('pottery-research', 'grok', '同行调研', 'done', 'pottery-page'),
      talk('pottery-booking', 'codex', '预约功能', 'approval', 'pottery-page'),
      talk('pottery-copy', 'deepseek', '撰写页面文案', 'running', 'pottery-page'),
      talk('pottery-names', 'deepseek', '课程命名'),
      talk('pottery-setup', 'codex', '搭建项目框架'),
    ],
  },
  {
    id: 'sales', name: '每日销售报表', icon: 'chart-column', background: '#e4ecf6', folderLabel: 'D:\\项目\\每日销售报表',
    conversations: [talk('sales-report', 'claude-code', '每日销售报表', 'running'), talk('sales-total', 'codex', '数据汇总', 'done', 'sales-report'), talk('sales-refund', 'deepseek', '退款统计方式')],
  },
  {
    id: 'shop', name: '小店官网', icon: 'globe', background: '#e6eef0', folderLabel: 'D:\\项目\\小店官网',
    conversations: [talk('shop-site', 'claude-code', '小店官网'), talk('shop-images', 'deepseek', '图片配置', 'done', 'shop-site'), talk('shop-test', 'codex', '功能测试', 'done', 'shop-site'), talk('shop-hero', 'codex', '更换首页主图'), talk('shop-peers', 'grok', '同行首页分析')],
  },
  { id: 'prices', name: '竞品价格表', icon: 'tag', background: '#e9e8f3', folderLabel: 'D:\\项目\\竞品价格表', conversations: [talk('prices-query', 'grok', '价格查询', 'failed')] },
  {
    id: 'orders', name: '订单表格', icon: 'table-2', background: '#e4ecf6', folderLabel: 'D:\\项目\\订单表格',
    conversations: [talk('orders-merge', 'deepseek', '合并三张订单表'), talk('orders-check', 'codex', '去重和核对', 'done', 'orders-merge'), talk('orders-header', 'claude-code', '把表头改成中文')],
  },
  {
    id: 'ledger', name: '记账小工具', icon: 'wallet', background: '#f3ebdd', folderLabel: 'D:\\项目\\记账小工具', older: true,
    conversations: [talk('ledger-cause', 'codex', '问题定位'), talk('ledger-fix', 'claude-code', '修复与验证', 'done', 'ledger-cause')],
  },
  {
    id: 'photos', name: '照片整理', icon: 'images', background: '#e6eef0', folderLabel: 'D:\\项目\\照片整理', older: true,
    conversations: [talk('photos-places', 'claude-code', '地点识别'), talk('photos-rename', 'codex', '重命名', 'done', 'photos-places')],
  },
  {
    id: 'signup', name: '活动报名表', icon: 'clipboard-list', background: '#e9e8f3', folderLabel: 'D:\\项目\\活动报名表', older: true,
    conversations: [talk('signup-form', 'deepseek', '制作报名表'), talk('signup-test', 'claude-code', '填写测试', 'done', 'signup-form')],
  },
]

/** 窗口里的一行：客户说的、别的 AI 分派或交回的、做完的一步、说的话。 */
export type WindowLine =
  | { kind: 'user' | 'step' | 'reply'; text: string; from?: undefined }
  | { kind: 'assigned' | 'returned'; from: CodeToolId; text: string }

function said(text: string): WindowLine {
  return { kind: 'user', text }
}

function did(text: string): WindowLine {
  return { kind: 'step', text }
}

function replied(text: string): WindowLine {
  return { kind: 'reply', text }
}

export const windowLines: Readonly<Record<string, ReadonlyArray<WindowLine>>> = {
  'pottery-page': [
    said('制作陶艺课预约网页，支持在线选择时间'),
    replied('计划已制定：我负责页面，其余三项分派给其他 AI。'),
    did('已分派：同行调研 → Grok'),
    did('已分派：开发预约功能 → Codex'),
    did('已分派：撰写页面文案 → DeepSeek'),
    { kind: 'returned', from: 'grok', text: '客户最关注两点：剩余名额、能否改期。' },
    did('已写入 app/page.tsx'),
    replied('首页、课程、作品页面已完成，等待其余两项结果后合并。'),
  ],
  'pottery-research': [
    { kind: 'assigned', from: 'claude-code', text: '调研其他陶艺店的预约流程' },
    did('已搜索“陶艺 预约”'),
    did('已写入 同行调研.md'),
    replied('客户最关注剩余名额和改期规则，已整理到 同行调研.md。'),
  ],
  'pottery-booking': [
    { kind: 'assigned', from: 'claude-code', text: '开发预约功能，约满后不可预约' },
    did('已读取 slots.ts、page.tsx'),
    did('已修改 booking.ts'),
    did('已运行测试，12 项通过'),
    replied('已限制约满时段，并提示“已约满”。'),
    did('已创建 sms.ts'),
  ],
  'pottery-copy': [
    { kind: 'assigned', from: 'claude-code', text: '撰写页面文案，语气友好' },
    did('已读取 page.tsx'),
    replied('首页和课程文案已完成，正在撰写约满提示。'),
  ],
  'pottery-names': [said('为陶艺课起几个便于记忆的名称'), replied('陶艺时间、捏捏碗、转一圈。推荐使用“陶艺时间”。')],
  'pottery-setup': [said('搭建项目框架，支持在浏览器中打开'), did('已创建 page.tsx'), replied('框架已搭建，可在浏览器中打开。')],
  'sales-report': [said('根据 汇总.csv 生成报表'), did('已读取 汇总.csv'), did('已写入 报表.html'), replied('核心指标和近 7 天柱状图已完成。')],
  'sales-total': [{ kind: 'assigned', from: 'claude-code', text: '汇总昨日销售，并与收款核对' }, did('已运行 python 汇总.py'), replied('已与收款记录核对，数据一致。')],
  'sales-refund': [said('退款是否计入当日销售'), replied('建议单独列示，不从当日销售中扣除，便于与收款记录核对。')],
}

/** 带 + 或 - 的一段改动拆成一行行。减掉的行用旧文件的行号，其余用新的。 */
function readLines(diff: ReadonlyArray<string>, start: number): ReadonlyArray<CodeLine> {
  let before = start
  let after = start
  return diff.map((line): CodeLine => {
    const text = line.slice(1)
    if (line.startsWith('-')) return { kind: 'removed', number: before++, text }
    if (line.startsWith('+')) return { kind: 'added', number: after++, text }
    before += 1
    return { kind: 'context', number: after++, text }
  })
}

function changedFile(name: string, added: number, removed: number, start: number, diff: ReadonlyArray<string>): ChangedFile {
  return { id: name, name, added, removed, lines: readLines(diff, start) }
}

export const potteryChanges: ReadonlyArray<ChangedFile> = [
  changedFile('booking.ts', 5, 1, 12, [
    ' export function seatsLeft(slot: Slot) {',
    '-  return slot.total',
    '+  const booked = slot.bookings.length',
    '+  return Math.max(0, slot.total - booked)',
    ' }',
    ' ',
    ' export async function book(slot: Slot) {',
    '+  if (seatsLeft(slot) === 0) {',
    '+    return { ok: false, reason: \'已约满\' }',
    '+  }',
    '   await save(slot)',
    '   return { ok: true }',
    ' }',
  ]),
  changedFile('slots.ts', 28, 4, 1, [
    ' export interface Slot {',
    '   start: string',
    '+  total: number',
    '+  bookings: Booking[]',
    ' }',
    ' ',
    '-export const slots = []',
    '+export const slots: Slot[] = [',
    '+  slot(\'10:00\', 4),',
    '+  slot(\'14:00\', 4),',
    '+  slot(\'16:30\', 6),',
    '+  slot(\'19:00\', 4)',
    '+]',
  ]),
  changedFile('page.tsx', 64, 12, 30, [
    ' export function Times({ slots }) {',
    '   return slots.map((slot) => (',
    '-    <button>{slot.start}</button>',
    '+    <button disabled={seatsLeft(slot) === 0}>',
    '+      <b>{slot.start}</b>',
    '+      <small>还剩 {seatsLeft(slot)} 位</small>',
    '+    </button>',
    '   ))',
    ' }',
  ]),
  changedFile('sms.ts', 19, 0, 1, [
    '+export function remind(name: string, start: string) {',
    '+  return \'【陶艺时间】\' + name + \'，您已预约 \' + start',
    '+}',
    '+',
    '+export async function send(phone: string, text: string) {',
    '+  // 安装组件后启用短信发送',
    '+}',
  ]),
  changedFile('booking.test.ts', 47, 0, 1, [
    '+it(\'stops when the class is full\', async () => {',
    '+  const slot = fullSlot()',
    '+  const result = await book(slot)',
    '+  expect(result.ok).toBe(false)',
    '+  expect(result.reason).toBe(\'已约满\')',
    '+})',
  ]),
]

export const salesChanges: ReadonlyArray<ChangedFile> = [
  changedFile('汇总.csv', 7, 0, 1, [
    '+日期,销售额,订单,退款',
    '+12-17,1420,26,0',
    '+12-18,1980,35,1',
    '+12-19,1260,22,0',
    '+12-20,2140,38,1',
    '+12-21,2610,46,0',
    '+12-22,2386,41,2',
  ]),
  changedFile('报表.html', 64, 0, 1, [
    '+<h1>12 月 22 日 销售报表</h1>',
    '+<section class="numbers">',
    '+  <b>¥2,386</b>',
    '+  <b>41 单</b>',
    '+  <b>退 2 单</b>',
    '+</section>',
  ]),
]

function projectFile(name: string, folder = ''): ProjectFile {
  const kind: ProjectFileKind = /\.jpg$/.test(name) ? 'image' : /\.csv$/.test(name) ? 'table' : /\.md$/.test(name) ? 'text' : 'code'
  return { id: folder + name, name, kind, changed: [...potteryChanges, ...salesChanges].some((file) => file.name === name) }
}

function projectFolder(name: string, files: ReadonlyArray<string>): ProjectEntry {
  return { id: name, name, files: files.map((file) => projectFile(file, `${name}/`)) }
}

export const potteryEntries: ReadonlyArray<ProjectEntry> = [
  projectFolder('app', ['layout.tsx', 'page.tsx']),
  projectFolder('images', ['课程封面.jpg', '拉坯.jpg', '上釉.jpg']),
  projectFolder('lib', ['booking.ts', 'slots.ts', 'sms.ts']),
  projectFolder('tests', ['booking.test.ts']),
  projectFile('同行调研.md'),
  projectFile('package.json'),
]
export const salesEntries: ReadonlyArray<ProjectEntry> = [projectFolder('历史报表', ['12-20 报表.html', '12-21 报表.html', '12-22 报表.html']), projectFile('报表.html'), projectFile('汇总.csv'), projectFile('汇总.py')]

const pictures: Readonly<Record<string, string>> = { '课程封面.jpg': potterySite, '拉坯.jpg': potteryWheel, '上釉.jpg': potteryGlaze }
const research = '# 同行调研\n\n共分析 9 家陶艺店的预约页。\n\n## 客户最关注\n1. 剩余名额\n2. 预约后能否改期\n\n## 可借鉴的做法\n- 约满时段置灰，不可选择\n- 预约成功后发送提醒\n- 手机端每行展示两个时段'

export function previewFile(name: string): FilePreview {
  if (name.endsWith('.md')) return { kind: 'markdown', text: research }
  if (pictures[name]) return { kind: 'image', url: pictures[name] }
  const changed = [...potteryChanges, ...salesChanges].find((file) => file.name === name)
  if (changed) return { kind: 'code', lines: changed.lines.filter(({ kind }) => kind !== 'removed') }
  return { kind: 'none' }
}

export const teamMessages: Readonly<Record<string, ReadonlyArray<TeamMessage>>> = {
  pottery: [
    { id: 'research', fromToolId: 'claude-code', toToolId: 'grok', text: '调研其他陶艺店的预约流程', timeLabel: '19:30', state: 'done', result: '客户最关注两点：剩余名额、能否改期。' },
    { id: 'booking', fromToolId: 'claude-code', toToolId: 'codex', text: '开发预约功能，约满后不可预约', timeLabel: '19:33', state: 'running', questions: [{ toolId: 'codex', text: '约满后是否支持候补？' }, { toolId: 'claude-code', text: '暂不支持候补，直接显示“已约满”。' }] },
    { id: 'copy', fromToolId: 'claude-code', toToolId: 'deepseek', text: '撰写页面文案，语气友好', timeLabel: '19:41', state: 'running' },
  ],
  sales: [{ id: 'total', fromToolId: 'claude-code', toToolId: 'codex', text: '汇总昨日销售，并与收款核对', timeLabel: '19:36', state: 'done', result: '核对一致，共 41 单，¥2,386。' }],
}

export const codeDevices: ReadonlyArray<CodeDevice> = [{ id: 'local', name: '本机' }, { id: 'office', name: '公司电脑', remote: true }, { id: 'home-server', name: '家里的服务器', remote: true }]

export const recentCodeWorks: ReadonlyArray<RecentWork> = [
  { id: 'pottery-page', toolId: 'claude-code', title: '陶艺课预约网页', projectName: '陶艺课预约', timeLabel: '刚刚' },
  { id: 'sales-report', toolId: 'claude-code', title: '每日销售报表', projectName: '每日销售报表', timeLabel: '19:52' },
  { id: 'shop-hero', toolId: 'codex', title: '更换首页主图', projectName: '小店官网', timeLabel: '昨天' },
  { id: 'orders-merge', toolId: 'deepseek', title: '合并三张订单表', projectName: '订单表格', timeLabel: '昨天' },
]

function running(conversationId: string, toolId: CodeToolId, title: string, projectName: string, rest: Pick<RunningWork, 'state' | 'detail' | 'approval' | 'progress' | 'timeLabel'>): RunningWork {
  return { id: conversationId, conversationId, toolId, title, projectName, ...rest }
}

export const runningWorks: ReadonlyArray<RunningWork> = [
  running('pottery-booking', 'codex', '预约功能', '陶艺课预约', { state: 'approval', approval: { requestId: 'sms-kit', runsCommand: true } }),
  running('pottery-page', 'claude-code', '陶艺课预约网页', '陶艺课预约', { state: 'running', detail: '等待子任务结果', progress: .66 }),
  running('pottery-copy', 'deepseek', '撰写页面文案', '陶艺课预约', { state: 'running', detail: '正在撰写约满提示', progress: .5 }),
  running('sales-report', 'claude-code', '每日销售报表', '每日销售报表', { state: 'running', detail: '正在生成近 7 天图表', progress: .5 }),
  running('prices-query', 'grok', '价格查询', '竞品价格表', { state: 'failed', detail: '网络中断', progress: .34 }),
  running('pottery-research', 'grok', '同行调研', '陶艺课预约', { state: 'done', timeLabel: '19:40' }),
  running('sales-total', 'codex', '数据汇总', '每日销售报表', { state: 'done', timeLabel: '19:32' }),
  running('orders-merge', 'deepseek', '合并三张订单表', '订单表格', { state: 'done', timeLabel: '18:20' }),
  running('orders-check', 'codex', '去重和核对', '订单表格', { state: 'done', timeLabel: '18:05' }),
  running('ledger-cause', 'codex', '问题定位', '记账小工具', { state: 'done', timeLabel: '17:30' }),
]

export const codeTasks: ReadonlyArray<CodeTask> = [
  { id: 'refund', title: '报表增加退款数据', projectName: '每日销售报表', projectIcon: 'chart-column', state: 'running', toolId: 'codex', timeLabel: '昨天' },
  { id: 'reschedule', title: '支持修改预约时间', projectName: '陶艺课预约', projectIcon: 'calendar-check', state: 'todo', timeLabel: '今天' },
  { id: 'weekend', title: '修正周末价格计算', projectName: '竞品价格表', projectIcon: 'tag', state: 'todo', timeLabel: '今天' },
  { id: 'mobile', title: '优化首页手机端加载速度', projectName: '小店官网', projectIcon: 'globe', state: 'todo', timeLabel: '昨天', source: 'GitHub' },
  { id: 'monthly', title: '月末自动汇总', projectName: '记账小工具', projectIcon: 'wallet', state: 'todo', timeLabel: '12 月 20 日' },
  { id: 'full', title: '报名满员后自动关闭', projectName: '活动报名表', projectIcon: 'clipboard-list', state: 'todo', timeLabel: '12 月 18 日' },
  { id: 'by-date', title: '按日期整理照片', projectName: '照片整理', projectIcon: 'images', state: 'done', timeLabel: '12 月 17 日' },
]

export const mergeRequests: ReadonlyArray<MergeRequest> = [
  { id: 'full-hint', title: '增加“已约满”提示', projectName: '陶艺课预约', toolId: 'codex', state: 'ready', files: potteryChanges },
  { id: 'landscape', title: '报表改为横版', projectName: '每日销售报表', toolId: 'claude-code', state: 'checking', files: salesChanges },
]

export const remoteDevices: ReadonlyArray<RemoteDevice> = [
  { id: 'office', name: '公司电脑', system: 'Windows 11', online: true, detail: 'Codex 正在生成图表' },
  { id: 'studio', name: '工作室 Mac', system: 'macOS 15', online: false, detail: '3 天前使用' },
  { id: 'home-server', name: '家里的服务器', system: 'Ubuntu 24.04', online: true },
]

export const remoteWorks: ReadonlyArray<RemoteWork> = [
  { id: 'chart', toolId: 'codex', title: '每日销售报表', deviceName: '公司电脑', running: true, detail: '生成图表' },
  { id: 'backup', toolId: 'claude-code', title: '备份照片', deviceName: '家里的服务器', running: false, detail: '今天 22:30 开始' },
]

const sampleServer: Partial<ServerForm> = { address: '192.0.2.10', user: 'deploy', password: 'demo-pass', name: '门店服务器' }
const potteryView = { projectId: 'pottery' }
const remoteView = { section: 'remote' } as const

export const codeScenarios: Readonly<Record<string, CodeScenario>> = {
  应用1_智能编程: { view: potteryView },
  应用1_智能编程_收起项目: { view: potteryView, projectsOpen: false },
  应用1_智能编程_左栏收起: { view: potteryView, columnCollapsed: true },
  应用1_智能编程_一个AI: { view: { projectId: 'sales' }, windowIds: ['sales-report'], backLabel: '应用中心' },
  应用1_智能编程_网页预览: { view: potteryView, panel: 'web' },
  应用1_编程工具: { view: { section: 'tools' }, backLabel: '应用中心' },
  应用1_正在运行: { view: { section: 'running' } },
  应用1_任务清单: { view: { section: 'tasks' } },
  应用1_合并请求: { view: { section: 'merge-requests' } },
  应用1_远程电脑: { view: remoteView },
  应用1_添加设备1_另一台电脑: { view: remoteView, device: { step: { kind: 'choose' } } },
  应用1_添加设备2_服务器: { view: remoteView, device: { step: { kind: 'choose' }, kind: 'server', form: sampleServer } },
  应用1_添加设备3_密码错误: { view: remoteView, device: { step: { kind: 'choose', error: '用户名或密码错误' }, kind: 'server', form: sampleServer } },
  应用1_添加设备4_核对指纹: { view: remoteView, device: { step: { kind: 'fingerprint', address: '192.0.2.10', fingerprint: 'q3Vn7hT0xK9mZ2cR4wY6bL8dF1sG5jP0aE7uN3iO2kM' } } },
  应用1_添加设备5_已连接: { view: remoteView, device: { step: { kind: 'connected', name: '门店服务器', system: 'Ubuntu 24.04', tools: [{ toolId: 'claude-code', installed: true }, { toolId: 'codex', installed: false }] } } },
}
