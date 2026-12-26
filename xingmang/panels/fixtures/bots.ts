import type { ChatQuestionPromptRequest } from '../../core/chat-contract'
import type {
  CompanionAiOption,
  CompanionCustomResult,
  CompanionDetail,
  CompanionDraft,
  CompanionNewsResult,
  CompanionOverview,
  CompanionRunRecord,
  CompanionSourceFile,
  CompanionSummary,
  CompanionTidyPlan,
} from '../../core/companion-contract'
import type { MailBot } from '../pages/bots/types'

// 界面稿里的示例数据，只给截图比对和离线预览用，正式界面不许引用这个目录。
export const botsNow = new Date('2026-12-24T10:20:00')

export const aiOptions: ReadonlyArray<CompanionAiOption> = [
  { family: 'deepseek', displayName: 'DeepSeek', available: true, unavailableReason: null },
  { family: 'gpt', displayName: 'GPT', available: true, unavailableReason: null },
  { family: 'claude', displayName: 'Claude', available: true, unavailableReason: null },
  { family: 'grok', displayName: 'Grok', available: true, unavailableReason: null },
  { family: 'gemini', displayName: 'Gemini', available: false, unavailableReason: '暂未开放' },
]

const salesFiles: ReadonlyArray<CompanionSourceFile> = ([['店里_12月.xlsx', 48, true], ['网店_12月.xlsx', 36, true], ['市集_12月.xlsx', 12, true], ['进货价.xlsx', 22, false]] as const)
  .map(([name, size, selected]) => ({ fileId: name, name, sizeBytes: size * 1024, selected, unsupportedReason: null }))

const newSalesFiles: ReadonlyArray<CompanionSourceFile> = ['批发_12月.xlsx', '退货登记.xlsx'].map((name) => ({ fileId: name, name, sizeBytes: 20480, selected: false, unsupportedReason: null }))

const salesQuestion: ChatQuestionPromptRequest = {
  kind: 'question',
  requestId: 'question-1',
  conversationId: 'sales',
  turnId: 'run-23',
  sessionRevision: 1,
  createdAt: '2026-12-23T21:31:00',
  questions: [{
    id: 'transfer',
    question: '标注“调”的记录是否计入销售额？',
    multiSelect: false,
    allowFreeText: true,
    options: [
      { label: '不计入', description: '3 条，视为调货，销售额 ¥2,826' },
      { label: '计入', description: '3 条，视为销售，销售额 ¥3,286' },
    ],
  }],
}

const idle = { state: 'idle', stopReason: null, needsCustomer: false, attentionText: null, newFiles: [], quickQuestion: null } as const

export const mailBot: MailBot = { name: '邮件助手', tone: 'waiting', statusLabel: '3 封待回复', attentionText: '3 封待回复', lastRun: { startedAt: '2026-12-24T08:00:00', summary: '分析 23 封邮件' } }

const newsSummary: CompanionSummary = { ...idle, companionId: 'news', kind: 'news', name: '每日资讯', avatar: 'news', statusLabel: '已更新' }
const tidySummary: CompanionSummary = { ...idle, companionId: 'tidy', kind: 'tidy', name: '文件整理', avatar: 'tidy', state: 'awaiting-confirmation', statusLabel: '整理方案待确认', needsCustomer: true, attentionText: '将 40 个文件整理到 5 个文件夹' }
const salesSummary: CompanionSummary = { ...idle, companionId: 'sales', kind: 'custom', name: '销售对账', avatar: 'owl', state: 'awaiting-answer', statusLabel: '待回答', needsCustomer: true, attentionText: '标注“调”的记录是否计入销售额？', quickQuestion: salesQuestion }

function createRun(companionId: string, startedAt: string, summary: string, outcome: CompanionRunRecord['outcome'] = 'completed'): CompanionRunRecord {
  return { runId: `${companionId}-${startedAt}`, companionId, outcome, scheduledFor: startedAt, startedAt, summary }
}

