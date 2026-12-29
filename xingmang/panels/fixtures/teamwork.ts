import crane from '../assets/bots/yz_crane_rest.webp'
import type { ChatQuestionItem } from '../../core/chat-contract'
import type { IconName } from '../ui/Icon'
import type { BotDraft, Teamwork, TeamworkEntry, TeamworkFileChange, TeamworkProvider, TeamworkRequest, TeamworkStepStatus, TeamworkTask, TeamworkTaskStatus } from '../pages/teamwork/types'

export const teamworkProviders: ReadonlyArray<TeamworkProvider> = [
  { id: 'deepseek', name: 'DeepSeek', logo: 'deepseek' },
  { id: 'codex', name: 'Codex', logo: 'openai' },
  { id: 'claude', name: 'Claude Code', logo: 'claude-code' },
  { id: 'grok', name: 'Grok', logo: 'grok' },
  { id: 'antigravity', name: 'Antigravity', logo: 'antigravity', unavailableLabel: '未安装' },
]

interface TaskSample {
  id: string
  title: string
  providerId: string
  reviewerId: string
  stage: number
  file: string
  icon: IconName
  steps: ReadonlyArray<string>
  summary: string
}

interface TeamworkSample {
  title: string
  request: string
  folderLabel: string
  folderContents: string
  tasks: ReadonlyArray<TaskSample>
  /** 退回过哪一项、为什么。 */
  returned: readonly [string, string]
  summary: ReadonlyArray<string>
  changes: ReadonlyArray<TeamworkFileChange>
  primaryTaskId?: string
}

/** 每一项现在什么样：状态，和做到第几步（从 0 数）。 */
type TaskProgress = Readonly<Record<string, readonly [TeamworkTaskStatus, number]>>

function change(id: string, name: string, kind: TeamworkFileChange['kind'], providerId: string, icon: IconName = name.endsWith('.xlsx') ? 'sheet' : name.endsWith('.html') ? 'app-window' : 'file-text'): TeamworkFileChange {
  return { id, name, kind, providerId, icon }
}

const weekly: TeamworkSample = {
  title: '每周经营周报',
  request: '每周一汇总上周的订单、评价和同行价格，生成经营周报',
  folderLabel: 'D:\\店铺\\经营数据',
  folderContents: '9 个文件',
  tasks: [
    { id: 'orders', title: '汇总订单和退款', providerId: 'deepseek', reviewerId: 'claude', stage: 1, file: '订单汇总.xlsx', icon: 'sheet', steps: ['读取 4 个订单文件', '核对重复订单', '按商品和日期汇总'], summary: '共 187 单，销售额 ¥18,640，退款 6 单' },
    { id: 'reviews', title: '整理客户评价', providerId: 'claude', reviewerId: 'grok', stage: 1, file: '评价摘要.docx', icon: 'file-text', steps: ['读取 126 条评价', '归纳好评和差评原因', '撰写摘要'], summary: '126 条评价，好评率 94%' },
    { id: 'prices', title: '核对同行价格', providerId: 'grok', reviewerId: 'deepseek', stage: 1, file: '同行价格.xlsx', icon: 'sheet', steps: ['查询 3 家同行店铺', '匹配 12 款商品规格', '生成价格对比表'], summary: '12 款商品中，3 款价格高于同行' },
    { id: 'report', title: '撰写经营周报', providerId: 'codex', reviewerId: 'deepseek', stage: 2, file: '经营周报.docx', icon: 'file-text', steps: ['读取三份结果', '撰写分析和建议', '排版并生成图表'], summary: '共 3 页' },
  ],
  returned: ['prices', '2 款商品的规格不一致，需重新匹配'],
  summary: ['上周销售额 ¥18,640，较前一周增长 12%。青瓷茶杯销量最高，退款集中在快递破损。', '手冲壶、茶叶罐和花瓶的价格高于同行，建议优先调整手冲壶。'],
  changes: [
    change('c1', '订单汇总.xlsx', 'created', 'deepseek'),
    change('c2', '评价摘要.docx', 'created', 'claude'),
    change('c3', '同行价格.xlsx', 'created', 'grok'),
    change('c4', '经营周报.docx', 'created', 'codex'),
    change('c5', '2026 年汇总.xlsx', 'modified', 'deepseek'),
    change('c6', '订单_12月第3周(1).xlsx', 'deleted', 'deepseek'),
    change('c7', '订单_12月第3周(2).xlsx', 'deleted', 'deepseek'),
    change('c8', '订单_副本.xlsx', 'deleted', 'deepseek'),
  ],
}

