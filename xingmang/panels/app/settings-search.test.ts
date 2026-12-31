import { describe, expect, it } from 'vitest'
import { allFeatures, firstReleaseFeatures } from '../fixtures/open-features'
import { pageSearchEntries } from './navigation'
import { matchSearchEntries } from './SearchDialog'
import { matchSettingTargets } from './settings-search'

describe('privacy documents and version reports', () => {
  it.each([
    ['用户协议', '用户协议和隐私政策'],
    ['隐私政策', '用户协议和隐私政策'],
    ['版本报告', '登录后的版本报告'],
  ])('locates %s by its rendered title in both searches with or without device data', (query, label) => {
    for (const unavailableSettings of [new Set<string>(), new Set(['deviceData', 'storage'])]) {
      const features = Object.assign(new Set(allFeatures), { unavailableSettings })
      const expected = { label, section: 'privacy' }
      expect(matchSettingTargets(features, query, new Set())).toMatchObject([expected])
      expect(matchSearchEntries(pageSearchEntries, features, query)[0]?.setting).toMatchObject(expected)
      expect(matchSettingTargets(features, query, new Set(), new Set(['general']))).toEqual([])
    }
  })

  it('offers only the policy and report without the help service or device data', () => {
    const features = Object.assign(new Set(allFeatures), { unavailableSettings: new Set(['deviceData']) })
    features.delete('help')
    for (const query of ['用户协议', '备份', '占用空间', '运行日志']) {
      expect(matchSettingTargets(features, query, new Set()), query).toEqual([])
    }
    expect(matchSettingTargets(features, '隐私政策', new Set())).toMatchObject([{ label: '隐私政策' }])
    expect(matchSettingTargets(features, '版本报告', new Set())).toMatchObject([{ label: '登录后的版本报告' }])
  })

  it('keeps the standalone policy searchable on the full page without diagnostics', () => {
    const features = new Set(allFeatures)
    features.delete('help')
    expect(matchSearchEntries(pageSearchEntries, features, '用户协议')).toEqual([])
    expect(matchSearchEntries(pageSearchEntries, features, '隐私政策')[0]?.setting).toMatchObject({ label: '隐私政策' })
  })

  it('finds only the policy in the local settings available before login even when help is ready', () => {
    const local = new Set(['privacy', 'general'] as const)
    const unavailable = new Set(['deviceData', 'storage'])
    expect(matchSettingTargets(allFeatures, '用户协议', unavailable, local)).toEqual([])
    expect(matchSettingTargets(allFeatures, '隐私政策', unavailable, local)).toMatchObject([{ label: '隐私政策' }])
    expect(matchSettingTargets(allFeatures, '版本报告', unavailable, local)).toMatchObject([{ label: '登录后的版本报告' }])
  })

  it('keeps the global policy and report searchable while sign-in is being restored', () => {
    const features = Object.assign(new Set(allFeatures), { unavailableSettings: new Set(['deviceData', 'storage']) })
    const unavailable = new Set(['terms'])
    const search = (query: string) => matchSearchEntries(pageSearchEntries, features, query, unavailable)
    expect(search('用户协议')).toEqual([])
    expect(search('查看隐私政策')[0]?.setting).toMatchObject({ label: '隐私政策', selector: '.settings-policy' })
    expect(search('版本报告')[0]?.setting).toMatchObject({ label: '登录后的版本报告' })
  })
})

describe('shortcut searches in settings and global search', () => {
  it.each([
    ['只在项目文件夹内写入', 'conversation', 'claudeWritesInsideProject'],
    ['启动时检查新版本', 'updates', 'checkUpdatesOnStart'],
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