const tidyRun = createRun('tidy', '2026-12-24T09:00:00', '生成“下载”文件夹的整理方案', 'awaiting-confirmation')
const newsRun = createRun('news', '2026-12-24T08:00:00', '检索 42 篇，精选 6 条')
const salesRun = createRun('sales', '2026-12-23T21:30:00', '待回答', 'awaiting-answer')

export const overview: CompanionOverview = {
  sessionRevision: 1,
  companions: [newsSummary, tidySummary, salesSummary],
  needsCustomerCount: 2,
  recentRuns: [tidyRun, newsRun, salesRun],
  suggestedKinds: [],
  runsWithoutOpening: true,
}
export const emptyOverview: CompanionOverview = { ...overview, companions: [], needsCustomerCount: 0, recentRuns: [], suggestedKinds: ['mail', 'news', 'tidy'] }

const detailDefaults = {
  description: '',
  schedule: { frequency: 'daily', time: '08:00' },
  nextRunAt: '2026-12-25T08:00:00',
  ai: 'deepseek',
  aiOptions,
  folder: null,
  files: [],
  webAllowed: false,
  sites: [],
  memories: [],
  news: null,
  question: null,
  questionRestored: false,
  progress: null,
  stopDetail: null,
  currentRun: null,
  olderResult: null,
  tidyPlaces: [],
  result: null,
  history: [],
} as const

function createMemories(...texts: ReadonlyArray<string>) {
  return texts.map((text) => ({ memoryId: text, text }))
}

const newsRows = [
  ['陶艺', '山区陶窑通过直播展示开窑过程', '三个月内，到店观看开窑的客流增长一倍。', '以往每次十余人到场，现需提前一周预约。', '陶瓷周报'],
  ['陶艺', '市集销售数据：青瓷茶杯销量居首', '米白色位列第二，深色系销量偏低。', '青瓷茶杯通常当日售罄。', '市集观察'],
  ['店铺经营', '手写卡片使复购率提升两成', '标注产品出窑日期即可，无需长文。', '收到卡片的顾客中，约 20% 再次购买。', '小店笔记'],
  ['店铺经营', '两小时体验课报名率高于半日课', '课时较短，适合周末安排，结伴报名比例更高。', '两小时课程开放三天即报满。', '手作课程报'],
  ['AI 工具', '新增多款单图生成商品图的工具', '浅色瓷器易失真，建议先测试效果。', '白瓷和玻璃仍是处理难点。', '工具速递'],
  ['AI 工具', '语音输入新增方言识别', '适合制作过程中免手动输入。', '目前支持粤语、四川话和上海话。', '工具速递'],
] as const

const newsResult: CompanionNewsResult = {
  kind: 'news',
  date: '2026-12-24',
  checkedCount: 42,
  items: newsRows.map(([topic, title, summary, quote, sourceName]) => ({ itemId: title, topic, title, summary, quote, sourceName, reduced: false })),
}

export const newsBot: CompanionDetail = {
  ...detailDefaults,
  ...newsSummary,
  webAllowed: true,
  memories: createMemories('优先实用教程，减少会议类资讯', '标题保持简短'),
  news: { topics: ['陶艺', '店铺经营', 'AI 工具'], sites: [{ siteId: 'clay', name: '陶艺论坛', address: 'example.com/clay' }], recommendedSources: { available: true, enabled: true } },
  currentRun: newsRun,
  result: newsResult,
}
export const newsSetupBot: CompanionDetail = { ...newsBot, state: 'setup-required', statusLabel: '未设置主题', result: null, currentRun: null }
export const newsFewBot: CompanionDetail = { ...newsBot, statusLabel: '内容较少', needsCustomer: true, attentionText: '资讯较少，建议添加来源', result: { ...newsResult, items: newsResult.items.slice(0, 2) }, currentRun: { ...newsRun, outcome: 'few-results', summary: '检索 9 篇，精选 2 条' } }
export const newsLateBot: CompanionDetail = { ...newsBot, currentRun: { ...newsRun, outcome: 'completed-late', startedAt: '2026-12-24T10:12:00' } }
export const newsRunningBot: CompanionDetail = { ...newsBot, state: 'running', statusLabel: '检索中' }

