import { describe, expect, it } from 'vitest'
import { allFeatures, firstReleaseFeatures } from '../fixtures/open-features'
import { pageSearchEntries } from './navigation'
import { matchSearchEntries } from './SearchDialog'
import { matchSettingTargets } from './settings-search'

describe('shortcut searches in settings and global search', () => {
  it.each([
    ['只在项目文件夹内写入', 'conversation', 'claudeWritesInsideProject'],
    ['启动时检查新版本', 'updates', 'checkUpdatesOnStart'],
    ['花费突然变多', 'general', 'notifyHighSpend'],
  ])('finds %s in both searches and respects unavailable preferences', (label, section, key) => {
    expect(matchSettingTargets(allFeatures, label, new Set())[0]).toMatchObject({ label, section })
    expect(matchSearchEntries(pageSearchEntries, allFeatures, label)[0]?.setting).toMatchObject({ label, section })
    expect(matchSettingTargets(allFeatures, label, new Set([key]))).toEqual([])
  })

  it.each([
    ['K', '搜索页面、设置和对话'],
    ['N', '新建对话'],
    [',', '打开设置'],
  ])('finds the displayed Ctrl %s and keeps plus and Command spellings', (key, label) => {
    for (const query of [`Ctrl ${key}`, `ctrl+${key}`, ` CTRL + ${key} `, `⌘${key}`]) {
      const expected = { section: 'shortcuts', label }
      expect.soft(matchSettingTargets(allFeatures, query, new Set())[0], `settings: ${query}`).toMatchObject(expected)
      expect.soft(matchSearchEntries(pageSearchEntries, allFeatures, query)[0]?.setting, `global: ${query}`).toMatchObject(expected)
    }
  })

  it('respects the settings sections available to each search', () => {
    expect(matchSettingTargets(allFeatures, 'Ctrl K', new Set(), new Set(['general']))).toEqual([])
    expect(matchSearchEntries(pageSearchEntries, firstReleaseFeatures, 'Ctrl K')).toEqual([])
  })
})
