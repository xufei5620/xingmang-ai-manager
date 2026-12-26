import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { overview } from '../../fixtures/bots'
import { BotsPage } from '../../pages/bots/BotsPage'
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
})
