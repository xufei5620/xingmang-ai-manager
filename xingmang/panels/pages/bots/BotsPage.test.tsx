import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CompanionDetail, CompanionTidyPlan } from '../../../core/companion-contract'
import { botsNow, emptyOverview, newsBot, newsSetupBot, overview, salesAskingBot, salesDoneBot, salesNewFilesBot, salesRunningBot, tidyBot, tidyListingBot, tidyMovingBot, tidySetupBot } from '../../fixtures/bots'
import { botsScenarios, extraBotsScenarios } from '../../fixtures/bots-scenarios'
import { BotsPage } from './BotsPage'
import type { BotsActions, BotsPageProps } from './types'

const back = { label: '应用中心', onBack: () => undefined }
const actions = new Proxy({}, { get: () => () => undefined }) as BotsActions

function render(name: string): string {
  const scenario = botsScenarios[name] ?? extraBotsScenarios[name]
  if (!scenario) throw new Error(`no scenario ${name}`)
  return renderToStaticMarkup(<BotsPage view={scenario.view} overview={scenario.overview} mail={scenario.mail} now={botsNow} back={back} actions={actions} />)
}

function renderBot(bot: CompanionDetail, list = overview): string {
  return renderToStaticMarkup(<BotsPage view={{ page: 'detail', bot }} overview={list} mail={null} now={botsNow} back={back} actions={actions} />)
}