const web: TeamworkSample = {
  title: '陶艺课预约网页',
  request: '制作一个陶艺课预约网页，支持在线选择时间',
  folderLabel: 'D:\\项目\\陶艺课预约',
  folderContents: '空文件夹',
  primaryTaskId: 'page',
  tasks: [
    { id: 'research', title: '调研同行网页', providerId: 'grok', reviewerId: 'claude', stage: 1, file: '同行调研.docx', icon: 'file-text', steps: ['查询 9 家陶艺店', '归纳预约流程', '整理要点'], summary: '用户最关注剩余名额和改期' },
    { id: 'copy', title: '撰写页面文案', providerId: 'deepseek', reviewerId: 'grok', stage: 1, file: '页面文案.docx', icon: 'file-text', steps: ['确定课程介绍', '撰写按钮和提示', '校对'], summary: '共 4 个页面' },
    { id: 'page', title: '制作网页', providerId: 'claude', reviewerId: 'codex', stage: 2, file: '首页.html', icon: 'app-window', steps: ['设计首页和课程页', '制作预约功能', '适配手机屏幕'], summary: '支持选择时间和改期' },
    { id: 'test', title: '测试预约流程', providerId: 'codex', reviewerId: 'deepseek', stage: 3, file: '测试记录.docx', icon: 'file-text', steps: ['测试 6 个预约场景', '测试满员和改期', '整理测试记录'], summary: '12 项测试全部通过' },
  ],
  returned: ['page', '手机端按钮被遮挡，需调整'],
  summary: ['预约网页已完成，每个时段显示剩余名额，满员后不可预约。', '可先在预览中试用，确认后再发布。'],
  changes: [change('w1', '首页.html', 'created', 'claude'), change('w2', '课程.html', 'created', 'claude'), change('w3', '同行调研.docx', 'created', 'grok'), change('w4', '页面文案.docx', 'created', 'deepseek'), change('w5', '测试记录.docx', 'created', 'codex')],
}

const ledger: TeamworkSample = {
  title: '记账小工具',
  request: '开发一个记账工具，支持每日记录和月度汇总',
  folderLabel: 'D:\\项目\\记账工具',
  folderContents: '空文件夹',
  primaryTaskId: 'build',
  tasks: [
    { id: 'design', title: '设计页面', providerId: 'claude', reviewerId: 'grok', stage: 1, file: '页面设计.html', icon: 'app-window', steps: ['确定记录方式', '设计首页和汇总页', '校对'], summary: '共 3 个页面' },
    { id: 'build', title: '开发记账功能', providerId: 'codex', reviewerId: 'deepseek', stage: 2, file: '记账工具.html', icon: 'app-window', steps: ['开发每日记录', '开发月度汇总', '保存数据到本机'], summary: '数据仅保存在本机' },
    { id: 'verify', title: '核对金额计算', providerId: 'deepseek', reviewerId: 'claude', stage: 3, file: '测试记录.docx', icon: 'file-text', steps: ['测试 20 笔记录', '核对月度合计', '整理测试记录'], summary: '合计结果一致' },
  ],
  returned: ['build', '跨月记录归类错误，需修正'],
  summary: ['记账工具已完成，支持每日记录和月度汇总，数据仅保存在本机。'],
  changes: [],
}

