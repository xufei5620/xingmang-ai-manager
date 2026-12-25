import book from '../assets/covers/book.webp'
import bug from '../assets/covers/bug.webp'
import form from '../assets/covers/form.webp'
import photo from '../assets/covers/photo.webp'
import sheet from '../assets/covers/sheet.webp'
import web from '../assets/covers/web.webp'
import type { ComposerEffort, ComposerFolder, ComposerSkill, ComposerModel, ComposerPermission, ComposerProvider, ComposerSelection, HeroCity, HeroPreferences, QuickStartItem, RecentWork } from '../pages/home/types'

const codexEfforts: ReadonlyArray<ComposerEffort> = [
  { id: 'low', name: '轻度', description: '响应快，适合小幅修改' },
  { id: 'medium', name: '中', description: '适合日常任务' },
  { id: 'high', name: '高', description: '推理更充分，耗时更长' },
  { id: 'xhigh', name: '极高', description: '适合复杂任务' },
  { id: 'max', name: 'Max', description: '适合高难度问题' },
  { id: 'ultra', name: 'Ultra', description: '由多个子智能体协作完成' },
  { id: 'persistent', name: '持续', description: '适合长时间运行的任务' },
]
const commonEfforts: ReadonlyArray<ComposerEffort> = [
  { id: 'low', name: '低', description: '响应快，适合小幅修改' },
  { id: 'medium', name: '中', description: '适合日常任务' },
  { id: 'high', name: '高', description: '推理更充分，耗时更长' },
  { id: 'xhigh', name: '极高', description: '适合复杂任务' },
  { id: 'max', name: '最大', description: '适合高难度问题' },
]
const deepseekEfforts: ReadonlyArray<ComposerEffort> = [
  { id: 'off', name: '关', description: '不进行深度推理' },
  { id: 'low', name: '低', description: '响应快，适合小幅修改' },
  { id: 'high', name: '高', description: '推理更充分，耗时更长' },
  { id: 'max', name: '最高', description: '适合高难度问题' },
]

const askFirst: ComposerPermission = { id: 'ask', name: '请求批准', description: '每次操作前需要确认', icon: 'hand' }
const acceptEdits: ComposerPermission = { id: 'accept-edits', name: '接受编辑', description: '自动修改文件，运行命令前需要确认', icon: 'file-pen-line' }

function fullAccess(name: string): ComposerPermission {
  return { id: 'full-access', name, description: '可访问全部文件，且不再请求确认', icon: 'shield-alert', risky: true }
}

function model(name: string, contextThousands?: number, description?: string, acceptsImages = true): ComposerModel {
  return { id: name, name, contextThousands, description, acceptsImages }
}

function withDefaults(models: ReadonlyArray<ComposerModel>, defaultModelId: string, defaultEffortId: string): ReadonlyArray<ComposerModel> {
  return models.map((item) => ({ ...item, isDefault: item.id === defaultModelId, defaultEffortId }))
}

function effortsFor(entries: ReadonlyArray<readonly [ComposerModel, number]>, efforts: ReadonlyArray<ComposerEffort>) {
  return Object.fromEntries(entries.map(([{ id }, count]) => [id, efforts.slice(0, count)]))
}

const deepseekModels = [model('DeepSeek Flash', 1000, '支持图片，适合日常任务'), model('DeepSeek V4 Pro', 1000, '适合复杂任务，仅支持文本', false)] as const
const codexModels = [
  model('GPT-6.3-Astra', 272, '适合复杂的端到端任务'),
  model('GPT-6.2-Sol', 500, '适合编码、文档与规划'),
  model('GPT-6.1-Terra', 500, '速度快、成本低，支持图片'),
  model('GPT-6-Luna', 272, '适合目标明确的批量任务'),
] as const
const claudeModels = [
  model('Opus 5.6', 1000, '适合复杂编码与资料分析'),
  model('Sonnet 5.6', 1000, '适合日常任务，速度更快'),
  model('Haiku 5.5', 1000, '适合简单任务，速度最快'),
  model('Fable 5.2', 1000, '适合高难度的长任务'),
] as const
const grokModels = [model('Grok 4.7', 256), model('Grok 4.6'), model('Grok 4.5')] as const
const antigravityModels = [model('Gemini 4 Neon'), model('Gemini 4 Carbon'), model('Gemini 4 Hydrogen')] as const

