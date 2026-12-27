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

describe('history rows', () => {
  it('offers the row menu only for entries the conversation service owns', () => {
    expect(render([entry])).toContain('整理报价单，更多')
    const teamwork = render([{ ...entry, menu: false }])
    expect(teamwork).toContain('整理报价单')
    expect(teamwork).not.toContain('更多')
  })
})
