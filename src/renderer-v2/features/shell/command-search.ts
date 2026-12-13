import { accountSections, accountTabs, settingsGroups, settingsItems, type SettingsItem } from '../../registry/business'
import { pageRegistry, pageSearchKeywords, type PageId } from '../../registry/pages'
import type { TutorialTopic } from '../../registry/tutorials'
import { searchWords, tutorialSearchText } from '../tutorial/tutorial-search'

export type CommandGroup = 'page' | 'tool' | 'action' | 'account' | 'settings' | 'tutorial'
/** 不只是跳页的那几条：开始检查、切换深浅色、打开帮助与客服、退出登录，「工具」组的打开、安装、配置。 */
export type CommandAction = 'check' | 'theme' | 'help' | 'logout' | 'openTool' | 'installTool' | 'configureTool' | 'scanTool' | 'manualTool'

/** 「工具」组按它列：装了的给「打开」「配置」，没装的给「安装」（v4 批 04）；configurable=false 只给「打开」。 */
export interface CommandTool {
  id: string
  name: string
  installed: boolean
  configurable?: boolean
  setup?: 'scan' | 'install' | 'guide' | 'download' | 'unavailable'
}

/** 聊天页的「参数设置」对话框；App 收到这个 section 时让聊天页把它打开。 */
export const chatParametersSection = 'parameters'
/** 「创作」页的作品库（融合第 3 步）；App 收到这个 section 时让「创作」页右边换成它。 */
export const createLibrarySection = 'library'

export interface CommandResult {
  key: string
  group: CommandGroup
  label: string
  page: PageId
  /** 那一页里要落的分页、分组、设置里的某一行或教程主题；缺省 = 只跳页。 */
  section?: string
  /** 选中后要做的事；缺省 = 跳到 page / section。 */
  action?: CommandAction
  /** 「工具」组那一条是哪个工具。 */
  tool?: string
}

export interface CommandSearchOptions {
  /** 当前账号用不上的个人中心页签和页签里的落点（比如历史账号没有异步任务）不出现在结果里；缺省 = 全部显示。 */
  accountTabVisible?(tab: string): boolean
  /** 这台电脑上没有的页面（Linux 没有游戏加速）不出现在结果里；缺省 = 全部显示。 */
  pageVisible?(page: PageId): boolean
  /** 这台电脑上没有的设置项（Windows 上的「卸载星芒」、不支持自动更新时的「自动更新」）不出现在结果里；缺省 = 全部显示。 */
  settingsItemVisible?(item: SettingsItem): boolean
  /** 现在是深色还是浅色，「操作」里只给切到另一种的那一条；缺省 = 不给。 */
  theme?: 'light' | 'dark'
  /** 登录着才有「退出登录」；缺省 = 不给。 */
  signedIn?: boolean
  /** 首页那几个工具，按首页卡片的顺序；缺省 = 没有「工具」组。只在输了字时列。 */
  tools?: readonly CommandTool[]
}

/** 结果按这个次序分组显示，回车打开的是排在最前面的那一项。 */
export const commandGroupLabels: Record<CommandGroup, string> = {
  page: '页面',
  tool: '工具',
  action: '操作',
  account: '个人中心',
  settings: '设置',
  tutorial: '教程',
}
// 「操作」排在页面后面：搜「检查」先给检查页，不先给「开始检查」；什么都没输入时「操作」排最上面。
// 「工具」紧跟页面：搜「Codex」先给打开它，再给别的。
const commandGroupOrder: readonly CommandGroup[] = ['page', 'tool', 'action', 'account', 'settings', 'tutorial']
// 教程是全文搜的，常见词会命中一大串；列表只留最相关的几篇，其余到教程页里搜。
export const maximumTutorialResults = 5

interface Entry {
  result: CommandResult
  label: string
  keywords: readonly string[]
  /** 全文，只有教程有。 */
  body?: string
}

// 分数越小越靠前；null = 没命中。名字完全一样 < 名字开头 < 名字里有 < 常用说法里有 < 正文里有。
function score(entry: Entry, words: readonly string[]) {
  const label = entry.label.toLocaleLowerCase()
  const keywords = entry.keywords.map(word => word.toLocaleLowerCase())
  let worst = 0
  for (const word of words) {
    let best: number | null = null
    if (label === word) best = 0
    else if (label.startsWith(word)) best = 1
    else if (label.includes(word)) best = 2
    else if (keywords.some(keyword => keyword === word)) best = 3
    else if (keywords.some(keyword => keyword.includes(word))) best = 4
    else if (entry.body?.includes(word)) best = 5
    if (best === null) return null
    worst = Math.max(worst, best)
  }
  return worst
}