const photo: TeamworkSample = {
  title: '照片整理',
  request: '将相机照片按地点和时间重命名并归类',
  folderLabel: 'D:\\照片\\相机',
  folderContents: '86 张照片',
  tasks: [
    { id: 'places', title: '识别地点和时间', providerId: 'codex', reviewerId: 'deepseek', stage: 1, file: '照片信息.xlsx', icon: 'sheet', steps: ['读取拍摄时间', '识别拍摄地点', '整理信息'], summary: '识别出 9 个地点' },
    { id: 'duplicates', title: '查找重复照片', providerId: 'deepseek', reviewerId: 'claude', stage: 1, file: '重复照片.xlsx', icon: 'sheet', steps: ['比较 86 张照片', '标记相似照片', '整理清单'], summary: '找到 6 张重复照片' },
    { id: 'move', title: '重命名并归类', providerId: 'claude', reviewerId: 'codex', stage: 2, file: '照片文件夹', icon: 'folder', steps: ['创建 9 个文件夹', '重命名照片', '移动照片'], summary: '86 张照片已归类' },
  ],
  returned: ['places', '2 张照片的地点有误，需重新识别'],
  summary: ['86 张照片已按地点和时间归入 9 个文件夹。', '6 张重复照片未删除，可在清单中查看。'],
  changes: [change('p1', '照片信息.xlsx', 'created', 'codex'), change('p2', '重复照片.xlsx', 'created', 'deepseek'), change('p3', '86 张照片', 'moved', 'claude', 'images')],
}

const video: TeamworkSample = {
  title: '视频整理',
  request: '将相机里的视频按拍摄地点归类，并写入地点信息',
  folderLabel: 'D:\\视频\\相机',
  folderContents: '24 个视频',
  tasks: [
    { id: 'places', title: '识别拍摄地点', providerId: 'codex', reviewerId: 'deepseek', stage: 1, file: '视频信息.xlsx', icon: 'sheet', steps: ['读取拍摄时间', '识别拍摄地点', '整理信息'], summary: '识别出 5 个地点' },
    { id: 'duplicates', title: '查找重复视频', providerId: 'deepseek', reviewerId: 'claude', stage: 1, file: '重复视频.xlsx', icon: 'sheet', steps: ['比较 24 个视频', '标记相似视频', '整理清单'], summary: '未找到重复视频' },
    { id: 'move', title: '写入地点并归类', providerId: 'claude', reviewerId: 'codex', stage: 2, file: '视频文件夹', icon: 'folder', steps: ['创建 5 个文件夹', '写入拍摄地点', '移动视频'], summary: '24 个视频已归类' },
  ],
  returned: ['places', '2 个视频的地点有误，需重新识别'],
  summary: ['24 个视频已按拍摄地点归入 5 个文件夹。'],
  changes: [
    { ...change('v1', '视频信息.xlsx', 'created', 'codex'), editedByCustomer: true },
    change('v2', '重复视频.xlsx', 'created', 'deepseek'),
    change('v3', '23 个视频', 'moved', 'claude'),
    { ...change('v4', '杭州西湖.mov', 'modified', 'claude'), blockedReason: '文件 1.2 GB，已直接修改' },
  ],
}

function buildSteps(titles: ReadonlyArray<string>, status: TeamworkTaskStatus, reached: number): TeamworkTask['steps'] {
  const currentStatus: Partial<Record<TeamworkTaskStatus, TeamworkStepStatus>> = { running: 'running', reworking: 'running', 'awaiting-approval': 'awaiting-customer', 'awaiting-answer': 'awaiting-customer', 'needs-decision': 'awaiting-customer', interrupted: 'failed' }
  const finished = status === 'completed' || status === 'checking'
  return titles.map((title, index) => ({ id: String(index), title, status: finished || index < reached ? 'completed' : index === reached ? currentStatus[status] ?? 'waiting' : 'waiting' }))
}

