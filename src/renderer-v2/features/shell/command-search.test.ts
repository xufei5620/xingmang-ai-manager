import { describe, expect, it } from 'vitest'
import { createPageAlias, extensionPageAlias, pageRegistry, retiredPageAlias, settingsPageAlias } from '../../registry/pages'
import { tutorialTopics, tutorialTopicsFor } from '../../registry/tutorials'
import { tutorialSearchText } from '../tutorial/tutorial-search'
import { chatParametersSection, createLibrarySection, maximumTutorialResults, searchCommands } from './command-search'

// 游戏加速、备份、更新并进了设置（v4 批09），「安装卸载」拆掉了（批10），画布、视频剪辑并进了「创作」（融合第 1 步）：
// 它们还在页面表里（老入口靠它换到新去处），但不再单独出页面结果。精选、外接工具、插件 0.2.25 合进「插件」页，同理；
// 「技能」照旧单独一条，落到「插件」页的技能那一栏。
const searchablePages = pageRegistry.filter((page) => settingsPageAlias(page.id) === null && retiredPageAlias(page.id) === null && createPageAlias(page.id) === null
  && (extensionPageAlias(page.id) === null || page.id === 'skills'))

describe('searchCommands', () => {
  it('reads a tutorial body only once across searches, including the tutorial page', () => {
    let reads = 0
    const first = tutorialTopics[0]
    const topic = { ...first, get steps() { reads++; return first.steps } }
    const topics = [topic]
    searchCommands('   ', {}, topics)
    expect(reads).toBe(0)
    for (const query of ['请勿合盖', '合上笔记本盖子']) {
      expect(searchCommands(query, {}, topics)[0]).toMatchObject({ group: 'tutorial', section: first.id })
    }
    expect(tutorialSearchText(topic)).toContain('请勿合盖')
    expect(reads).toBe(1)
  })

  it('keeps searches for the same chapter isolated across platforms and package sites', () => {
    for (const os of ['win', 'linux', 'mac'] as const) {
      for (const site of ['xm', 'api', 'xm'] as const) {
        const topics = tutorialTopicsFor(os, site)
        const findsStart = (query: string) => searchCommands(query, {}, topics).some((entry) => entry.key === 'tutorial:start')
        expect(findsStart('使用您的历史账号登录')).toBe(site === 'api')
        expect(findsStart('使用您的星芒账号登录')).toBe(site === 'xm')
        expect(findsStart('请勿合盖')).toBe(os !== 'linux')
      }
    }
  })

  it('lists the everyday actions, then every page, when nothing is typed', () => {
    const empty = searchCommands('   ')
    expect(empty.filter((item) => item.group === 'page').map((item) => item.page)).toEqual(searchablePages.map((page) => page.id))
    expect(empty.map((item) => item.group)).toEqual([...empty.filter((item) => item.group === 'action').map(() => 'action'), ...searchablePages.map(() => 'page')])
    expect(searchCommands('').filter((item) => item.group === 'page').every((item) => item.section === undefined)).toBe(true)
    expect(searchCommands('').filter((item) => item.group === 'action').map((item) => item.label)).toEqual(['充值', '查看用量账单', '开始检查', '帮助与客服', '运行日志', '打开画布窗口', '作品库', '聊天参数设置'])
  })

  it('offers switching to the other theme only, and sign-out only while signed in', () => {
    expect(searchCommands('', { theme: 'dark' }).find((item) => item.action === 'theme')?.label).toBe('切换到浅色')
    expect(searchCommands('', { theme: 'light' }).find((item) => item.action === 'theme')?.label).toBe('切换到深色')
    expect(searchCommands('主题', { theme: 'dark' }).filter((item) => item.group === 'action').map((item) => item.label)).toEqual(['切换到浅色'])
    expect(searchCommands('退出').some((item) => item.key === 'account:logout')).toBe(false)
    expect(searchCommands('退出', { signedIn: true })[0]).toEqual({ key: 'account:logout', group: 'account', label: '退出登录', page: 'account', action: 'logout' })
  })

  it('runs the check and opens help from the action group', () => {
    expect(searchCommands('开始检查')[0]).toMatchObject({ group: 'action', page: 'health', action: 'check' })
    expect(searchCommands('客服').find((item) => item.group === 'action')).toMatchObject({ label: '帮助与客服', action: 'help' })
    expect(searchCommands('账单')[0]).toMatchObject({ group: 'action', page: 'account', section: 'usage' })
    // 运行日志是「反馈与客服」的一个页签：这一条直接落到那个页签。
    expect(searchCommands('运行日志').find((item) => item.group === 'action')).toEqual({ key: 'action:log', group: 'action', label: '运行日志', page: 'feedback', section: 'log' })
  })

  // 「安装卸载」页拆掉以后安装过程记在运行日志里（#1104 第 13 条）：客户按老习惯搜「安装记录」也要找到它。
  it('finds the run log by the words customers use for install records', () => {
    const hits = searchCommands('安装记录')
    expect(hits.find((item) => item.group === 'page')).toMatchObject({ page: 'feedback' })
    expect(hits.find((item) => item.group === 'action')).toMatchObject({ key: 'action:log', page: 'feedback', section: 'log' })
  })

  // v4 的两套配色叫「黑金深色」「晨曦金浅色」（#1104 第 13 条）：按配色名搜到主题那一行，和切到另一种的那一条。
  it('finds the theme by the names of the two color schemes', () => {
    for (const word of ['黑金', '晨曦', '晨曦金']) expect(searchCommands(word).some((item) => item.key === 'settings-item:theme'), word).toBe(true)
    expect(searchCommands('黑金', { theme: 'light' }).find((item) => item.group === 'action')).toMatchObject({ label: '切换到深色', action: 'theme' })
    expect(searchCommands('晨曦', { theme: 'dark' }).find((item) => item.group === 'action')).toMatchObject({ label: '切换到浅色', action: 'theme' })
    // 已经是黑金深色时，搜「黑金」不给「切换到浅色」。
    expect(searchCommands('黑金', { theme: 'dark' }).some((item) => item.action === 'theme')).toBe(false)
  })

  it('leaves out the top-up and usage actions when the account cannot open those tabs', () => {
    const labels = searchCommands('', { accountTabVisible: (tab) => tab !== 'recharge' && tab !== 'usage' }).filter((item) => item.group === 'action').map((item) => item.label)
    expect(labels).toEqual(['开始检查', '帮助与客服', '运行日志', '打开画布窗口', '作品库', '聊天参数设置'])
  })

  it('opens the chat parameters dialog from the action group, and leaves it out when chat is not on this computer', () => {
    for (const word of ['聊天参数设置', '系统提示词', '随机度', '温度']) {
      expect(searchCommands(word).find((item) => item.group === 'action')).toEqual({ key: 'action:chat-parameters', group: 'action', label: '聊天参数设置', page: 'chat', section: chatParametersSection })
    }
    expect(searchCommands('系统提示词', { pageVisible: (page) => page !== 'chat' }).some((item) => item.key === 'action:chat-parameters')).toBe(false)
  })

  it('still finds every page by its own name first', () => {
    for (const page of searchablePages) expect(searchCommands(page.label)[0]).toMatchObject({ group: 'page', page: page.id })
  })

  // 融合第 1 步（yoyo 回「融合改」）：侧栏的「聊天」「画布」「视频剪辑」并成「创作」，搜老名字和老说法都到「创作」。
  it('finds the create page by the old names of chat, canvas and the video studio', () => {
    for (const word of ['创作', '聊天', '画布', '视频剪辑', '生图', '剪辑', '分镜', '对话', '工作流']) {
      expect(searchCommands(word).find((item) => item.group === 'page'), word).toEqual({ key: 'page:chat', group: 'page', label: '创作', page: 'chat' })
    }
    // 两个老页面不再单独出结果。
    for (const word of ['画布', '视频剪辑', '']) expect(searchCommands(word).some((item) => item.group === 'page' && (item.page === 'canvas' || item.page === 'video')), word).toBe(false)
  })

  // 融合第 3 步：聊天顶上的「看做过的图」挪成了「创作」左下角的「作品库」，搜它、搜老说法都落在那里。
  it('finds the library on the create page by its name and by what the old button was called', () => {
    for (const word of ['作品库', '作品', '素材库', '做过的图', '成片']) {
      expect(searchCommands(word).find((item) => item.key === 'action:create-library'), word).toEqual({ key: 'action:create-library', group: 'action', label: '作品库', page: 'chat', section: createLibrarySection })
    }
    expect(searchCommands('作品库', { pageVisible: (page) => page !== 'chat' }).some((item) => item.key === 'action:create-library')).toBe(false)
  })

  // 侧栏原来点一下就开画布窗口；并进「创作」以后，搜「画布」多一条「打开画布窗口」，选它还是一步。
  it('offers opening the canvas window straight from a search for the canvas', () => {
    const hits = searchCommands('画布')
    expect(hits.filter((item) => item.group === 'page' || item.group === 'action')).toEqual([
      { key: 'page:chat', group: 'page', label: '创作', page: 'chat' },
      { key: 'action:open-canvas', group: 'action', label: '打开画布窗口', page: 'canvas' },
    ])
    expect(searchCommands('工作流').some((item) => item.key === 'action:open-canvas')).toBe(true)
    // 卡片和窗口都叫「创作工坊」，搜旧名「无限画布」也还找得到（复查 J-3）。
    expect(searchCommands('创作工坊').some((item) => item.key === 'action:open-canvas')).toBe(true)
    expect(searchCommands('无限画布').some((item) => item.key === 'action:open-canvas')).toBe(true)
    expect(searchCommands('画布', { pageVisible: (page) => page !== 'canvas' }).some((item) => item.key === 'action:open-canvas')).toBe(false)
  })

  // 扩展合并方案第二版：老页面名和它们的说法都落到「插件」这一页，「技能」单独一条。
  it('finds the plugins page by the names of the four pages merged into it', () => {
    for (const word of ['精选', '外接工具', 'MCP', '插件', '插件市场', '自定义连接']) expect(searchCommands(word).find((item) => item.group === 'page'), word).toMatchObject({ page: 'extensions' })
    expect(searchCommands('技能').find((item) => item.group === 'page')).toMatchObject({ page: 'skills', label: '技能' })
    for (const page of ['featured', 'mcp', 'plugins']) expect(searchCommands('').some((item) => item.group === 'page' && item.page === page), page).toBe(false)
  })

  it('finds the cards that moved into settings by their old page names', () => {
    expect(searchCommands('备份').find((item) => item.group === 'settings')).toMatchObject({ page: 'settings' })
    expect(searchCommands('备份').some((item) => item.section === 'backups')).toBe(true)
    expect(searchCommands('更新').some((item) => item.section === 'version')).toBe(true)
    for (const word of ['网络加速', '备份', '更新']) expect(searchCommands(word).some((item) => item.group === 'page' && settingsPageAlias(item.page) !== null), word).toBe(false)
  })

  // 手机遥控 0.2.25 从设置 › 工具管理挪到左侧栏单独一页：老说法搜到的是这一页，设置里不再有那一行。
  it('finds the phone remote page by the words the old settings card answered to', () => {
    for (const word of ['飞书', '微信', '遥控', '手机遥控', '手机遥控 Codex', 'ClawBot', '配对']) {
      expect(searchCommands(word)[0], word).toMatchObject({ group: 'page', page: 'remote', label: '遥控' })
      expect(searchCommands(word).some((item) => item.section === 'codex-remote'), word).toBe(false)
    }
  })

  // 网络加速 2026-10-30 下线（yoyo 回「下线改」）：那一组改叫「网络连接」，加速卡和「加速提醒」不在任何电脑上，
  // 搜「加速」「网络加速」都落不到它们身上。
  it('finds the network group by its new name and nothing of the retired acceleration', () => {
    const retired = { settingsItemVisible: (item: { when?: string }) => item.when !== 'acceleration' }
    expect(searchCommands('网络连接', retired).find((item) => item.group === 'settings')).toEqual({ key: 'settings:network', group: 'settings', label: '网络连接', page: 'settings', section: 'network' })
    // 别的行照旧写成「组名 › 行名」。
    expect(searchCommands('安全证书', retired).find((item) => item.group === 'settings')).toMatchObject({ label: '网络连接 › 安全证书', section: 'certificate' })
    for (const word of ['加速', '网络加速', '游戏']) {
      expect(searchCommands(word, retired).some((item) => item.page === 'acceleration' || item.section === 'acceleration' || item.section === 'notify-acceleration' || item.section === 'network'), word).toBe(false)
    }
  })

  it('finds the top-up tab of the account center by everyday words', () => {
    for (const word of ['充值', '余额', '续费', '买']) {
      expect(searchCommands(word).find((item) => item.group === 'account')).toMatchObject({ page: 'account', section: 'recharge' })
    }
    expect(searchCommands('充值')[0]).toMatchObject({ key: 'action:recharge', page: 'account', section: 'recharge' })
  })

  it('finds the key tab by Key, token and 令牌 in any letter case', () => {
    for (const word of ['密钥', 'key', 'KEY', '令牌']) expect(searchCommands(word)[0]).toMatchObject({ page: 'account', section: 'keys' })
  })

  it('finds settings groups and the new homes of the install page by their common names', () => {
    expect(searchCommands('开机')[0]).toMatchObject({ page: 'settings', section: 'launch-at-login' })
    expect(searchCommands('开机').some((item) => item.section === 'startup')).toBe(true)
    expect(searchCommands('通知')[0]).toMatchObject({ page: 'settings', section: 'notifications' })
    expect(searchCommands('隐私')[0]).toMatchObject({ page: 'settings', section: 'privacy' })
    // 「安装卸载」页拆掉了（批10）：装、卸工具在首页卡片上，运行环境在检查页那几行。
    expect(searchCommands('卸载')[0]).toMatchObject({ group: 'page', page: 'home' })
    expect(searchCommands('安装')[0]).toMatchObject({ group: 'page', page: 'home' })
    for (const word of ['Node.js', 'Python', 'Git', '运行环境']) expect(searchCommands(word)[0], word).toMatchObject({ group: 'page', page: 'health' })
    expect(searchCommands('').some((item) => item.page === 'maintenance')).toBe(false)
  })

  it('leaves out pages this computer does not have, such as game acceleration on Linux', () => {
    const pageVisible = (page: string) => page !== 'chat'
    expect(searchCommands('', { pageVisible }).filter((item) => item.group === 'page').map((item) => item.page)).toEqual(searchablePages.map((page) => page.id).filter((id) => id !== 'chat'))
    const linux = { settingsItemVisible: (item: { when?: string }) => item.when !== 'acceleration' }
    expect(searchCommands('加速', linux, tutorialTopicsFor('linux')).some((item) => item.page === 'acceleration' || item.section === 'acceleration')).toBe(false)
    expect(searchCommands('加速').find((item) => item.section === 'acceleration')).toMatchObject({ group: 'settings', page: 'settings' })
  })

  it('searches the Linux tutorials on Linux, so it never offers the desktop-app chapters there', () => {
    const linux = tutorialTopicsFor('linux')
    const hits = searchCommands('桌面端', {}, linux)
    for (const item of hits.filter((entry) => entry.group === 'tutorial')) expect(linux.some((topic) => topic.id === item.section)).toBe(true)
    expect(hits.some((item) => item.section === 'install' || item.section === 'launch')).toBe(false)
  })

  it('finds tutorial topics by the problem the customer describes', () => {
    const hits = searchCommands('打不开', {}, tutorialTopics)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((item) => item.group === 'tutorial' && item.page === 'tutorial')).toBe(true)
    for (const item of hits) expect(tutorialTopics.some((topic) => topic.id === item.section)).toBe(true)
  })

  it('groups results as pages, actions, account center, settings, then tutorials', () => {
    const order = ['page', 'action', 'account', 'settings', 'tutorial']
    for (const word of ['账号', '密码', '版本', '更新']) {
      const groups = searchCommands(word, {}, tutorialTopics).map((item) => order.indexOf(item.group))
      expect(groups).toEqual([...groups].sort((left, right) => left - right))
    }
  })

  it('keeps only the most relevant tutorials so common words do not flood the list', () => {
    expect(searchCommands('codex', {}, tutorialTopics).filter((item) => item.group === 'tutorial')).toHaveLength(maximumTutorialResults)
  })

  it('puts a tutorial whose title matches ahead of one that only mentions the word', () => {
    const tutorials = searchCommands('记录', {}, tutorialTopics).filter((item) => item.group === 'tutorial')
    expect(tutorials[0]).toMatchObject({ section: 'sessions' })
  })

  it('requires every typed word to match', () => {
    expect(searchCommands('充值 订阅')[0]).toMatchObject({ key: 'account:recharge' })
    expect(searchCommands('充值 zzzz-nothing')).toEqual([])
  })

  it('hides account tabs the current account cannot open', () => {
    const hits = searchCommands('充值', { accountTabVisible: (tab) => tab !== 'recharge' })
    expect(hits.some((item) => item.key === 'account:recharge')).toBe(false)
  })

  it('offers the account center switch button under the account center, whichever tabs the account has', () => {
    expect(searchCommands('切换账号').find((item) => item.group === 'account')).toEqual({
      key: 'account:switch-account', group: 'account', label: '切换账号', page: 'account', section: 'switch-account',
    })
    expect(searchCommands('换号', { accountTabVisible: () => false }).some((item) => item.key === 'account:switch-account')).toBe(true)
  })

  it('finds the parts that used to be tabs of their own, and the entries that moved, by their old names', () => {
    const landing = (query: string) => searchCommands(query).find((item) => item.group === 'account')
    expect(landing('我的订单')).toEqual({ key: 'account:orders', group: 'account', label: '我的订单', page: 'account', section: 'orders' })
    expect(landing('没到账')).toMatchObject({ section: 'orders' })
    expect(landing('生成任务')).toEqual({ key: 'account:tasks', group: 'account', label: '生成任务', page: 'account', section: 'tasks' })
    expect(landing('异步任务')).toMatchObject({ section: 'tasks' })
    expect(landing('登录设备')).toMatchObject({ section: 'devices' })
    expect(landing('下线')).toMatchObject({ section: 'devices' })
    expect(landing('记住密码')).toMatchObject({ section: 'remember-password' })
    expect(landing('编辑资料')).toMatchObject({ section: 'edit-profile' })
    expect(landing('调用明细')).toMatchObject({ section: 'usage' })
    expect(landing('用量看板')).toMatchObject({ section: 'usage' })
    expect(landing('账号安全')).toMatchObject({ section: 'security' })
  })

  it('finds the addresses for other apps by the words those apps use', () => {
    const landing = (query: string) => searchCommands(query).find((item) => item.group === 'account')
    expect(landing('接口地址')).toEqual({ key: 'account:other-apps', group: 'account', label: '在其他软件中使用', page: 'account', section: 'other-apps' })
    expect(landing('Cherry Studio')).toMatchObject({ section: 'other-apps' })
    expect(landing('沉浸式翻译')).toMatchObject({ section: 'other-apps' })
    expect(landing('base url')).toMatchObject({ section: 'other-apps' })
    const noKeys = { accountTabVisible: (tab: string) => !['keys', 'other-apps'].includes(tab) }
    expect(searchCommands('接口地址', noKeys).some((item) => item.section === 'other-apps')).toBe(false)
  })

  it('finds the price table of the usage page by what customers call prices', () => {
    const landing = (query: string) => searchCommands(query).find((item) => item.group === 'account')
    expect(landing('价格表')).toEqual({ key: 'account:prices', group: 'account', label: '价格表', page: 'account', section: 'prices' })
    expect(landing('哪个贵')).toMatchObject({ section: 'prices' })
    expect(searchCommands('价格表', { accountTabVisible: (tab: string) => tab !== 'prices' }).some((item) => item.section === 'prices')).toBe(false)
  })

  it('leaves out the moved parts the current account cannot use', () => {
    const historical = { accountTabVisible: (tab: string) => !['tasks', 'devices'].includes(tab) }
    expect(searchCommands('生成任务', historical).some((item) => item.section === 'tasks')).toBe(false)
    expect(searchCommands('登录设备', historical).some((item) => item.section === 'devices')).toBe(false)
    expect(searchCommands('修改密码', { accountTabVisible: () => false }).some((item) => item.section === 'change-password')).toBe(true)
  })

  it('returns nothing for text no page, setting or tutorial mentions', () => {
    expect(searchCommands('qqqqzzzz', {}, tutorialTopics)).toEqual([])
  })
})

