import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CompanionDetail } from '../../../core/companion-contract'
import { botsNow, newsBot, salesAskingBot, salesDoneBot, salesRunningBot, salesStoppedBot, tidyBot, tidyMovedBot, tidyMovingBot, tidyRestoredBot } from '../../fixtures/bots'
import { BotDetail } from './BotDetail'
import { limits } from './bot-state'
import type { BotsActions } from './types'

const actions = new Proxy({}, { get: () => () => undefined }) as BotsActions

function render(bot: CompanionDetail) {
  return renderToStaticMarkup(<BotDetail bot={bot} joined startsAtLogin now={botsNow} actions={actions} />)
}

function buttons(html: string, text: string) {
  return (html.match(/<button\b[^>]*>.*?<\/button>/g) ?? []).filter((button) => button.includes(text))
}

describe('Bot folder permissions', () => {
  it('can replace the folder after a run, including after tidying and restoring', () => {
    for (const bot of [salesDoneBot, tidyMovedBot, tidyRestoredBot]) {
      const permissions = render(bot).split('>权限</h3>')[1]!
      expect(buttons(permissions, '更换文件夹')).toHaveLength(1)
      expect(buttons(permissions, '更换文件夹')[0]).not.toContain('disabled')
    }
    expect(buttons(render(newsBot), '更换文件夹')).toHaveLength(0)
  })

  it('offers both retry and replacement in a missing folder notice', () => {
    for (const bot of [salesDoneBot, tidyMovedBot]) {
      const html = render({ ...bot, state: 'stopped', stopReason: 'folder-unavailable' })
      const notice = html.split('class="bots-notice-actions">')[1]?.split('</div>')[0] ?? ''
      expect(buttons(notice, '更换文件夹')).toHaveLength(1)
      expect(buttons(notice, '继续')).toHaveLength(1)
      expect(buttons(html, '更换文件夹')).toHaveLength(2)
    }
  })

  it('locks the folder while a job, question or tidy decision is pending, even after stopping', () => {
    for (const bot of [salesRunningBot, { ...salesDoneBot, state: 'queued' }, salesAskingBot, salesStoppedBot, tidyBot, tidyMovingBot, { ...tidyBot, state: 'stopped', stopReason: 'folder-unavailable' }] as const) {
      expect(buttons(render(bot), '更换文件夹').filter((button) => !button.includes('disabled'))).toHaveLength(0)
    }
  })

  it('protects the existing unsaved output until it has been saved', () => {
    const { result } = salesDoneBot
    if (result?.kind !== 'custom') throw new Error('expected a custom result')
    const html = render({ ...salesDoneBot, result: { ...result, outputFiles: result.outputFiles.map((file) => ({ ...file, unsaved: true })) } })
    expect(buttons(html, '更换文件夹')[0]).toContain('disabled')
    expect(buttons(html, '保存选择')).toHaveLength(0)
  })

  it('keeps the source of a paused in-progress task until it can be continued', () => {
    for (const stopReason of ['insufficient-balance', 'subscription-limit', 'ai-unavailable', 'result-unknown', 'ran-too-long'] as const) {
      const html = render({ ...salesDoneBot, state: 'stopped', stopReason })
      expect(buttons(html, '更换文件夹')[0]).toContain('disabled')
      expect(buttons(html, '保存选择')).toHaveLength(0)
    }
  })

  it('never reports an unverified source folder as empty', () => {
    const bot = { ...salesDoneBot, state: 'setup-required' as const, files: [] }
    const pending = render({ ...bot, fileScan: 'pending' })
    const failed = render({ ...bot, fileScan: 'failed' })
    expect(pending).toContain('正在检查文件夹')
    expect(failed).toContain('未能读取文件夹')
    expect(pending + failed).not.toContain('没有能读取的文件')
    expect(render({ ...bot, fileScan: 'ready' })).toContain('这个文件夹里没有能读取的文件')
  })

  it('keeps normal controls when an existing folder has no current scan', () => {
    expect(buttons(render({ ...salesDoneBot, files: [] }), '立即运行')).toHaveLength(1)
    expect(buttons(render({ ...salesRunningBot, files: [] }), '暂停计划')).toHaveLength(1)
    expect(buttons(render({ ...salesDoneBot, files: [], state: 'paused' }), '恢复运行')).toHaveLength(1)
  })

  it('waits for an explicit choice in the new folder and explains unavailable files', () => {
    const files = salesDoneBot.files.map((file, index) => ({ ...file, selected: false, unsupportedReason: index === 0 ? '文件过大' : null }))
    const bot: CompanionDetail = { ...salesDoneBot, state: 'setup-required', nextRunAt: null, stopReason: null, folder: { folderId: 'new', displayName: '新销售表', allowed: true }, files }
    const html = render(bot)
    expect(html).toContain('重新勾选')
    expect(html).toMatch(/<details[^>]*\bopen=""/)
    expect(buttons(html, '立即运行')).toHaveLength(0)
    const rows = buttons(html, 'role="checkbox"')
    expect(rows).toHaveLength(files.length)
    expect(rows.every((row) => row.includes('aria-checked="false"'))).toBe(true)
    expect(rows[0]).toContain('文件过大')
    expect(rows[0]).toContain('disabled')
    expect(rows[1]).not.toContain('disabled')
    expect(buttons(html, '保存选择')[0]).toContain('disabled')
    expect(render({ ...bot, files: [] })).toContain('这个文件夹里没有能读取的文件')
  })

  it('keeps selected rows editable at the limit, without enabling another file', () => {
    const files = Array.from({ length: limits.maxSourceFiles + 1 }, (_, index) => ({ ...salesDoneBot.files[0]!, fileId: String(index), selected: index < limits.maxSourceFiles }))
    const rows = buttons(render({ ...salesDoneBot, files }), 'role="checkbox"')
    expect(rows).toHaveLength(files.length)
    expect(rows[0]).not.toContain('disabled')
    expect(rows.at(-1)).toContain('disabled')
  })
})