interface BuildOptions {
  phase: Teamwork['phase']
  progress?: TaskProgress
  entries?: ReadonlyArray<TeamworkEntry>
  requests?: ReadonlyArray<TeamworkRequest>
}

function buildTeamwork(sample: TeamworkSample, { phase, progress = {}, entries = [], requests = [] }: BuildOptions): Teamwork {
  const returned = entries.some(({ kind }) => kind === 'task-returned')
  return {
    title: sample.title,
    request: sample.request,
    phase,
    coordinatorId: 'deepseek',
    permissionMode: 'ask',
    folderLabel: sample.folderLabel,
    folderContents: sample.folderContents,
    reviewEnabled: true,
    reviewAvailable: true,
    providers: teamworkProviders,
    tasks: sample.tasks.map((task) => {
      const [status, reached] = phase === 'completed' ? ['completed', task.steps.length] as const : progress[task.id] ?? ['waiting', 0]
      const reviews: TeamworkTask['reviews'] = [
        ...returned && sample.returned[0] === task.id ? [{ id: 'returned', providerId: task.reviewerId, verdict: 'returned' as const, summary: sample.returned[1] }] : [],
        ...status === 'completed' ? [{ id: 'passed', providerId: task.reviewerId, verdict: 'passed' as const, summary: task.summary }] : [],
        ...status === 'checking' ? [{ id: 'running', providerId: task.reviewerId, verdict: 'running' as const }] : [],
      ]
      return {
        id: task.id,
        title: task.title,
        stage: task.stage,
        providerId: task.providerId,
        suggestedProviderId: task.providerId,
        reviewerId: task.reviewerId,
        status,
        steps: buildSteps(task.steps, status, reached),
        artifact: { name: task.file, icon: task.icon, exists: status === 'completed' },
        resultSummary: task.summary,
        reviews,
      }
    }),
    entries,
    requests,
    summary: phase === 'completed' ? sample.summary : [],
    primaryTaskId: sample.primaryTaskId,
    changes: phase === 'completed' ? sample.changes : [],
  }
}

function completed(taskId: string): TeamworkEntry {
  return { id: `completed-${taskId}`, kind: 'task-completed', taskId }
}

function returned({ returned: [taskId, reason] }: TeamworkSample): TeamworkEntry {
  return { id: 'returned', kind: 'task-returned', taskId, reason }
}

const deletedNotice: TeamworkEntry = { id: 'deleted', kind: 'notice', icon: 'trash-2', text: '已删除 3 个重复文件' }

export const deleteRequest: TeamworkRequest = {
  id: 'delete',
  providerId: 'deepseek',
  tone: 'ask',
  title: '删除 3 个重复的订单文件？',
  detail: '内容与 订单_12月第3周.xlsx 完全相同。已备份，可撤销。',
  files: ['订单_12月第3周(1).xlsx', '订单_12月第3周(2).xlsx', '订单_副本.xlsx'].map((name) => ({ name, icon: 'sheet' })),
  actions: [{ id: 'allow', label: '删除', variant: 'primary' }, { id: 'deny', label: '保留', variant: 'plain' }],
}

const oversizedRequest: TeamworkRequest = {
  id: 'oversized',
  providerId: 'claude',
  tone: 'ask',
  title: '修改“杭州西湖.mov”？',
  detail: '文件 1.2 GB，直接修改后无法撤销。',
  files: [{ name: '杭州西湖.mov', icon: 'film' }],
  actions: [{ id: 'copy', label: '复制后修改', variant: 'primary' }, { id: 'allow', label: '直接修改', variant: 'plain' }, { id: 'deny', label: '跳过此文件', variant: 'quiet' }],
}

/** 做过一部分才断的，只给「继续」：重试会从头再做一遍，再花一次钱。 */
const interruptedRequest: TeamworkRequest = {
  id: 'interrupted',
  providerId: 'grok',
  tone: 'error',
  title: 'Grok 连接中断',
  detail: '同行价格已完成 8 款，其余 4 款未完成。其他任务继续进行。',
  actions: [{ id: 'switch', label: '由 DeepSeek 继续', variant: 'primary' }, { id: 'resume', label: '继续', variant: 'plain' }, { id: 'skip', label: '跳过此任务', variant: 'quiet' }],
}

