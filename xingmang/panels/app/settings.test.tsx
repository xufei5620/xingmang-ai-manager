import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { allFeatures } from '../fixtures/open-features'
import { matchSettings, settingsSectionIds, settingsSections } from './settings'
import { SettingsPage } from './SettingsDialog'

function idsOf(result: ReturnType<typeof matchSettings>) {
  return result.groups.flatMap(({ ids }) => ids)
}

describe('settings sections', () => {
  it('lists every section except the profile, which has its own button on top', () => {
    expect(idsOf(matchSettings(allFeatures, ''))).toEqual(settingsSectionIds.filter((id) => id !== 'profile'))
  })

  it('hides sections that are not open yet, and groups left empty by that', () => {
    const { groups } = matchSettings(new Set(['history', 'recharge']), '')
    expect(groups).toEqual([{ title: '账号', ids: ['recharge'] }])
    expect(idsOf(matchSettings(new Set(['recharge']), '发票'))).toEqual([])
  })

  it('finds a section by its name or by a word customers would use, whatever the case', () => {
    expect(idsOf(matchSettings(allFeatures, ' api key '))).toEqual(['api-keys'])
    expect(idsOf(matchSettings(allFeatures, '开机'))).toEqual(['general'])
    expect(matchSettings(allFeatures, '没有这一项')).toEqual({ groups: [], invite: false })
  })

  it('offers the invite page from the search only when it is open', () => {
    expect(matchSettings(allFeatures, '返利').invite).toBe(true)
    expect(matchSettings(allFeatures, '').invite).toBe(false)
    expect(matchSettings(new Set(['settings']), '返利').invite).toBe(false)
  })

  it('titles a page with the same words as its entry', () => {
    for (const id of settingsSectionIds) {
      expect(renderToStaticMarkup(<SettingsPage section={id}>内容</SettingsPage>)).toContain(`<h1>${settingsSections[id].label}</h1>`)
    }
  })
})