export const composerProviders: ReadonlyArray<ComposerProvider> = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    logo: 'deepseek',
    models: withDefaults(deepseekModels, 'DeepSeek Flash', 'high'),
    effortsByModel: effortsFor(deepseekModels.map((item) => [item, 4]), deepseekEfforts),
    permissions: [{ ...askFirst, name: '每次询问' }, fullAccess('完全访问')],
    imageNotice: '图片仅在星芒中可见',
  },
  {
    id: 'codex',
    name: 'Codex',
    logo: 'openai',
    models: withDefaults(codexModels, 'GPT-6.2-Sol', 'medium'),
    effortsByModel: effortsFor([[codexModels[0], 7], [codexModels[1], 6], [codexModels[2], 6], [codexModels[3], 5]], codexEfforts),
    permissions: [
      { id: 'ask', name: '请求审批', description: '联网或访问外部文件时需要确认', icon: 'hand' },
      { id: 'auto', name: '替我审批', description: '自动审核请求，有风险时需要确认', icon: 'shield-check' },
      fullAccess('完全访问权限'),
    ],
    fastMode: { label: '速度', style: 'segmented' },
    planModeLabel: '先制定计划，确认后执行',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    logo: 'claude-code',
    models: withDefaults(claudeModels, 'Opus 5.6', 'medium'),
    effortsByModel: effortsFor(claudeModels.map((item) => [item, 5]), commonEfforts),
    permissions: [
      { id: 'ask', name: '手动', description: '修改文件和运行命令前需要确认', icon: 'hand' },
      acceptEdits,
      { id: 'plan', name: '计划', description: '先制定计划，确认后执行', icon: 'list-checks' },
      { id: 'auto', name: '自动', description: '自动判断，有风险时需要确认', icon: 'shield-check' },
      fullAccess('跳过权限'),
    ],
    fastMode: { label: '快速模式', style: 'switch' },
    extraEffort: { id: 'ultracode', label: 'Ultracode' },
  },
  {
    id: 'grok',
    name: 'Grok',
    logo: 'grok',
    models: withDefaults(grokModels, 'Grok 4.7', 'high'),
    effortsByModel: effortsFor(grokModels.map((item) => [item, 4]), commonEfforts),
    permissions: [askFirst, fullAccess('完全访问')],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    logo: 'antigravity',
    models: withDefaults(antigravityModels, 'Gemini 4 Neon', 'medium'),
    effortsByModel: effortsFor([[antigravityModels[0], 4], [antigravityModels[1], 3], [antigravityModels[2], 3]], commonEfforts),
    permissions: [askFirst, acceptEdits, fullAccess('完全访问')],
    stateLabel: '未安装',
  },
]

export const composerSelections: Readonly<Record<string, ComposerSelection>> = {
  deepseek: { modelId: 'DeepSeek Flash', effortId: 'high', permissionId: 'ask', usedPercent: null },
  codex: { modelId: 'GPT-6.2-Sol', effortId: 'medium', permissionId: 'ask', usedPercent: null },
  'claude-code': { modelId: 'Opus 5.6', effortId: 'medium', permissionId: 'ask', usedPercent: null },
  grok: { modelId: 'Grok 4.7', effortId: 'high', permissionId: 'ask', usedPercent: null },
  antigravity: { modelId: 'Gemini 4 Neon', effortId: 'medium', permissionId: 'ask', usedPercent: null },
}

const deepseek = { name: 'DeepSeek', logo: 'deepseek' } as const
const claudeCode = { name: 'Claude Code', logo: 'claude-code' } as const
const grok = { name: 'Grok', logo: 'grok' } as const
const codex = { name: 'Codex', logo: 'openai' } as const