// 加速、备份、更新并进了设置：不再单独出页面结果，搜到的是设置里那一行（「网络加速」那张卡、「备份迁移 › 工具配置备份」）。
// 「安装卸载」页拆掉了（第 10 批）：搜「安装」「卸载」给首页，搜 Node.js、Python 给检查页。
// 画布、视频剪辑并进了「创作」（融合第 1 步）：搜它们的老名字给「创作」；搜「画布」另有一条「打开画布窗口」（actionEntries）。
// 精选、外接工具、插件并进了「插件」页（0.2.25）：不再单独出结果，说法挪进了「插件」；「技能」照旧一条，点了落到「插件」页的「技能」那一栏。
function pageEntries(options: CommandSearchOptions): Entry[] {
  return pageRegistry.flatMap(page => page.id === 'acceleration' || page.id === 'backups' || page.id === 'updates' || page.id === 'maintenance' || page.id === 'featured' || page.id === 'mcp' || page.id === 'plugins' || page.id === 'canvas' || page.id === 'video' || !(options.pageVisible?.(page.id) ?? true) ? []
    : [{ result: { key: `page:${page.id}`, group: 'page', label: page.label, page: page.id }, label: page.label, keywords: [page.id, ...pageSearchKeywords[page.id]] }])
}

function actionEntry(key: string, label: string, target: Pick<CommandResult, 'page' | 'section' | 'action'>, keywords: readonly string[]): Entry {
  return { result: { key: `action:${key}`, group: 'action', label, ...target }, label, keywords }
}

// 常用的几件事，不用先进页面再找按钮。
function actionEntries(options: CommandSearchOptions): Entry[] {
  const tabVisible = (tab: string) => options.accountTabVisible?.(tab) ?? true
  return [
    ...(tabVisible('recharge') ? [actionEntry('recharge', '充值', { page: 'account', section: 'recharge' }, ['余额', '买', '续费', '付款', '支付'])] : []),
    ...(tabVisible('usage') ? [actionEntry('usage', '查看用量账单', { page: 'account', section: 'usage' }, ['用量', '账单', '花了多少', '消耗', '统计'])] : []),
    actionEntry('check', '开始检查', { page: 'health', action: 'check' }, ['检测', '诊断', '体检', '环境']),
    ...(options.theme === 'dark' ? [actionEntry('theme', '切换到浅色', { page: 'settings', action: 'theme' }, ['浅色', '亮色', '白色', '主题', '外观', '深浅色', '晨曦金浅色'])] : []),
    ...(options.theme === 'light' ? [actionEntry('theme', '切换到深色', { page: 'settings', action: 'theme' }, ['深色', '暗色', '黑色', '主题', '外观', '深浅色', '黑金深色'])] : []),
    actionEntry('help', '帮助与客服', { page: 'feedback', action: 'help' }, ['客服', '帮助', '联系', '二维码', '人工']),
    actionEntry('log', '运行日志', { page: 'feedback', section: 'log' }, ['日志', '报错', '错误记录', '出错记录', '安装日志', '安装记录']),
    // 侧栏的「画布 ↗」并进「创作」以后，从这里还是一步就开画布窗口（落在它的项目中心）。
    ...((options.pageVisible?.('canvas') ?? true) ? [actionEntry('open-canvas', '打开画布窗口', { page: 'canvas' }, ['画布', '无限画布', '创作工坊', '工作流', '节点', '项目中心'])] : []),
    // 参数按对话保存：落到聊天页当前那段对话，打开它的参数对话框。
    // 聊天顶上的「看做过的图」挪成了「创作」左下角的「作品库」（融合第 3 步），从这里也找得到。
    ...((options.pageVisible?.('chat') ?? true) ? [actionEntry('create-library', '作品库', { page: 'chat', section: createLibrarySection }, ['作品', '素材', '素材库', '做过的图', '图片', '视频', '成片', '片段'])] : []),
    ...((options.pageVisible?.('chat') ?? true) ? [actionEntry('chat-parameters', '聊天参数设置', { page: 'chat', section: chatParametersSection }, ['参数', '系统提示词', '提示词', '随机度', '温度', '最大输出', 'token', '随机种子'])] : []),
  ]
}

// 工具挪进首页卡片以后，不用先回首页再找那张卡：装了的直接打开、配置，没装的直接装。
function toolEntries(options: CommandSearchOptions): Entry[] {
  return (options.tools ?? []).flatMap(tool => {
    const entry = (action: CommandAction, label: string): Entry => ({ result: { key: `tool:${action}:${tool.id}`, group: 'tool', label, page: 'home', action, tool: tool.id }, label, keywords: [tool.id, tool.name] })
    if (tool.setup === 'scan' || (!tool.installed && tool.id === 'workbuddy')) return [entry('scanTool', `重新检测 ${tool.name}`)]
    if (!tool.installed) {
      if (tool.setup === 'unavailable') return []
      if (tool.setup === 'guide') return [entry('manualTool', `${tool.name} 安装指南`)]
      if (tool.setup === 'download') return [entry('manualTool', `前往官网下载 ${tool.name}`)]
    }
    return tool.installed
      ? [entry('openTool', `打开 ${tool.name}`), ...(tool.configurable === false ? [] : [entry('configureTool', `${tool.name} 配置`)])]
      : [entry('installTool', `安装 ${tool.name}`)]
  })
}

