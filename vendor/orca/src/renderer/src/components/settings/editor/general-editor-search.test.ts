import { afterAll, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { GENERAL_SETTING_ANCHORS } from '../general/general-setting-anchors'
import { matchesSettingsSearch } from '../search/settings-search'
import { getAppearancePaneSearchEntries } from '../appearance/appearance-search'
import { buildSettingsNavigationMetadata } from '../navigation/useSettingsNavigationMetadata'
import {
  getPluginIconThemeSearchEntry,
  getThemeSlotSearchEntries
} from '../appearance/appearance-theme-slot-search'
import {
  getGeneralEditorSearchEntries,
  getGeneralEditorSettingKeywords
} from './general-editor-search'

describe('Editor and appearance search gates and row keywords across locales', () => {
  afterAll(async () => {
    await setRendererUiLanguage('en')
  })

  it('matches zh localized keywords and preserves technical aliases on editor and appearance gates and row helpers', async () => {
    await setRendererUiLanguage('zh')

    expect(matchesSettingsSearch('字体族', getGeneralEditorSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('水平滚动', getGeneralEditorSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('原始', getGeneralEditorSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('spellcheck', getGeneralEditorSearchEntries())).toBe(true)
    expect(getGeneralEditorSettingKeywords(GENERAL_SETTING_ANCHORS.fontFamily)).toContain('字体族')
    expect(getGeneralEditorSettingKeywords(GENERAL_SETTING_ANCHORS.fontFamily)).toContain('cjk')
    expect(getGeneralEditorSettingKeywords(GENERAL_SETTING_ANCHORS.editorWrap)).toContain(
      '水平滚动'
    )
    expect(getGeneralEditorSettingKeywords(GENERAL_SETTING_ANCHORS.diffWhitespace)).toContain(
      'tabs'
    )
    expect(matchesSettingsSearch('插件', getAppearancePaneSearchEntries())).toBe(true)
    expect(
      matchesSettingsSearch(
        '图标主题',
        getAppearancePaneSearchEntries({ showPluginIconTheme: true })
      )
    ).toBe(true)
    expect(matchesSettingsSearch('图标主题', getAppearancePaneSearchEntries())).toBe(false)
    expect(getAppearancePaneSearchEntries({ showPluginIconTheme: true })).toContain(
      getPluginIconThemeSearchEntry()
    )
    expect(getAppearancePaneSearchEntries()).not.toContain(getPluginIconThemeSearchEntry())
    expect(matchesSettingsSearch('文件夹', [getPluginIconThemeSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('folder', [getPluginIconThemeSearchEntry()])).toBe(true)
    expect(getPluginIconThemeSearchEntry().keywords).toContain('图标')
    expect(getThemeSlotSearchEntries().dark.keywords).toContain('插件')
  })

  it('indexes localized icon themes in navigation only when available', async () => {
    const getAppearanceEntries = (showPluginIconTheme: boolean) =>
      buildSettingsNavigationMetadata({
        isMac: true,
        isWindows: false,
        isWebClient: false,
        showPluginIconTheme,
        repos: []
      }).find((section) => section.id === 'appearance')?.searchEntries ?? []

    await setRendererUiLanguage('zh')
    expect(matchesSettingsSearch('图标主题', getAppearanceEntries(true))).toBe(true)
    expect(matchesSettingsSearch('图标主题', getAppearanceEntries(false))).toBe(false)
  })
})