export const commandRequest: TeamworkRequest = {
  id: 'command',
  providerId: 'claude',
  tone: 'ask',
  title: '运行命令？',
  detail: '命令改动的文件可能无法撤销。',
  command: 'npm install dayjs',
  actions: [{ id: 'allow', label: '允许一次', variant: 'primary' }, { id: 'deny', label: '拒绝', variant: 'plain' }],
}

const weeklyDone = [deletedNotice, completed('reviews'), returned(weekly), completed('orders'), completed('prices'), completed('report')]

function finish(sample: TeamworkSample, order: ReadonlyArray<string>): Teamwork {
  const [first, ...rest] = order
  return buildTeamwork(sample, { phase: 'completed', entries: [...first ? [completed(first)] : [], returned(sample), ...rest.map(completed)] })
}

function addFirst(teamwork: Teamwork, entry: TeamworkEntry): Teamwork {
  return { ...teamwork, entries: [entry, ...teamwork.entries] }
}

const finishedWeekly = buildTeamwork(weekly, { phase: 'completed', entries: weeklyDone })
const planned = buildTeamwork(weekly, { phase: 'awaiting-start' })

export const teamworkSamples = {
  planning: buildTeamwork(weekly, { phase: 'planning' }),
  planned,
  consenting: { ...planned, consentedFiles: [
    { location: '2026 年汇总.xlsx', change: 'modify' },
    ...['订单汇总.xlsx', '评价摘要.docx', '同行价格.xlsx', '经营周报.docx'].map((location) => ({ location, change: 'create' as const })),
  ] },
  planFailed: buildTeamwork(weekly, { phase: 'plan-failed' }),
  noted: {
    ...planned,
    tasks: planned.tasks.map((task) => task.id === 'reviews' ? { ...task, customerNote: '评价只看差评' } : task),
    entries: [{ id: 'note', kind: 'customer-message', text: '评价只看差评' }, { id: 'noted', kind: 'coordinator-message', text: '已添加到“整理客户评价”。' }],
  },
  assigning: buildTeamwork(weekly, { phase: 'running' }),
  running: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['running', 2], reviews: ['checking', 3], prices: ['running', 1] } }),
  approving: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['awaiting-approval', 1], reviews: ['completed', 3], prices: ['running', 2] }, entries: [completed('reviews')], requests: [deleteRequest] }),
  interrupted: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['completed', 3], reviews: ['checking', 3], prices: ['interrupted', 1] }, entries: [deletedNotice, completed('orders')], requests: [interruptedRequest] }),
  returned: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['checking', 3], reviews: ['completed', 3], prices: ['reworking', 2] }, entries: [deletedNotice, completed('reviews'), returned(weekly)] }),
  handingOver: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['completed', 3], reviews: ['completed', 3], prices: ['completed', 3] }, entries: weeklyDone.slice(0, 5) }),
  finished: finishedWeekly,
  undoing: {
    ...finishedWeekly,
    changes: finishedWeekly.changes.map((item) => item.id === 'c4' ? { ...item, editedByCustomer: true } : item.id === 'c5' ? { ...item, blockedReason: '文件正在被 Excel 使用，关闭后可撤销' } : item),
  },
  undone: undoAll(finishedWeekly),
  stopped: buildTeamwork(weekly, { phase: 'stopped', progress: { orders: ['stopped', 2], reviews: ['completed', 3], prices: ['stopped', 1] }, entries: [deletedNotice, completed('reviews')] }),
  questioned: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['running', 1], reviews: ['awaiting-answer', 1], prices: ['running', 1] } }),
  questionedTwice: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['awaiting-answer', 1], reviews: ['awaiting-answer', 1], prices: ['running', 1] } }),
  answered: buildTeamwork(weekly, { phase: 'running', progress: { orders: ['running', 1], reviews: ['running', 1], prices: ['running', 1] }, entries: [{ id: 'answer', kind: 'question-answered', skipped: false, answers: [{ question: '差评中的“快递破损”归入哪一类？', answer: '物流问题' }] }] }),
  webFinished: finish(web, ['copy', 'research', 'page', 'test']),
  photoFinished: finish(photo, ['duplicates', 'places', 'move']),
  ledgerRunning: buildTeamwork(ledger, { phase: 'running', progress: { design: ['running', 1] } }),
  oversized: buildTeamwork(video, { phase: 'running', progress: { places: ['completed', 3], duplicates: ['completed', 3], move: ['awaiting-approval', 1] }, entries: [completed('places'), completed('duplicates')], requests: [oversizedRequest] }),
  videoFinished: addFirst(finish(video, ['duplicates', 'places', 'move']), { id: 'oversized', kind: 'notice', icon: 'file-pen', text: '已直接修改“杭州西湖.mov”' }),
} as const satisfies Readonly<Record<string, Teamwork>>