const tidyFolders: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['合同和报价', ['供货合同_终稿.pdf', '报价单_民宿茶杯.xlsx', '租房合同.pdf', '市集摊位协议.pdf', '报价单_旧版.xlsx', '快递月结协议.docx']],
  ['商品照片', ['茶杯_正面.jpg', '茶杯_侧面.jpg', '茶杯_底部.jpg', '新釉色_1.png', '新釉色_2.png', '新釉色_3.png', '市集_摊位.jpg', '市集_现场.jpg', '花器_白底.jpg', '花器_桌面.jpg', '碗_叠放.jpg', '碗_单只.jpg', '窑口.jpg', '包装盒.jpg']],
  ['课程资料', ['亲子课_安排.docx', '拉坯入门.pdf', '釉料安全说明.pdf', '报名表_12 月.xlsx', '课后问卷.docx', '材料清单.xlsx', '课程照片授权.docx', '一月排课.xlsx']],
  ['票据', ['泥料发票.pdf', '快递费_11 月.pdf', '电费_12 月.pdf']],
  ['安装包', ['打印机驱动.exe', '输入法_安装.exe', '修图软件.exe', '字体包.zip', '相机管理.exe', '压缩工具.exe', '会议软件.exe', '旧版浏览器.exe', '扫描仪驱动.zip']],
]

export const tidyPlan: CompanionTidyPlan = {
  kind: 'tidy',
  planId: 'plan-1',
  revision: 1,
  phase: 'awaiting-confirmation',
  folders: tidyFolders.map(([name]) => ({ folderId: name, name })),
  files: [
    ...tidyFolders.flatMap(([folder, names]) => names.map((name) => ({ fileId: name, name, sizeBytes: 102400, targetFolderId: folder, reason: null }))),
    { fileId: '新建文本文档.txt', name: '新建文本文档.txt', sizeBytes: 1024, targetFolderId: null, reason: '无法根据名称判断' },
    { fileId: 'IMG_2043.jpg', name: 'IMG_2043.jpg', sizeBytes: 2048000, targetFolderId: null, reason: '可能是私人照片' },
  ],
  processedCount: 0,
  notMoved: [],
  notRestored: [],
  remainingCount: 0,
}

export const tidyBot: CompanionDetail = {
  ...detailDefaults,
  ...tidySummary,
  schedule: { frequency: 'weekly', weekday: 4, time: '09:00' },
  folder: { folderId: 'downloads', displayName: '下载', allowed: true },
  memories: createMemories('发票和收据统一归入“票据”', '安装包满一个月后询问是否删除'),
  tidyPlaces: [{ place: 'downloads', fileCount: 42 }, { place: 'desktop', fileCount: 31 }],
  currentRun: tidyRun,
  result: tidyPlan,
}
const tidyIdle = { ...tidyBot, ...idle } as const
export const tidySetupBot: CompanionDetail = { ...tidyIdle, state: 'setup-required', statusLabel: '未选择文件夹', folder: null, currentRun: null, result: null }
export const tidyListingBot: CompanionDetail = { ...tidyIdle, state: 'running', statusLabel: '分析文件中', currentRun: null, result: null }
export const tidyMovingBot: CompanionDetail = { ...tidyIdle, state: 'running', statusLabel: '整理中', result: { ...tidyPlan, phase: 'moving', processedCount: 23 } }
export const tidyMovedBot: CompanionDetail = { ...tidyIdle, statusLabel: '已整理 40 个文件', result: { ...tidyPlan, phase: 'moved', processedCount: 40 } }
export const tidyPartlyMovedBot: CompanionDetail = {
  ...tidyIdle,
  statusLabel: '整理未完成',
  result: { ...tidyPlan, phase: 'moved', processedCount: 40, notMoved: [{ fileId: '报价单_民宿茶杯.xlsx', name: '报价单_民宿茶杯.xlsx', reason: '正在被其他软件使用' }, { fileId: '包装盒.jpg', name: '包装盒.jpg', reason: '“商品照片”中已有同名文件' }] },
}
export const tidyRestoredBot: CompanionDetail = {
  ...tidyIdle,
  statusLabel: '已还原 38 个文件',
  result: { ...tidyPlan, phase: 'restored', processedCount: 40, notRestored: [{ fileId: '报价单_民宿茶杯.xlsx', name: '报价单_民宿茶杯.xlsx', reason: '整理后被修改' }, { fileId: '包装盒.jpg', name: '包装盒.jpg', reason: '“下载”中存在同名文件' }] },
}

