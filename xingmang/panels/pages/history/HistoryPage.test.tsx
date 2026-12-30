import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { HistoryPage } from './HistoryPage'
import type { HistoryEntry } from './history-list'

const entry: HistoryEntry = {
  id: 'one', title: '整理报价单', provider: { id: 'codex', name: 'Codex', logo: 'openai' }, updatedAt: '2026-12-26T08:00:00.000Z',
}

function render(entries: ReadonlyArray<HistoryEntry>): string {
  const ignore = () => undefined
  return renderToStaticMarkup(
    <HistoryPage
      state={{ status: 'ready', entries, hasMore: false }}
      actions={{ onOpen: ignore, onNewConversation: ignore, onReload: ignore, onRename: ignore, onPin: ignore, onExport: ignore, onRemove: ignore }}
      now={() => new Date('2026-12-26T09:00:00.000Z')}
    />,
  )
}

describe('empty history', () => {
  it('explains what stays on this computer only when starting over is available', () => {
    const ignore = () => undefined
    const actions = { onOpen: ignore, onNewConversation: ignore, onReload: ignore, onStartOver: ignore }
    const broken = renderToStaticMarkup(<HistoryPage state={{ status: 'failed', canStartOver: true }} actions={actions} />)
    expect(broken).toContain('旧记录和未发送的草稿仍保留在这台电脑上')
    expect(broken).toContain('列表从空白开始')
    const temporary = renderToStaticMarkup(<HistoryPage state={{ status: 'failed' }} actions={actions} />)
    expect(temporary).not.toContain('重新开始')
    expect(temporary).toContain('重新读取')
    const signIn = renderToStaticMarkup(<HistoryPage state={{ status: 'failed', customerMessage: '请重新登录后查看记录' }} actions={actions} />)
    expect(signIn).toContain('请重新登录后查看记录')
    expect(signIn).not.toContain('重新开始')
  })

  it('says how to start and offers the button right there', () => {
    const markup = render([])
    expect(markup).toContain('暂无对话')
    expect(markup).toContain('在首页写下想做的事，发送后会保存在这里')
    expect(markup).toContain('开始对话')
    expect(render([entry])).not.toContain('开始对话')
  })
})

describe('history rows', () => {
  it('keeps the rows and offers a page retry instead of a spinner when more could not be read', () => {
    const ignore = () => undefined
    const actions = { onOpen: ignore, onNewConversation: ignore, onReload: ignore, onLoadMore: ignore }
    const markup = renderToStaticMarkup(<HistoryPage state={{ status: 'ready', entries: [entry], hasMore: true, loadMoreFailed: true }} actions={actions} />)
    expect(markup).toContain('整理报价单')
    expect(markup).toContain('读取失败')
    expect(markup).toContain('>重试</button>')
    expect(markup).not.toContain('正在读取更早的对话')
    expect(markup).not.toContain('重新开始')
  })

  it('offers the row menu only for entries the conversation service owns', () => {
    expect(render([entry])).toContain('整理报价单，更多')
    const teamwork = render([{ ...entry, menu: false }])
    expect(teamwork).toContain('整理报价单')
    expect(teamwork).not.toContain('更多')
  })
})