function readSwitch(html: string, label: string): string {
  return html.match(new RegExp(`<button[^>]*role="switch"[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? ''
}

function readButton(html: string, label: string): string {
  return html.match(new RegExp(`<button(?:(?!<button).)*?>${label}</button>`))?.[0] ?? ''
}

describe('BotsPage', () => {
  it('offers a persistent save instead of any run button for a reply held in memory', () => {
    for (const bot of [newsSetupBot, tidySetupBot, salesDoneBot]) {
      const html = renderBot({
        ...bot, state: 'save-pending', waiting: { id: 'save-1', since: null }, needsCustomer: true,
        attentionText: '空间不够，回答还没存下，清出空间后点「重新保存」',
      })
      expect(html).toContain('空间不够')
      expect(html).toContain('不会再次扣费')
      expect(readButton(html, '重新保存')).not.toBe('')
      expect(html).not.toMatch(/立即运行|生成首份资讯/)
    }
  })

  it('reports unreadable and newer bot files even if no companion can be listed', () => {
    for (const list of [emptyOverview, overview]) {
      const html = renderToStaticMarkup(<BotsPage view={{ page: 'overview' }} overview={{ ...list, unreadable: 2, newerVersion: 1 }} mail={null} now={botsNow} back={back} actions={actions} />)
      expect(html).toContain('2 份 Bot 存档无法读取')
      expect(html).toContain('1 份 Bot 存档来自更高版本')
      expect(html).toContain('更新星芒')
      expect(html).toContain('原文件已保留')
      expect(html).not.toContain('选择文件夹')
    }
  })

  it('offers to save the existing spreadsheet instead of starting another run', () => {
    const result = salesDoneBot.result
    if (result?.kind !== 'custom') throw new Error('Expected a custom bot')
    const html = renderBot({
      ...salesDoneBot, nextRunAt: null, stopDetail: '文件未保存：磁盘空间不足',
      result: { ...result, outputFiles: result.outputFiles.map((file) => ({ ...file, unsaved: true })) },
    })
    expect(html).toContain('磁盘空间不足')
    expect(html).toContain('保存并打开表格')
    expect(html).not.toContain('立即运行')
  })

  it('keeps the existing pending tag and marks just the bot with a missing memory from another page', () => {
    const props = { view: { page: 'detail' as const, bot: newsBot }, overview, mail: null, now: botsNow, back, actions, memoryRetryIds: new Set(['sales']) }
    const html = renderToStaticMarkup(<BotsPage {...props} />)
    const entries = html.match(/<button[^>]*bots-entry[^>]*>.*?<\/button>/g) ?? []
    expect(entries.filter((entry) => entry.includes('记忆未恢复'))).toHaveLength(1)
    const sales = entries.find((entry) => entry.includes('销售对账'))
    expect(sales).toContain('记忆未恢复')
    expect(sales).toContain('待回答')
  })

  it('renders every state', () => {
    for (const name of [...Object.keys(botsScenarios), ...Object.keys(extraBotsScenarios)]) expect(render(name)).toContain('全部 Bot')
  })

  it('cannot start a trial before the folder is allowed', () => {
    expect(readButton(render('应用7_Bot_新建2配置'), '试运行')).toContain('disabled')
    expect(readButton(render('应用7_Bot_新建2授权文件'), '试运行')).not.toContain('disabled')
  })

  it('tells the customer what tidying sends before a folder is chosen', () => {
    const html = render('应用7_Bot_整理1选择文件夹')
    for (const text of ['编号、文件名、大小、修改日期', '设置的记忆', '发送给 DeepSeek', '不发送文件内容或完整路径', '确认前不会移动文件', '会产生费用']) expect(html).toContain(text)
    expect(html).not.toContain('选择后，文件名')
  })

  it('explains the schedule and cost without enabling or adding an unfinished preset', () => {
    for (const [bot, time] of [[newsSetupBot, '每天 8:00'], [tidySetupBot, '每周四 9:00']] as const) {
      const html = renderBot(bot, { ...emptyOverview, runsWithoutOpening: false })
      for (const text of ['全部 Bot', '稍后设置', '默认关闭', '从明天起', time, '不补跑', '会产生费用']) expect(html).toContain(text)
      expect(html).not.toContain('我的 Bot')
      expect(html).not.toContain('删除 Bot')
      expect(readSwitch(html, '自动运行')).toContain('aria-checked="false"')
      expect(readSwitch(html, '自动运行')).toContain('disabled')
      expect(readSwitch(html, '开机自动启动')).toContain('aria-checked="false"')
      expect(readSwitch(html, '开机自动启动')).not.toContain('disabled')
    }
  })

  it('keeps the topics and only one first edition button when the last source is saved', () => {
    const html = renderBot({ ...newsSetupBot, state: 'idle', scheduleEnabled: false, nextRunAt: null })
    expect(html).toContain('添加主题')
    expect(html).toContain('添加网站')
    expect(html.match(/生成首份资讯<\/button>/g)).toHaveLength(1)
    expect(readButton(html, '生成首份资讯')).not.toContain('disabled')
    expect(html).not.toContain('立即运行')
    expect(readSwitch(html, '自动运行')).toContain('aria-checked="false"')
    expect(readSwitch(html, '自动运行')).not.toContain('disabled')
    expect(html).toContain('删除 Bot')
    expect(readButton(renderBot(newsSetupBot), '生成首份资讯')).toContain('disabled')
    expect(renderBot(newsBot).match(/立即运行<\/button>/g)).toHaveLength(1)
    expect(renderBot(newsBot)).not.toContain('生成首份资讯')
  })

  it('explains why an unconfirmed old schedule is off and how to turn it on', () => {
    const bot = { ...newsBot, scheduleEnabled: false, nextRunAt: null, scheduleNeedsConfirmation: true }
    const html = renderBot(bot)
    expect(html).toContain('无法确认旧版的自动运行设置')
    expect(html).toContain('请手动开启')
    expect(readButton(html, '保持关闭')).not.toBe('')
    expect(readSwitch(html, '自动运行')).toContain('aria-checked="false"')
    expect(readSwitch(html, '自动运行')).not.toContain('disabled')
    expect(renderBot({ ...bot, scheduleEnabled: true })).not.toContain('无法确认旧版')
  })

  it('uses the saved next run instead of guessing from the frequency or startup setting', () => {
    const bot = { ...newsBot, schedule: { frequency: 'monthly', day: 31, time: '07:30' }, scheduleEnabled: true, nextRunAt: '2027-02-28T07:30:00' } as const
    const html = renderBot(bot, { ...overview, runsWithoutOpening: false })
    expect(html).toContain('每月 31 日 7:30')
    expect(html).toContain('2 月 28 日 7:30')
    expect(readSwitch(html, '自动运行')).toContain('aria-checked="true"')
    expect(readSwitch(html, '自动运行')).not.toContain('disabled')
    expect(readSwitch(html, '开机自动启动')).toContain('aria-checked="false"')
    expect(renderBot({ ...bot, scheduleEnabled: false })).not.toContain('2 月 28 日 7:30')
    expect(renderBot({ ...bot, state: 'paused', nextRunAt: null })).not.toContain('2 月 28 日 7:30')
    expect(readSwitch(renderBot(newsBot), '自动运行')).toContain('aria-checked="true"')
    expect(readSwitch(renderBot(salesDoneBot), '自动运行')).toBe('')
    expect(renderBot(salesDoneBot, emptyOverview)).toContain('删除 Bot')
    expect(renderBot(salesDoneBot, emptyOverview)).not.toContain('稍后设置')
  })

  it('shows the selected folder, count, privacy notice and shortcuts before the first paid run', () => {
    const bot = { ...tidySetupBot, state: 'idle', folder: { folderId: 'pictures', displayName: '旧照片', allowed: true }, tidyFileCount: 17, scheduleEnabled: false, nextRunAt: null } as const
    const html = renderBot(bot)
    for (const text of ['旧照片', '可整理 17 个文件', '编号、文件名、大小、修改日期', '设置的记忆', '发送给 DeepSeek', '不发送文件内容或完整路径', '确认前不会移动文件', '会产生费用']) expect(html).toContain(text)
    for (const label of ['下载', '桌面', '选择其他文件夹']) expect(html).toContain(`<b>${label}</b>`)
    expect(html.match(/立即运行<\/button>/g)).toHaveLength(1)
    expect(html.indexOf('会产生费用')).toBeLessThan(html.indexOf('立即运行'))
    expect(html.indexOf('设置的记忆')).toBeLessThan(html.indexOf('立即运行'))
    expect(readSwitch(html, '自动运行')).toContain('aria-checked="false"')
    expect(readSwitch(html, '自动运行')).not.toContain('disabled')
    const running = renderBot({ ...bot, scheduleEnabled: true, nextRunAt: '2026-12-31T09:00:00' })
    expect(readSwitch(running, '自动运行')).toContain('aria-checked="true"')
    expect(running).toContain('下次运行 12 月 31 日 9:00')
    expect(renderBot({ ...bot, tidyFileCount: 0 })).toContain('这个文件夹里没有可整理的文件，请选择其他文件夹')
    expect(renderBot({ ...bot, tidyFileCount: 0, tidyRecentCount: 6 })).toContain('有 6 个文件刚改动过，请 10 分钟后再来整理')
    expect(renderBot({ ...bot, tidyFileCount: 0, tidyRecentCount: 6 })).not.toContain('没有可整理的文件')
    expect(renderBot({ ...bot, tidyFileCount: null })).not.toContain('可整理 0 个文件')
    expect(renderBot({ ...bot, tidyFileCount: null })).toContain('文件数量待确认')
    expect(renderBot({ ...bot, state: 'running' })).not.toContain('立即运行')
  })

  it('keeps removal available for every joined bot even when setup is incomplete or there is no plan', () => {
    for (const bot of [newsSetupBot, newsBot, tidySetupBot, tidyBot, salesDoneBot, { ...tidySetupBot, state: 'idle' }, { ...tidySetupBot, state: 'running' }, { ...newsSetupBot, state: 'paused' }] as const) {
      const html = renderBot(bot)
      expect(html.match(/删除 Bot<\/button>/g)).toHaveLength(1)
      expect(html).not.toContain('删除 Bot？')
    }
  })

  it('explains an empty choice beside the folder shortcuts only while waiting for a new choice', () => {
    const message = '这个文件夹里没有可整理的文件，请选择其他文件夹'
    const currentRun = { runId: 'empty', companionId: 'tidy', outcome: 'completed', scheduledFor: null, startedAt: '2026-12-24T09:00:00', summary: message } as const
    const bot = { ...tidySetupBot, state: 'idle', currentRun, folder: { folderId: 'empty', displayName: '资料', allowed: true } } as const
    const html = renderBot(bot)
    expect(html).toContain(message)
    for (const label of ['下载', '桌面', '选择其他文件夹']) expect(html).toContain(`<b>${label}</b>`)
    expect(renderBot(tidySetupBot)).not.toContain(message)
    expect(renderBot({ ...bot, state: 'running' })).not.toContain(message)
    expect(renderBot({ ...bot, state: 'queued' })).not.toContain(message)
    expect(renderBot({ ...bot, tidyFileCount: 2 })).not.toContain(message)
    expect(renderBot({ ...bot, tidyFileCount: null })).not.toContain(message)
    const paused = renderBot({ ...bot, state: 'paused' })
    expect(paused).toContain(message)
    for (const label of ['下载', '桌面', '选择其他文件夹']) expect(paused).toContain(`<b>${label}</b>`)
    expect(renderBot({ ...bot, currentRun: { ...currentRun, scheduledFor: currentRun.startedAt, summary: '没有需要整理的文件' } })).not.toContain(message)
    expect(render('应用7_Bot_整理2确认清单')).not.toContain(message)
  })

  it('shows a subscription pause in the detail heading without suggesting a model switch or a top-up', () => {
    const html = renderBot({
      ...tidySetupBot, state: 'stopped', stopReason: 'subscription-limit', statusLabel: '订阅额度暂不可用',
      stopDetail: '订阅额度暂不可用，请检查订阅或调整扣费顺序', folder: { folderId: 'id', displayName: '资料', allowed: true },
    })
    expect(html).toContain('订阅额度暂不可用，已暂停')
    expect(html).toContain('请检查订阅或调整扣费顺序')
    expect(html).not.toMatch(/所选 AI 暂不可用|充值|更换 AI/)
    expect(readButton(html, '继续')).not.toBe('')
  })

  it('offers to confirm only while a plan is waiting', () => {
    expect(render('应用7_Bot_整理2确认清单')).toContain('确认整理')
    expect(render('应用7_Bot_整理3移动中')).not.toContain('确认整理')
  })

  it('offers an independent stop before and after pausing a running or queued bot', () => {
    for (const bot of [salesRunningBot, tidyListingBot, tidyMovingBot, { ...newsBot, state: 'queued' as const }]) {
      const running = renderBot(bot)
      expect(readButton(running, '停止')).not.toBe('')
      expect(readButton(running, '暂停计划')).toContain('暂停 Bot 的自动运行，本次继续')
      const paused = renderBot({ ...bot, schedulePaused: true, nextRunAt: null })
      expect(readButton(paused, '停止')).not.toBe('')
      expect(readButton(paused, '恢复运行')).not.toBe('')
      expect(readButton(paused, '立即运行')).toBe('')
    }
    expect(readButton(renderBot(salesDoneBot), '停止')).toBe('')
  })

  it('keeps the current question and tidy approval usable with the schedule paused', () => {
    const asking = renderBot({ ...salesAskingBot, schedulePaused: true, nextRunAt: null })
    for (const label of ['恢复运行', '停止', '提交']) expect(readButton(asking, label)).not.toBe('')
    const plan = renderBot({ ...tidyBot, schedulePaused: true, nextRunAt: null })
    for (const label of ['恢复运行', '确认整理']) expect(readButton(plan, label)).not.toBe('')
  })

  it('says that the last run failed, where and why, and dates the older result', () => {
    const currentRun = { runId: 'failed', companionId: 'x', outcome: 'failed', scheduledFor: null, startedAt: '2026-12-24T08:00:00', summary: '找不到“a.csv”' } as const
    const failed = { currentRun, stopDetail: '读取文件：找不到“a.csv”', olderResult: { at: '2026-12-23T21:30:00' } }
    for (const bot of [salesDoneBot, newsBot]) {
      const html = renderBot({ ...bot, ...failed })
      expect(html).toContain('上次运行未完成')
      expect(html).toContain('读取文件：找不到“a.csv”')
      expect(html).toMatch(/昨天 21:30 的结果|12 月 23 日 的结果/)
    }
    expect(renderBot({ ...salesDoneBot, ...failed, olderResult: { at: null } })).toContain('以前的结果')
    const waiting = renderBot({ ...salesNewFilesBot, ...failed })
    expect(waiting).toContain('上次运行未完成，读取文件：找不到“a.csv”。')
    expect(waiting).toContain('是否允许读取')
    const tidy = renderBot({ ...tidySetupBot, state: 'idle', currentRun, stopDetail: '分析文件：AI 的回复无法识别' })
    expect(tidy).toContain('分析文件：AI 的回复无法识别')
    expect(tidy).toContain('选择要整理的文件夹')
  })

  it('offers a save-only retry instead of progress or another run for an unsettled tidy', () => {
    const plan = tidyMovingBot.result as CompanionTidyPlan
    const html = renderBot({
      ...tidyMovingBot, state: 'awaiting-confirmation', statusLabel: '还原记录待保存',
      attentionText: '检查磁盘空间后重新保存，文件不会再移动。', needsCustomer: true,
      result: { ...plan, phase: 'save-pending' },
    })
    expect(html).toContain('检查磁盘空间')
    expect(readButton(html, '重新保存')).not.toBe('')
    expect(html).not.toContain('role="progressbar"')
    expect(html).not.toContain('立即运行')
    expect(readButton(html, '更换文件夹')).toContain('disabled')
  })

  it('offers to restore again when some files were not put back', () => {
    const { bot } = botsScenarios.应用7_Bot_整理3移动中!.view as { bot: CompanionDetail }
    const plan = bot.result as CompanionTidyPlan
    const [file] = plan.files
    const restored = (notRestored: CompanionTidyPlan['notRestored']) => renderBot({ ...bot, state: 'idle', result: { ...plan, phase: 'restored', notRestored } })
    expect(restored([{ fileId: file!.fileId, name: file!.name, reason: '正在被其他软件使用' }])).toContain('再次还原')
    expect(restored([])).not.toContain('再次还原')
  })

  it('hides recommended sources when there are none', () => {
    const scenario = botsScenarios.应用7_Bot_资讯1设置主题
    if (scenario?.view.page !== 'detail' || !scenario.view.bot.news) throw new Error('expected the news bot')
    const bot = { ...scenario.view.bot, news: { ...scenario.view.bot.news, sites: [], recommendedSources: { available: false, enabled: true } } }
    const html = renderToStaticMarkup(<BotsPage view={{ page: 'detail', bot }} overview={scenario.overview} mail={null} now={botsNow} back={back} actions={actions} />)
    expect(html).not.toContain('推荐来源')
    expect(readButton(html, '生成首份资讯')).toContain('disabled')
  })

  it('continues or undoes an unfinished tidy from the same place', () => {
    const html = render('Bot_整理未完成')
    for (const text of ['整理未完成', '已移动 38 个，剩余 2 个', '继续整理', '全部撤销', '正在被其他软件使用']) expect(html).toContain(text)
  })

  it('uses the same word for a waiting bot in the column and on its page', () => {
    const html = render('应用7_Bot_对账2待回答')
    expect(html.match(/xm-pending-tag">待回答/g)).toHaveLength(2)
  })

  it('says why a tidy stopped before there was a plan, with what can be done about it', () => {
    const html = renderBot({ ...tidySetupBot, state: 'stopped', stopReason: 'result-unknown', needsCustomer: true })
    for (const text of ['没有收到 AI 的回复，已暂停', '上一次请求可能已经扣费', '继续</button>', '放弃本次</button>']) expect(html).toContain(text)
    expect(renderBot({ ...tidySetupBot, state: 'stopped', stopReason: 'insufficient-balance', needsCustomer: true })).toContain('余额不足，已暂停')
  })

  it('requires opening an unanswered timed-out run before offering a retry with a charge warning', () => {
    const bot: CompanionDetail = {
      ...tidySetupBot, state: 'stopped', stopReason: 'result-unknown', needsCustomer: true,
      attentionText: '没有收到 AI 的回复，已暂停', stopDetail: '运行满 1 小时',
    }
    const list = { ...emptyOverview, companions: [bot], needsCustomerCount: 1 }
    const html = renderToStaticMarkup(<BotsPage view={{ page: 'overview' }} overview={list} mail={null} now={botsNow} back={back} actions={actions} />)
    expect(readButton(html, '查看')).not.toBe('')
    expect(readButton(html, '继续')).toBe('')
    const detail = renderBot(bot, list)
    expect(detail).toContain('运行满 1 小时，重试可能再次扣费')
    expect(readButton(detail, '继续')).not.toBe('')
    expect(readButton(detail, '放弃本次')).not.toBe('')
  })

  it('still asks about new files after the customer stopped the bot', () => {
    const html = renderBot({ ...salesNewFilesBot, state: 'stopped', stopReason: 'customer' })
    expect(html).toContain('是否允许读取')
    expect(readButton(html, '允许')).not.toBe('')
  })

  it.each([
    ['failed', 'writing', '没有生成配置'],
    ['failed', 'trying', '试运行没有完成'],
    ['reviewing', 'trying', '没有重新生成'],
  ] as const)('offers recharge only for a balance rejection while %s after %s', (phase, failedAt, title) => {
    const scenario = botsScenarios.应用7_Bot_新建3试运行
    if (scenario?.view.page !== 'create' || !scenario.view.draft) throw new Error('expected a draft')
    const base = scenario.view.draft
    function draw(stopReason: 'insufficient-balance' | 'subscription-limit') {
      const draft = { ...base, phase, failedAt, failureMessage: '余额不足', stopReason }
      return renderToStaticMarkup(<BotsPage view={{ page: 'create', draft }} overview={overview} mail={null} now={botsNow} back={back} actions={actions} />)
    }
    const html = draw('insufficient-balance')
    expect(html).toContain(title)
    expect(readButton(html, '充值')).not.toBe('')
    expect(readButton(draw('subscription-limit'), '充值')).toBe('')
    if (phase === 'reviewing') expect(html).toContain('确认并启用')
  })

  it('picks another AI beside the request when the first one is unavailable', () => {
    const scenario = botsScenarios.应用7_Bot_新建3试运行
    if (scenario?.view.page !== 'create' || !scenario.view.draft) throw new Error('expected a draft')
    const option = (family: 'deepseek' | 'gpt' | 'claude', available: boolean) => ({ family, displayName: family, available, unavailableReason: available ? null : '暂未开放' })
    const base = { ...scenario.view.draft, phase: 'failed' as const, failedAt: 'writing' as const, ai: 'deepseek' as const, failureMessage: '这个模型暂时用不了，换一个模型试试' }
    function chosen(draft: typeof base & { stopReason: 'ai-unavailable' | 'insufficient-balance' }) {
      const html = renderToStaticMarkup(<BotsPage view={{ page: 'create', draft }} overview={overview} mail={null} now={botsNow} back={back} actions={actions} />)
      expect(html).toContain('role="radiogroup" aria-label="使用的 AI"')
      return /aria-checked="true"[^>]*title="([^"]+)"/.exec(html)?.[1]
    }
    const aiOptions = [option('deepseek', true), option('gpt', false), option('claude', true)]
    expect(chosen({ ...base, aiOptions, stopReason: 'ai-unavailable' })).toBe('claude')
    expect(chosen({ ...base, aiOptions: [option('deepseek', true), option('gpt', true), option('claude', true)], stopReason: 'ai-unavailable', nextAi: 'claude' })).toBe('claude')
    expect(chosen({ ...base, aiOptions, stopReason: 'insufficient-balance' })).toBe('deepseek')
    expect(chosen({ ...base, aiOptions: [option('deepseek', true)], stopReason: 'ai-unavailable' })).toBe('deepseek')
  })

  it('offers the way back to an unfinished Bot in place of the box that would replace it', () => {
    const scenario = botsScenarios.应用7_Bot_新建3试运行
    if (scenario?.view.page !== 'create' || !scenario.view.draft) throw new Error('expected a draft')
    const { draft } = scenario.view
    const none = { ...overview, companions: [], recentRuns: [] }
    const show = (view: BotsPageProps['view']) => renderToStaticMarkup(<BotsPage view={view} overview={none} mail={null} now={botsNow} back={back} actions={actions} />)
    const html = show({ page: 'overview', draft: { ...draft, phase: 'configuring' } })
    for (const text of [draft.name, '配置已生成，尚未启用', '继续新建', '文件整理', '选择文件夹']) expect(html).toContain(text)
    expect(html).not.toContain('aria-label="描述 Bot 的任务"')
    expect(show({ page: 'overview', draft: { ...draft, phase: 'writing' } })).toContain('正在生成配置')
    expect(show({ page: 'overview' })).toContain('aria-label="描述 Bot 的任务"')
  })

  it('keeps the last good result usable when trying again failed', () => {
    const scenario = botsScenarios.应用7_Bot_新建3试运行
    if (scenario?.view.page !== 'create' || !scenario.view.draft) throw new Error('expected a draft')
    const draft = { ...scenario.view.draft, failedAt: 'trying' as const, failureMessage: '没有收到 AI 的回复' }
    const html = renderToStaticMarkup(<BotsPage view={{ page: 'create', draft }} overview={scenario.overview} mail={null} now={botsNow} back={back} actions={actions} />)
    for (const text of ['没有重新生成', '没有收到 AI 的回复', '确认并启用']) expect(html).toContain(text)
  })

  it('can put back an earlier tidy, and offers nothing for other runs', () => {
    const run = { runId: 'old', companionId: 'tidy', outcome: 'completed' as const, scheduledFor: null, startedAt: '2026-12-20T01:00:00.000Z', summary: '已整理 12 个文件' }
    const html = renderBot({ ...tidySetupBot, history: [{ ...run, restorable: true }, { ...run, runId: 'older', summary: '没有要整理的文件' }] })
    expect(html).toContain('整理记录')
    expect(html.match(/>还原<\/button>/g)).toHaveLength(1)
  })

  it('offers a new start on the review screen without enabling or retrying the draft', () => {
    const html = render('应用7_Bot_新建3试运行')
    for (const label of ['确认并启用', '重新生成', '放弃并新建']) expect(readButton(html, label)).not.toBe('')
    expect(render('Bot_试运行中')).not.toContain('放弃并新建')
  })

  it('lets the customer stop while a draft is written or tried', () => {
    expect(readButton(render('Bot_生成配置'), '停止')).not.toBe('')
    expect(readButton(render('Bot_试运行中'), '停止')).not.toBe('')
  })

  it('brings the request back when no configuration could be made', () => {
    expect(render('Bot_生成配置失败')).toContain('value="每天 21:30 汇总销售表"')
  })

  it('reminds the customer when nothing can run by itself', () => {
    expect(render('Bot_没开开机启动')).toContain('重启电脑后，需打开星芒 AI 才会运行')
    expect(render('应用7_Bot_对账1已完成')).not.toContain('开机自动启动')
  })
})