const salesResult: CompanionCustomResult = {
  kind: 'custom',
  printable: false,
  outputFiles: [{ fileId: 'sales-23', name: '销售对账_12月23日.xlsx' }],
  blocks: [
    { type: 'headline', label: '12 月 23 日，周三', value: '¥3,286', parts: [{ label: '店里', value: '¥1,640' }, { label: '网店', value: '¥1,126' }, { label: '市集', value: '¥520' }] },
    { type: 'bars', items: [{ label: '青瓷茶杯', value: 1180, text: '¥1,180' }, { label: '花器', value: 860, text: '¥860' }, { label: '体验课', value: 720, text: '¥720' }, { label: '小碗', value: 366, text: '¥366' }, { label: '其他', value: 160, text: '¥160' }] },
    { type: 'text', text: '青瓷茶杯销量最高，较前一日增加 9 只；体验课两场均已满员。' },
  ],
}

const quizResult: CompanionCustomResult = {
  kind: 'custom',
  printable: true,
  outputFiles: [],
  blocks: [{ type: 'title', title: '今日练习', value: null }, { type: 'exercises', items: ['7 + 8', '15 - 6', '9 + 4', '13 - 7', '6 + 9', '17 - 8', '8 + 5', '12 - 4', '5 + 7', '16 - 9'] }],
}

export const invoiceResult: CompanionCustomResult = {
  kind: 'custom',
  printable: false,
  outputFiles: [{ fileId: 'invoices-12', name: '12 月发票.xlsx' }],
  blocks: [
    { type: 'title', title: '12 月发票，5 张', value: '¥2,418' },
    { type: 'table', columns: ['日期', '商家', '类别', '金额'], rows: [['12 月 3 日', '泥料行', '材料', '¥860'], ['12 月 8 日', '快递点', '运费', '¥312'], ['12 月 11 日', '餐厅', '餐饮', '¥76'], ['12 月 16 日', '釉料铺子', '材料', '¥740'], ['12 月 21 日', '供电', '水电', '¥430']] },
  ],
}

const salesHistory = [
  createRun('sales', '2026-12-22T21:30:00', '¥2,940'),
  createRun('sales', '2026-12-21T21:30:00', '¥1,870'),
  createRun('sales', '2026-12-20T21:30:00', '¥5,260'),
  createRun('sales', '2026-12-19T21:30:00', '网络中断', 'failed'),
]

const salesDetail: CompanionDetail = {
  ...detailDefaults,
  ...salesSummary,
  description: '每天汇总销售表，统计总额和热销商品',
  schedule: { frequency: 'daily', time: '21:30' },
  nextRunAt: '2026-12-24T21:30:00',
  ai: 'gpt',
  folder: { folderId: 'sales', displayName: '店里 > 销售表', allowed: true },
  files: salesFiles,
  memories: createMemories('体验课计入总额', '市集订单为手写，可能有遗漏'),
  currentRun: salesRun,
  history: salesHistory,
}

