import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { botsNow } from '../../fixtures/bots'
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

function readButton(html: string, label: string): string {
  return html.match(new RegExp(`<button(?:(?!<button).)*?>${label}</button>`))?.[0] ?? ''
}

describe('BotsPage', () => {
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

  it('offers to confirm only while a plan is waiting', () => {
    expect(render('应用7_Bot_整理2确认清单')).toContain('确认整理')
    expect(render('应用7_Bot_整理3移动中')).not.toContain('确认整理')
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

  it('brings the request back when no configuration could be made', () => {
    expect(render('Bot_生成配置失败')).toContain('value="每天 21:30 汇总销售表"')
  })

  it('reminds the customer when nothing can run by itself', () => {
    expect(render('Bot_没开开机启动')).toContain('重启电脑后，需打开星芒 AI 才会运行')
    expect(render('应用7_Bot_对账1已完成')).not.toContain('开机自动启动')
  })
})
