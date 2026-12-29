import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ToolColumn, type ToolColumnProps } from './ToolColumn'
import type { ColumnTool, ToolColumnActions, ToolConversation, ToolProject } from './types'

const ignore = () => undefined
const codex: ColumnTool = { id: 'codex', name: 'Codex', logo: 'openai' }
const required: ToolColumnActions = { onSwitchTool: ignore, onStart: ignore, onOpen: ignore, onShowAll: ignore, onReload: ignore, onOrderChange: ignore, onSearch: ignore }
const everything: ToolColumnActions = {
  ...required, onOpenNativeApp: ignore, onRename: ignore, onPin: ignore, onOpenInNativeApp: ignore, onExport: ignore, onRemove: ignore,
  onStartInProject: ignore, onOpenFolder: ignore, onChooseFolder: ignore, onRenameProject: ignore, onPinProject: ignore, onRemoveProject: ignore,
}
const conversation: ToolConversation = { id: 'one', title: '整理报价单', updatedAt: '2026-12-26T08:00:00.000Z' }
const orders: ToolProject = { id: 'orders', name: '进货表整理', conversations: [conversation], total: 8 }

function render(props: Partial<ToolColumnProps> = {}): string {
  return renderToStaticMarkup(
    <ToolColumn
      tool={codex}
      tools={[codex]}
      back={{ label: '首页', onBack: ignore }}
      list={{ status: 'ready', pinned: [], projects: [orders], recent: [conversation] }}
      order="project"
      activeId="one"
      actions={everything}
      onCollapse={ignore}
      now={() => new Date('2026-12-26T09:00:00.000Z')}
      {...props}
    />,
  )
}

describe('the column of one AI tool', () => {
  it('lists the folder of the open conversation unfolded, with the count of the rest', () => {
    const markup = render()
    expect(markup).toMatch(/class="tool-project-name" aria-expanded="true"/)
    expect(markup).toMatch(/aria-current="page"[^>]*><span class="tool-label">整理报价单/)
    expect(markup).toContain('其余 7 条')
    expect(markup).toContain('打开原版 Codex')
  })

  it('leaves out what the main process cannot do yet instead of showing dead buttons', () => {
    const markup = render({ actions: required })
    expect(markup).not.toContain('打开原版')
    expect(markup).not.toContain('，更多')
  })

  it('gives conversations without a folder no folder menu', () => {
    const markup = render({ list: { status: 'ready', pinned: [], projects: [{ ...orders, name: '未选择文件夹', loose: true }], recent: [conversation] } })
    expect(markup).not.toContain('未选择文件夹，更多')
    expect(markup).toContain('整理报价单，更多')
  })

  it('says so when a folder is gone and still lists its conversations', () => {
    const markup = render({ list: { status: 'ready', pinned: [], projects: [{ ...orders, missing: true }], recent: [conversation] } })
    expect(markup).toContain('不可用')
    expect(markup).toContain('整理报价单')
  })

  it('writes the folder above after projects of one name, for the eye and for a screen reader', () => {
    const projects = [{ ...orders, parentName: '2026' }, { ...orders, id: 'old', parentName: '2025', conversations: [], total: 0 }]
    const markup = render({ list: { status: 'ready', pinned: [], projects, recent: [] } })
    expect(markup).toContain('<span>进货表整理</span><small>2025</small>')
    expect(markup).toContain('aria-label="进货表整理（2025）"')
    expect(markup).toContain('aria-label="进货表整理（2026），更多"')
    expect(render()).not.toContain('<small>')
  })

  it('offers no menu for a group whose project is not known', () => {
    expect(render({ list: { status: 'ready', pinned: [], projects: [{ ...orders, unsorted: true }], recent: [] } })).not.toContain('进货表整理，更多')
  })

  it('shows one mark per row, the most urgent first', () => {
    const list = (extra: Partial<ToolConversation>) => render({ activeId: undefined, list: { status: 'ready', pinned: [], projects: [{ ...orders, conversations: [{ ...conversation, ...extra }], total: 1 }], recent: [] } })
    expect(list({ openInNativeApp: true, unread: true })).toContain('正在 Codex 中打开')
    expect(list({ openInNativeApp: true, unread: true })).not.toContain('有新回答')
    expect(list({ status: 'waiting', openInNativeApp: true })).not.toContain('正在 Codex 中打开')
    expect(list({ unread: true })).toContain('有新回答')
  })

  it('keeps the mark on the selected row until the answer has actually been seen', () => {
    const list: ToolColumnProps['list'] = { status: 'ready', pinned: [], projects: [{ ...orders, conversations: [{ ...conversation, unread: true }], total: 1 }], recent: [] }
    expect(render({ list, activeId: 'one' })).toContain('有新回答')
    expect(render({ activeId: 'one' })).not.toContain('有新回答')
  })

  it('lights the name of the tool when another one waits for the customer', () => {
    const claude: ColumnTool = { id: 'claude', name: 'Claude Code', logo: 'claude-code', status: 'waiting' }
    expect(render({ tools: [codex, claude] })).toMatch(/class="tool-switcher" title="切换 AI 工具" aria-label="Codex" aria-describedby="([^"]+)".*?<span id="\1" class="tool-switcher-others">.*?aria-label="Claude Code 待确认"/)
    expect(render({ tools: [{ ...codex, status: 'waiting' }, { ...claude, status: 'running' }] })).not.toContain('tool-switcher-others')
  })

  it('lists a pinned conversation once when ordered by time', () => {
    const markup = render({ order: 'time', activeId: undefined, list: { status: 'ready', pinned: [conversation], projects: [], recent: [conversation] } })
    expect(markup.match(/class="tool-label">整理报价单/g)).toHaveLength(1)
    expect(markup).toContain('已置顶')
  })

  it('tells reading, a failed read and an empty list apart, and offers to read again only after a failure', () => {
    expect(render({ list: { status: 'loading' } })).toContain('正在读取对话')
    const failed = render({ list: { status: 'failed', problem: '本机的对话列表无法打开' } })
    expect(failed).toContain('对话读取失败')
    expect(failed).toContain('本机的对话列表无法打开')
    expect(failed).toContain('重新读取')
    const stale = render({ order: 'time', activeId: undefined, list: { status: 'ready', problem: '', pinned: [], projects: [], recent: [conversation] } })
    expect(stale).toContain('对话未能更新')
    expect(stale).toContain('重新读取')
    expect(stale).toContain('整理报价单')
    const empty = render({ activeId: undefined, list: { status: 'ready', pinned: [], projects: [], recent: [] } })
    expect(empty).toContain('暂无对话')
    expect(empty).not.toContain('重新读取')
  })
})