describe('searchCommands for single settings', () => {
  function settingsHits(query: string, options: Parameters<typeof searchCommands>[1] = {}) {
    return searchCommands(query, options).filter((item) => item.group === 'settings')
  }

  it('offers each setting on its own, labelled with its group, and opens that row', () => {
    expect(settingsHits('自动更新')[0]).toEqual({ key: 'settings-item:auto-update', group: 'settings', label: '版本更新 › 自动下载更新', page: 'settings', section: 'auto-update' })
    // 「发测试通知」并进了桌面通知那一行，搜「测试通知」落到那一行。
    expect(settingsHits('测试通知')[0]).toMatchObject({ label: '消息通知 › 桌面通知', section: 'desktop-notifications' })
  })

  it('still offers the group itself next to its rows', () => {
    const hits = settingsHits('通知')
    expect(hits[0]).toMatchObject({ key: 'settings:notifications', section: 'notifications' })
    expect(hits.some((item) => item.section === 'desktop-notifications')).toBe(true)
  })

  it('finds settings by the everyday words customers type', () => {
    const cases: Array<[string, string]> = [
      ['深色', 'theme'], ['太小', 'ui-scale'], ['看不清', 'large-text'], ['黑屏', 'hardware-acceleration'], ['自启', 'launch-at-login'],
      ['最小化', 'close-behavior'], ['项目文件夹', 'workspace'], ['推荐版本', 'latest-cli'], ['下载慢', 'mirror'], ['梯子', 'proxy'],
      ['公司电脑', 'certificate'], ['收不到通知', 'desktop-notifications'], ['网络连接', 'proxy'], ['重置', 'restore-appearance'],
      ['换电脑', 'transfer'], ['日志', 'logs'], ['版本号', 'version'], ['检查更新', 'update-check'], ['键盘', 'shortcuts'],
      ['从头', 'guide'], ['删除软件', 'uninstall'],
    ]
    for (const [word, section] of cases) expect(settingsHits(word).some((item) => item.section === section), word).toBe(true)
  })

  it('matches a row by its own name and words, not by the name of its group', () => {
    expect(settingsHits('版本更新').map((item) => item.section)).toEqual(['about'])
  })

  // 设置里的「账号」组拆掉了：切换账号、退出登录只在个人中心那边搜得到，不再有设置里的那一条。
  it('finds switching and signing out in the account center only', () => {
    expect(settingsHits('换号')).toEqual([])
    expect(settingsHits('注销', { signedIn: true })).toEqual([])
    expect(searchCommands('换号').find((item) => item.group === 'account')).toMatchObject({ section: 'switch-account' })
    expect(searchCommands('注销', { signedIn: true })[0]).toMatchObject({ key: 'account:logout', action: 'logout' })
  })

  it('leaves out rows this computer or this login does not have', () => {
    const windows = { settingsItemVisible: (item: { when?: string }) => item.when !== 'mac' && item.when !== 'autoUpdate' && item.when !== 'acceleration' }
    expect(settingsHits('卸载星芒', windows).map((item) => item.section)).toEqual(['uninstall'])
    expect(settingsHits('自动更新', windows).some((item) => item.section === 'auto-update')).toBe(false)
    expect(settingsHits('加速提醒', windows).some((item) => item.section === 'notify-acceleration')).toBe(false)
    expect(settingsHits('卸载星芒').map((item) => item.section)).toEqual(['uninstall-app', 'uninstall'])
  })

  it('finds the pages and account tabs behind the words that used to find nothing', () => {
    expect(searchCommands('配置')[0]).toMatchObject({ group: 'page', page: 'home' })
    expect(searchCommands('换模型')[0]).toMatchObject({ group: 'page', page: 'home' })
    expect(searchCommands('检查更新')[0]).toMatchObject({ group: 'settings', page: 'settings', section: 'version' })
    expect(searchCommands('修改密码').find((item) => item.group === 'account')).toMatchObject({ section: 'change-password' })
    for (const word of ['扣费偏好', '先扣', '兑换码', '充值码']) expect(searchCommands(word).find((item) => item.group === 'account'), word).toMatchObject({ section: 'recharge' })
    for (const word of ['限额', '额度上限']) expect(searchCommands(word).find((item) => item.group === 'account'), word).toMatchObject({ section: 'keys' })
    expect(searchCommands('换账号').some((item) => item.section === 'switch-account')).toBe(true)
  })

  describe('the tool group', () => {
    const tools = [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'claudeDesktop', name: 'Claude Desktop', installed: false },
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'workbuddy', name: 'WorkBuddy', installed: false },
    ]

    it('offers opening and configuring an installed tool, and installing a missing one', () => {
      const claude = searchCommands('Claude', { tools }).filter((item) => item.group === 'tool')
      expect(claude.map((item) => item.label)).toEqual(['打开 Claude Code', 'Claude Code 配置', '安装 Claude Desktop'])
      expect(claude.map((item) => item.action)).toEqual(['openTool', 'configureTool', 'installTool'])
      expect(claude.map((item) => item.tool)).toEqual(['claude', 'claude', 'claudeDesktop'])
      expect(claude.every((item) => item.page === 'home')).toBe(true)
      expect(new Set(searchCommands('a', { tools }).map((item) => item.key)).size).toBe(searchCommands('a', { tools }).length)
    })

    it('finds a tool by its id and in any letter case', () => {
      expect(searchCommands('workbuddy', { tools }).find((item) => item.group === 'tool')).toMatchObject({ label: '安装 WorkBuddy', action: 'installTool', tool: 'workbuddy' })
      expect(searchCommands('CODEX', { tools }).filter((item) => item.group === 'tool').map((item) => item.label)).toEqual(['打开 Codex CLI', 'Codex CLI 配置'])
    })

    it('puts the tool group right after the pages', () => {
      const groups = searchCommands('Codex', { tools }).map((item) => item.group)
      const firstTool = groups.indexOf('tool')
      expect(firstTool).toBeGreaterThan(-1)
      expect(groups.slice(0, firstTool).every((group) => group === 'page')).toBe(true)
    })

    it('stays out of the list until something is typed, and out entirely without tools', () => {
      expect(searchCommands('', { tools }).some((item) => item.group === 'tool')).toBe(false)
      expect(searchCommands('Claude').some((item) => item.group === 'tool')).toBe(false)
    })
  })
})
