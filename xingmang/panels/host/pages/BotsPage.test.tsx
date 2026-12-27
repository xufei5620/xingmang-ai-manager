import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { overview } from '../../fixtures/bots'
import { mailNow, mailState } from '../../fixtures/mail'
import { BotsPage } from '../../pages/bots/BotsPage'
import { resolveMailEntry } from '../../pages/bots/mail-bot'
import type { BotsActions } from '../../pages/bots/types'
import { botsPage } from './BotsPage'
import * as registry from './registry'

const actions = new Proxy({}, { get: () => () => undefined }) as BotsActions

describe('the connected bots page', () => {
  it('is registered and needs only its own domain', () => {
    expect(registry.botsPage).toBe(botsPage)
    expect(botsPage.requires).toEqual(['bots'])
  })

  it('offers no mail helper while mail is not open', () => {
    const empty = { ...overview, companions: [], recentRuns: [], suggestedKinds: ['news', 'tidy'] as const }
    const draw = (mailOpen: boolean) => renderToStaticMarkup(<BotsPage view={{ page: 'overview' }} overview={empty} mail={null} mailOpen={mailOpen} now={new Date()} back={{ label: '首页', onBack: () => undefined }} actions={actions} />)
    expect(draw(true)).toContain('连接邮箱')
    expect(draw(false)).not.toContain('连接邮箱')
    expect(draw(false)).toContain('选择文件夹')
  })

  it('opens the mail digest once a mailbox is connected, instead of asking to connect', () => {
    const { mail, offersMail } = resolveMailEntry({ kind: 'known', state: mailState }, mailNow)
    const shown = { ...overview, suggestedKinds: overview.suggestedKinds.filter((kind) => kind !== 'mail') }
    const html = renderToStaticMarkup(<BotsPage view={{ page: 'overview' }} overview={shown} mail={mail} mailOpen={offersMail} now={mailNow} back={{ label: '首页', onBack: () => undefined }} actions={actions} />)
    expect(html).toContain('3 封待回复')
    expect(html).toContain('>打开<')
    expect(html).not.toContain('连接邮箱')
    expect(html).not.toContain('每天早上汇总待回复')
  })
})
