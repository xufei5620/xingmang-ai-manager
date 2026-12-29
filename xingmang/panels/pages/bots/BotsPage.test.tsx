import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CompanionDetail, CompanionTidyPlan } from '../../../core/companion-contract'
import { botsNow, newsBot, overview, salesAskingBot, salesDoneBot, salesNewFilesBot, salesRunningBot, tidyBot, tidyListingBot, tidyMovingBot, tidySetupBot } from '../../fixtures/bots'
import { botsScenarios, extraBotsScenarios } from '../../fixtures/bots-scenarios'
import { BotsPage } from './BotsPage'
import type { BotsActions } from './types'

const back = { label: '应用中心', onBack: () => undefined }
const actions = new Proxy({}, { get: () => () => undefined }) as BotsActions

function render(name: string): string {
  const scenario = botsScenarios[name] ?? extraBotsScenarios[name]
  if (!scenario) throw new Error(`no scenario ${name}`)
  return renderToStaticMarkup(<BotsPage view={scenario.view} overview={scenario.overview} mail={scenario.mail} now={botsNow} back={back} actions={actions} />)
}

function renderBot(bot: CompanionDetail): string {
  return renderToStaticMarkup(<BotsPage view={{ page: 'detail', bot }} overview={overview} mail={null} now={botsNow} back={back} actions={actions} />)
}

function readButton(html: string, label: string): string {
  return html.match(new RegExp(`<button(?:(?!<button).)*?>${label}</button>`))?.[0] ?? ''
}

describe('BotsPage', () => {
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
    expect(render('应用7_Bot_整理1选择文件夹')).toContain('文件名、大小和日期会发送给 DeepSeek')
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
    const paused = renderBot({ ...bot, state: 'paused' })
    expect(paused).toContain(message)
    for (const label of ['下载', '桌面', '选择其他文件夹']) expect(paused).toContain(`<b>${label}</b>`)
    expect(renderBot({ ...bot, currentRun: { ...currentRun, scheduledFor: currentRun.startedAt, summary: '没有需要整理的文件' } })).not.toContain(message)
    expect(render('应用7_Bot_整理2确认清单')).not.toContain(message)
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

  it('still asks about new files after the customer stopped the bot', () => {
    const html = renderBot({ ...salesNewFilesBot, state: 'stopped', stopReason: 'customer' })
    expect(html).toContain('是否允许读取')
    expect(readButton(html, '允许')).not.toBe('')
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
