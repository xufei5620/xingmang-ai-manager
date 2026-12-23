import { afterAll, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { matchesSettingsSearch } from '../search/settings-search'
import { getAccountsClaudeSearchEntries } from './accounts-claude-search'
import {
  getAccountsAntigravitySearchEntries,
  getAccountsGrokSearchEntries,
  getAccountsMiniMaxSearchEntries,
  getAccountsOpencodeSearchEntries,
  getAccountsPaneSearchEntries
} from './accounts-search'

describe('Accounts settings section search gates cover child localized keywords', () => {
  afterAll(async () => {
    await setRendererUiLanguage('en')
  })

  it('matches zh child keywords and preserved protocol aliases on Claude, Antigravity, Grok, MiniMax, and OpenCode section gates', async () => {
    await setRendererUiLanguage('zh')

    expect(matchesSettingsSearch('凭据', getAccountsClaudeSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('重启', getAccountsClaudeSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('重启', getAccountsAntigravitySearchEntries())).toBe(true)
    expect(matchesSettingsSearch('额度', getAccountsGrokSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('地区', getAccountsMiniMaxSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('分组', getAccountsMiniMaxSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('bearer', getAccountsMiniMaxSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('general', getAccountsMiniMaxSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('API 密钥', getAccountsOpencodeSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('api key', getAccountsOpencodeSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('凭据', getAccountsPaneSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('API 密钥', getAccountsPaneSearchEntries())).toBe(true)
  })
})