export const salesAskingBot: CompanionDetail = { ...salesDetail, question: salesQuestion }
export const salesMissedBot: CompanionDetail = { ...salesAskingBot, currentRun: salesHistory[0] ?? null, history: [createRun('sales', '2026-12-23T21:30:00', '未运行，上次待回答', 'skipped-awaiting-customer'), ...salesHistory.slice(1)] }
export const salesRestoredBot: CompanionDetail = { ...salesAskingBot, questionRestored: true }
export const salesDoneBot: CompanionDetail = { ...salesDetail, ...idle, statusLabel: '已完成', result: salesResult, currentRun: createRun('sales', '2026-12-23T21:30:00', '完成 12 月 23 日对账，¥3,286') }
export const salesStoppedBot: CompanionDetail = { ...salesDetail, ...idle, state: 'stopped', stopReason: 'customer', statusLabel: '已停止', question: salesQuestion, history: [createRun('sales', '2026-12-23T21:30:00', '已停止', 'stopped'), ...salesHistory] }
export const salesPausedBot: CompanionDetail = { ...salesDoneBot, state: 'paused', stopReason: 'customer', statusLabel: '已暂停', nextRunAt: null }
export const salesNewFilesBot: CompanionDetail = { ...salesDoneBot, statusLabel: '发现 2 个新文件', needsCustomer: true, attentionText: '发现 2 个新文件，是否允许读取？', newFiles: newSalesFiles }
export const salesRunningBot: CompanionDetail = { ...salesDetail, ...idle, state: 'running', statusLabel: '运行中', progress: { steps: ['读取 3 个文件', '匹配商品名称', '保存结果'], completedSteps: 0, currentLabel: '正在读取第 3 张表' } }
export const salesSkippedBot: CompanionDetail = { ...salesRunningBot, statusLabel: '上次任务运行中', history: [createRun('sales', '2026-12-23T21:30:00', '上次任务未完成，已跳过', 'skipped-still-running'), ...salesHistory] }
const salesHeld = { ...salesDetail, ...idle, state: 'paused', needsCustomer: true } as const
export const salesNoBalanceBot: CompanionDetail = { ...salesHeld, stopReason: 'insufficient-balance', statusLabel: '余额不足', attentionText: '余额不足，充值后继续' }
export const salesFailedBot: CompanionDetail = { ...salesHeld, stopReason: 'failed-repeatedly', statusLabel: '3 次未完成，已暂停', attentionText: '连续 3 次未完成，已暂停', stopDetail: '文件可能被占用或已损坏。', progress: { steps: [], completedSteps: 0, currentLabel: '读取市集销售表' } }
export const salesTooLongBot: CompanionDetail = { ...salesHeld, stopReason: 'ran-too-long', statusLabel: '运行满 1 小时', attentionText: '运行满 1 小时，已暂停', stopDetail: '已核对 5 张表中的 3 张' }

export const salesDraft: CompanionDraft = {
  draftId: 'draft-1',
  revision: 1,
  phase: 'configuring',
  request: '每天 21:30 汇总销售表',
  failedAt: null,
  name: '销售对账',
  avatar: 'owl',
  description: '每天汇总销售表，统计总额和热销商品',
  schedule: { frequency: 'daily', time: '21:30' },
  ai: 'deepseek',
  aiOptions,
  needsFolder: true,
  folder: { folderId: 'sales', displayName: '店里 > 销售表', allowed: false },
  files: salesFiles,
  webAllowed: false,
  sites: [],
  progress: null,
  result: null,
  failureMessage: null,
}
export const allowedDraft: CompanionDraft = { ...salesDraft, folder: { folderId: 'sales', displayName: '店里 > 销售表', allowed: true } }
export const tryingDraft: CompanionDraft = { ...allowedDraft, phase: 'trying', progress: { steps: ['读取 3 个文件', '匹配商品名称', '保存结果'], completedSteps: 1, currentLabel: '匹配商品名称' } }
export const reviewDraft: CompanionDraft = { ...allowedDraft, phase: 'reviewing', result: salesResult }
export const quizDraft: CompanionDraft = { ...salesDraft, draftId: 'draft-2', phase: 'reviewing', request: '每天生成 10 道口算题', name: '口算练习', avatar: 'crane', description: '每天生成 10 道 20 以内的口算题，并重复前一天的错题', schedule: { frequency: 'daily', time: '07:00' }, needsFolder: false, folder: null, files: [], result: quizResult }

/** 换掉其中一个 Bot 现在的样子，左栏、树枝和待处理跟着变。 */
export function overviewWith(...bots: ReadonlyArray<CompanionSummary>): CompanionOverview {
  const companions = overview.companions.map((bot) => bots.find(({ companionId }) => companionId === bot.companionId) ?? bot)
  return { ...overview, companions, needsCustomerCount: companions.filter(({ needsCustomer }) => needsCustomer).length }
}