// 页签之外，页签里的几处落点也各占一条（「我的订单」「修改密码」「切换账号」……）：点了打开那个页签、
// 翻到那一节。要看账号能力的落点（gated）跟页签一样按 accountTabVisible 收；其余哪种账号都有。
function accountEntries(options: CommandSearchOptions): Entry[] {
  const tabs: Entry[] = accountTabs.filter(tab => options.accountTabVisible?.(tab.value) ?? true)
    .map(tab => ({ result: { key: `account:${tab.value}`, group: 'account', label: tab.label, page: 'account', section: tab.value }, label: tab.label, keywords: tab.keywords }))
  const sections: Entry[] = accountSections.filter(section => !('gated' in section) || (options.accountTabVisible?.(section.value) ?? true))
    .map(section => ({ result: { key: `account:${section.value}`, group: 'account', label: section.label, page: 'account', section: section.value }, label: section.label, keywords: section.keywords }))
  const logout: Entry[] = options.signedIn ? [{ result: { key: 'account:logout', group: 'account', label: '退出登录', page: 'account', action: 'logout' }, label: '退出登录', keywords: ['登出', '注销', '退出账号'] }] : []
  return [...tabs, ...sections, ...logout]
}

// 设置里每一行单独一条，写成「版本更新 › 自动更新」，点了翻到那一行；只按行名和常用说法算分，
// 组名不算，免得搜「更新」把这一组十来行全拉出来。组本身也还是一条，排在它的行前面。
// 一行跟它的组同名时（「网络加速」组最上面那张「网络加速」卡）只留这一行、名字写一遍：以前搜「加速」
// 出来「网络加速」「网络加速 › 网络加速」两条，落的是同一处（#1362 第 2 条）。这一行看不到（Linux 没有加速）时组照旧一条。
function settingsEntries(options: CommandSearchOptions): Entry[] {
  const visible = settingsItems.filter(item => options.settingsItemVisible?.(item) ?? true)
  const groupLabel = (item: SettingsItem) => settingsGroups.find(group => group.value === item.group)?.label ?? ''
  const named = new Set(visible.filter(item => item.label === groupLabel(item)).map(item => item.group))
  const groups: Entry[] = settingsGroups.filter(group => !named.has(group.value))
    .map(group => ({ result: { key: `settings:${group.value}`, group: 'settings', label: group.label, page: 'settings', section: group.value }, label: group.label, keywords: group.keywords }))
  const items: Entry[] = visible.map(item => {
    const label = item.label === groupLabel(item) ? item.label : `${groupLabel(item)} › ${item.label}`
    return { result: { key: `settings-item:${item.id}`, group: 'settings', label, page: 'settings', section: item.id }, label: item.label, keywords: item.keywords }
  })
  return [...groups, ...items]
}

function tutorialEntries(topics: readonly TutorialTopic[]): Entry[] {
  return topics.map(topic => ({ result: { key: `tutorial:${topic.id}`, group: 'tutorial', label: topic.title, page: 'tutorial', section: topic.id }, label: topic.title, keywords: topic.keywords, body: tutorialSearchText(topic) }))
}

/**
 * 顶部搜索的结果：页面、工具、操作、个人中心、设置（分组和每一行）、教程主题六组，组内按命中程度排。
 * 什么都没输入时先列操作、再列页面。由调用方传入本站、当前系统的教程，正文还没载入时先搜其余五组。
 */
export function searchCommands(query: string, options: CommandSearchOptions = {}, topics: readonly TutorialTopic[] = []): CommandResult[] {
  const words = searchWords(query)
  if (!words.length) return [...actionEntries(options), ...pageEntries(options)].map(entry => entry.result)
  const entries = [...pageEntries(options), ...toolEntries(options), ...actionEntries(options), ...accountEntries(options), ...settingsEntries(options), ...tutorialEntries(topics)]
  const hits = entries.flatMap((entry, index) => {
    const rank = score(entry, words)
    return rank === null ? [] : [{ entry, rank, index }]
  })
  return commandGroupOrder.flatMap(group => {
    // 「工具」组按首页卡片的次序排，不按命中程度：搜「Claude」时「Claude Code 配置」因为名字打头会排到
    // 「打开 Claude Code」前面，同一个工具的几条就被拆开了。
    const sorted = hits.filter(hit => hit.entry.result.group === group).sort((left, right) => (group === 'tool' ? 0 : left.rank - right.rank) || left.index - right.index)
    return (group === 'tutorial' ? sorted.slice(0, maximumTutorialResults) : sorted).map(hit => hit.entry.result)
  })
}