export const composerFolders: ReadonlyArray<ComposerFolder> = [{ id: 'pottery', name: '陶艺课预约' }, { id: 'daily-report', name: '每日销售报表' }]

export const composerSkills: ReadonlyArray<ComposerSkill> = [
  { id: 'sheet', name: '表格处理', icon: 'table-2', background: '#e1f2e8', color: '#2a7a50' },
  { id: 'web', name: '网页制作', icon: 'app-window', background: '#e2ecfb', color: '#2b62b8' },
  { id: 'read', name: '文档解读', icon: 'file-text', background: '#fdebe2', color: '#c0592c' },
  { id: 'find', name: '资料检索', icon: 'globe', background: '#e0f1f6', color: '#1f7690' },
  { id: 'slides', name: '演示文稿', icon: 'presentation', background: '#fdf0d8', color: '#a56a10' },
  { id: 'photos', name: '图片整理', icon: 'images', background: '#fbe5ee', color: '#b03a6c' },
]

export const quickStartItems: ReadonlyArray<QuickStartItem> = [
  { id: 'report', title: '经营周报', icon: 'chart-column', prompt: '每周一汇总上周的订单、评价和同行价格，生成经营周报', coverUrl: sheet, helpers: [deepseek, claudeCode, grok, codex] },
  { id: 'website', title: '制作网页', icon: 'app-window', prompt: '制作一个陶艺课预约网页，支持在线选择时间', coverUrl: web, helpers: [grok, deepseek, claudeCode, codex] },
  { id: 'signup', title: '活动报名', icon: 'clipboard-list', prompt: '制作一份周末活动报名表，支持手机填写', coverUrl: form, helpers: [claudeCode, codex, deepseek] },
  { id: 'ledger', title: '记账工具', icon: 'wallet', prompt: '开发一个记账工具，支持每日记录和月度汇总', coverUrl: book, helpers: [claudeCode, codex, deepseek] },
  { id: 'photos', title: '整理照片', icon: 'images', prompt: '将相机照片按地点和时间重命名并归类', coverUrl: photo, helpers: [codex, deepseek, claudeCode] },
  { id: 'fix', title: '修复错误', icon: 'bug', prompt: '记账工具启动时闪退，请定位原因并修复', coverUrl: bug, helpers: [claudeCode, codex] },
]

export const recentWorks: ReadonlyArray<RecentWork> = [
  { id: 'orders', title: '订单表格', updatedLabel: '今天', preview: 'orders', background: 'linear-gradient(150deg, #dfeaf5, #bfd3e8)' },
  { id: 'book', title: '记账小工具', updatedLabel: '昨天', preview: 'ledger', background: 'linear-gradient(150deg, #f5efe4, #e3d6bf)' },
  { id: 'photos', title: '照片整理', updatedLabel: '昨天', preview: 'photos', background: 'linear-gradient(150deg, #e9eef4, #c9d5e2)' },
  { id: 'shop', title: '小店官网', updatedLabel: '12 月 15 日', preview: 'banner', background: 'linear-gradient(150deg, #fbe9dc, #f3cdb2)' },
]

export const heroPreferences: HeroPreferences = { choice: 'auto', followTime: true, followWeather: true, followFestivals: true, city: '杭州' }

export const heroCities: ReadonlyArray<HeroCity> = [
  { name: '北京', weather: 'clear' }, { name: '上海', weather: 'rain' }, { name: '广州', weather: 'clear' }, { name: '深圳', weather: 'clear' },
  { name: '杭州', weather: 'clear' }, { name: '成都', weather: 'rain' }, { name: '重庆', weather: 'rain' }, { name: '武汉', weather: 'clear' },
  { name: '西安', weather: 'clear' }, { name: '南京', weather: 'clear' }, { name: '哈尔滨', weather: 'snow' }, { name: '沈阳', weather: 'snow' },
  { name: '乌鲁木齐', weather: 'snow' }, { name: '昆明', weather: 'clear' }, { name: '大理', weather: 'clear' }, { name: '三亚', weather: 'clear' },
  { name: '香港', weather: 'clear' }, { name: '台北', weather: 'rain' },
]
