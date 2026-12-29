import { describe, expect, it } from 'vitest'
import { allFeatures, firstReleaseFeatures } from '../fixtures/open-features'
import { searchEntries } from '../fixtures/shell'
import { pageSearchEntries } from './navigation'
import { describeSearch, matchSearchEntries } from './SearchDialog'

describe('search matching', () => {
  it('shows the first seven entries before anything is typed', () => {
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '  ')).toEqual(pageSearchEntries.slice(0, 7))
  })

  it('matches names without caring about case, and hidden keywords', () => {
    expect(matchSearchEntries(pageSearchEntries, allFeatures, 'bot').map(({ id }) => id)).toEqual(['bots'])
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '安装').map(({ id }) => id)).toEqual(['agents'])
    expect(matchSearchEntries(pageSearchEntries, allFeatures, '不存在')).toEqual([])
  })

  it('finds settings only when the settings dialog is available', () => {
    expect(matchSearchEntries(pageSearchEntries, allFeatures, ' 设置 ').map(({ id }) => id)).toEqual(['settings'])
    expect(matchSearchEntries(pageSearchEntries, firstReleaseFeatures, '设置')).toEqual([])
  })

  it('never finds a page that is not open yet', () => {
    expect(matchSearchEntries(searchEntries, firstReleaseFeatures, '').map(({ label }) => label)).toEqual(['首页', '历史对话', '陶艺课预约', '每日销售报表', '竞品价格表', '订单表格', '记账小工具'])
    expect(matchSearchEntries(searchEntries, firstReleaseFeatures, '画布')).toEqual([])
    expect(matchSearchEntries(searchEntries, new Set(), '').map(({ id }) => id)).toEqual(['home'])
  })

  it('only offers to search what can be found', () => {
    expect(describeSearch(allFeatures)).toBe('搜索页面、设置和对话')
    expect(describeSearch(firstReleaseFeatures)).toBe('搜索页面和对话')
    expect(describeSearch(new Set())).toBe('搜索页面')
  })
})
