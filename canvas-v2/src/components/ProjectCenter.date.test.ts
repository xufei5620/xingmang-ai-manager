import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ProjectCenter } from './ProjectCenter'

// 桌面创作界面走查第 9 条：「最近打开」原来跟着系统语言排，英文系统上是「12/9/2026, 8:08:20 PM」。
// 运行历史早就固定成中文格式、24 小时制（RunInspector.runDateTime），这里照它。CI 和云端容器是英文环境，旧代码在这里会红。
describe('ProjectCenter dates', () => {
  it('shows when a project was last opened in one Chinese 24-hour format, whatever the system language', () => {
    const html = renderToStaticMarkup(createElement(ProjectCenter, {
      projects: [{ id: 'poster', name: '海报项目', createdAt: '2026-12-09T12:00:00.000Z', updatedAt: '2026-12-09T12:00:00.000Z', lastOpenedAt: '2026-12-09T12:08:20.000Z', nodeCount: 4, assetCount: 1, workspaceConfigured: true, workspaceStatus: 'ready' }],
      loading: false, error: null, onCreate: async () => true, onOpen: () => undefined, onRename: async () => true, onDuplicate: async () => true, onSetArchived: async () => true,
    }))
    const shown = /最近打开 ([^<]+)</.exec(html)?.[1]
    expect(shown).toBe(new Date('2026-12-09T12:08:20.000Z').toLocaleString('zh-CN', { hour12: false }))
    expect(shown).toMatch(/^2026\/12\/\d{1,2} \d{1,2}:\d{2}:\d{2}$/)
  })
})