export type TeamworkSampleName = keyof typeof teamworkSamples

export interface SampleQuestion {
  id: string
  taskId: string
  questions: ReadonlyArray<ChatQuestionItem>
}

const damagedParcels: SampleQuestion = {
  id: 'damaged-parcels',
  taskId: 'reviews',
  questions: [{ id: 'category', header: '快递破损', question: '差评中的“快递破损”归入哪一类？', multiSelect: false, allowFreeText: true, options: [{ label: '物流问题', description: '5 条，不影响商品评分', recommended: true }, { label: '商品问题', description: '计入商品评分' }] }],
}
const refunds: SampleQuestion = {
  id: 'refunds',
  taskId: 'orders',
  questions: [{ id: 'refund', header: '退款订单', question: '退款订单是否计入销售额？', multiSelect: false, allowFreeText: true, options: [{ label: '不计入', description: '销售额 ¥18,640' }, { label: '计入', description: '销售额 ¥19,352' }] }],
}

/** 正在等客户回答的，按提问的先后。 */
export const sampleQuestions: Partial<Record<TeamworkSampleName, ReadonlyArray<SampleQuestion>>> = { questioned: [damagedParcels], questionedTwice: [damagedParcels, refunds] }

/** 撤销以后每个文件、每份成果都标成已撤销。 */
export function undoAll(teamwork: Teamwork, changeIds: ReadonlyArray<string> = teamwork.changes.map(({ id }) => id)): Teamwork {
  const changes = teamwork.changes.map((item) => changeIds.includes(item.id) ? { ...item, undone: true } : item)
  const names = new Set(changes.filter(({ undone }) => undone).map(({ name }) => name))
  return { ...teamwork, changes, tasks: teamwork.tasks.map((task) => task.artifact && names.has(task.artifact.name) ? { ...task, artifact: { ...task.artifact, undone: true } } : task) }
}

export const sampleBotDraft: BotDraft = {
  name: '每周经营周报',
  description: '汇总上周订单、评价和同行价格，生成经营周报',
  mascot: { imageUrl: crane, width: 75, height: 117, background: '#e4eaf1' },
  frequency: 'weekly',
  timeLabel: '8:00',
  firstRunLabel: '12 月 28 日（周一）8:00',
  providerIds: ['deepseek', 'claude', 'grok', 'codex'],
  folderLabel: 'D:\\店铺\\经营数据',
  notifyOnFinish: true,
  memory: [],
}

export const sampleBotMemory: BotDraft['memory'] = [
  { id: 'review', text: '差评中的“快递破损”归入哪一类：物流问题' },
  { id: 'refund', text: '退款订单是否计入销售额：不计入' },
  { id: 'key', text: '价格数据平台的 API Key', secret: true },
]
