import { afterAll, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { matchesSettingsSearch } from '../search/settings-search'
import {
  getBrowserPaneCombinedSearchEntries,
  getBrowserPaneSettingKeywords,
  getCachedBrowserPaneSearchEntries
} from './browser-pane-search'
import { getBrowserUserAgentSearchEntry } from './browser-user-agent-search'

describe('Browser settings search gates and row keywords across locales', () => {
  afterAll(async () => {
    await setRendererUiLanguage('en')
  })

  it('matches zh localized keywords and preserves protocol and platform aliases on both pane gates and row helpers', async () => {
    await setRendererUiLanguage('zh')
    const platform = { isMac: true }
    const entries = getCachedBrowserPaneSearchEntries(platform)
    const macEntries = getCachedBrowserPaneSearchEntries({ isMac: true })
    const winEntries = getCachedBrowserPaneSearchEntries({ isMac: false })

    expect(matchesSettingsSearch('网站', [entries[2]])).toBe(true)
    expect(matchesSettingsSearch('托管', [entries[8]])).toBe(true)
    expect(matchesSettingsSearch('渲染', [macEntries[8]])).toBe(true)
    expect(matchesSettingsSearch('流式传输', [macEntries[8]])).toBe(true)
    expect(matchesSettingsSearch('串流', [macEntries[8]])).toBe(true)
    expect(matchesSettingsSearch('流量', [entries[9]])).toBe(true)
    expect(matchesSettingsSearch('流量', getBrowserPaneCombinedSearchEntries())).toBe(true)
    expect(getBrowserPaneSettingKeywords('defaultZoom', platform)).toBe(entries[2].keywords)
    expect(getBrowserPaneSettingKeywords('clientHostedRemote', platform)).toBe(entries[8].keywords)
    expect(getBrowserPaneSettingKeywords('sshWorkspaceRouting', platform)).toBe(entries[9].keywords)
    expect(getBrowserPaneSettingKeywords('clientHostedRemote', platform)).toContain('串流')
    expect(getBrowserPaneSettingKeywords('clientHostedRemote', platform)).toContain('流式传输')
    expect(matchesSettingsSearch('https', [macEntries[3]])).toBe(true)
    expect(matchesSettingsSearch('localhost', [macEntries[6]])).toBe(true)
    expect(matchesSettingsSearch('ssh', [macEntries[9]])).toBe(true)
    expect(matchesSettingsSearch('user-agent', [getBrowserUserAgentSearchEntry()])).toBe(true)
    expect(getBrowserPaneSettingKeywords('linkRouting', { isMac: true })).toContain('cmd')
    expect(getBrowserPaneSettingKeywords('linkRouting', { isMac: false })).toContain('ctrl')
    expect(winEntries[3].keywords).toContain('ctrl')
  })
})
