import { describe, expect, it } from 'vitest'
import { samplePlugins, sampleSkills } from '../../fixtures/plugins'
import { addLabel, addedItems, combinedSwitch, filledCategories, installsToToggle, planBundle, readServerConnection, reasonToLook, removableInstalls, searchItems, visibleTabs } from './plugins-state'
import type { ExtensionInstall, ExtensionItem } from './types'

const install = (id: string, change: Partial<ExtensionInstall> = {}): ExtensionInstall => ({ id, toolName: 'Codex', enabled: true, canToggle: true, canRemove: true, ...change })
const withInstalls = (...installs: ExtensionInstall[]): ExtensionItem => ({ ...samplePlugins[1], installs })
const ready = (items: ReadonlyArray<ExtensionItem>) => ({ status: 'ready' as const, items, bundles: [], problems: [] })

describe('plugins state', () => {
  it('leaves out a tab that has nothing to recommend and always keeps the own one', () => {
    expect(visibleTabs(ready([...samplePlugins, ...sampleSkills])).map(({ value }) => value)).toEqual(['plugins', 'skills', 'mine'])
    expect(visibleTabs(ready(samplePlugins)).map(({ value }) => value)).toEqual(['plugins', 'mine'])
    expect(visibleTabs(ready([{ ...sampleSkills[0], listed: false }])).map(({ value }) => value)).toEqual(['mine'])
    expect(visibleTabs({ status: 'loading' }).map(({ value }) => value)).toEqual(['mine'])
  })

  it('only offers categories that have something in them', () => {
    const items = samplePlugins.filter(({ category }) => category === 'development' || category === 'office')
    expect(filledCategories(items).map(({ id }) => id)).toEqual(['office', 'development'])
    expect(filledCategories(items.map((item) => ({ ...item, listed: false })))).toEqual([])
  })

  it('finds by name, summary and tool, and needs every word to match', () => {
    const items = [...samplePlugins, ...sampleSkills]
    expect(searchItems(items, ' GITHUB ').map(({ id }) => id)).toEqual(['github'])
    expect(searchItems(items, 'codex').every(({ installs }) => installs.length > 0)).toBe(true)
    expect(searchItems(items, 'github 日历')).toEqual([])
    expect(addedItems(items, 'plugin').map(({ id }) => id)).toEqual(['lark', 'github', 'chrome'])
  })

  it('drives every copy with one switch and leaves copies it may not touch alone', () => {
    const item = withInstalls(install('a', { enabled: false }), install('b'), install('c', { canToggle: false, canRemove: false }))
    expect(combinedSwitch(item)).toBe(true)
    expect(installsToToggle(item, false)).toEqual(['b'])
    expect(installsToToggle(item, true)).toEqual(['a'])
    expect(removableInstalls(item)).toEqual(['a', 'b'])
    // 工具自带的那份开着，也不能让客户以为关掉的那份还开着。
    expect(combinedSwitch(withInstalls(install('a', { enabled: false }), install('c', { canToggle: false })))).toBe(false)
    expect(combinedSwitch(withInstalls(install('c', { canToggle: false })))).toBeNull()
  })

  it('names the tools that are still missing once some of them have it', () => {
    const missing = { ...withInstalls(install('a')), addsTo: ['Claude Code', 'Grok'] }
    expect(addLabel(missing)).toBe('添加到 Claude Code、Grok')
    expect(addLabel({ ...missing, busy: true })).toBe('添加到 Claude Code、Grok')
    expect(addLabel({ ...missing, installs: [] })).toBe('添加')
    expect(addLabel({ ...missing, installs: [], needsFolder: true })).toBe('选择文件夹并添加')
    expect(addLabel({ ...missing, installs: [], busy: true })).toBe('正在添加')
  })

  it('does not tell customers to install tools when a bundle is blocked by an incomplete list', () => {
    const blocked = { ...samplePlugins[1], addsTo: [] }
    expect(reasonToLook(blocked, true)).toContain('重新读取')
    expect(planBundle({ itemIds: [blocked.id] }, [blocked], true).toLook[0].reason).toContain('重新读取')
    expect(reasonToLook(blocked)).toBe('请先安装能使用它的工具')
  })

  it('leaves everything that needs a look out of adding a whole bundle', () => {
    const [plain, cautious, unusable, folder] = samplePlugins.filter(({ installs }) => installs.length === 0)
    const added = withInstalls(install('a'))
    const items = [
      plain, added,
      { ...cautious, caution: '会在您的电脑上运行' },
      { ...unusable, addsTo: [] },
      { ...folder, needsFolder: true },
    ]
    const itemIds = items.map(({ id }) => id)
    const plan = planBundle({ itemIds }, items)
    expect(plan.ready).toEqual([plain.id])
    expect(plan.toLook.map(({ item, reason }) => [item.id, reason])).toEqual([
      [cautious.id, '会在您的电脑上运行'],
      [unusable.id, '请先安装能使用它的工具'],
      [folder.id, '添加时需要选择文件夹'],
    ])
    expect(reasonToLook(plain)).toBeNull()
    expect(planBundle({ itemIds }, items.map((item) => ({ ...item, busy: true })))).toEqual({ ready: [], toLook: [] })
    expect(planBundle({ itemIds: ['nobody'] }, items)).toEqual({ ready: [], toLook: [] })
  })

  it('checks a server before anything is sent', () => {
    expect(readServerConnection(' my-docs ', ' https://docs.example.com/mcp ')).toEqual({ name: 'my-docs', url: 'https://docs.example.com/mcp' })
    for (const [name, url, field] of [
      ['', 'https://docs.example.com', 'name'],
      ['我的文档', 'https://docs.example.com', 'name'],
      ['--scope', 'https://docs.example.com', 'name'],
      ['a b', 'https://docs.example.com', 'name'],
      ['docs', '', 'url'],
      ['docs', 'docs.example.com', 'url'],
      ['docs', 'http://docs.example.com', 'url'],
      ['docs', 'https://me:secret@docs.example.com', 'url'],
    ]) expect(readServerConnection(name, url)).toMatchObject({ field })
  })
})
