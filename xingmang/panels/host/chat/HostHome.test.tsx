import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { uiOk, type ChatDraft } from '../../../core/index'
import { createFakeBridge, createFakeCatalog, createFakeProvider, settle } from '../fake-bridge'
import { defaultHostHeroPreferences } from '../host-state'
import { createTeamworkStartDraftKeeper } from '../pages/teamwork/start-draft'
import { createTeamworkStarter } from '../pages/teamwork/start-teamwork'
import { createChatSession } from './chat-session'
import { HostHome } from './HostHome'

const home = { conversationId: null, text: '整理周报' } as const

async function openHome(drafts: readonly ChatDraft[], siteId: 'xm' | 'api' = 'xm') {
  const notify = vi.fn()
  const { bridge } = createFakeBridge({ chat: {
    listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex')])),
    listDrafts: async () => uiOk({ owner: { siteId, userId: 7 }, maxTextLength: 200, drafts }),
    saveDraft: async () => uiOk({ kept: true }),
  } })
  const chat = createChatSession({ chat: bridge.chat, createId: () => 'id', now: () => new Date(0), notify })
  const starter = createTeamworkStarter({ chat, draft: createTeamworkStartDraftKeeper(), notify })
  chat.signIn(`${siteId}:7`)
  await settle()
  function draw(available = true) {
    return renderToStaticMarkup(
      <HostHome chat={chat} state={chat.getState()} platform="windows" dark={false} hero={defaultHostHeroPreferences}
        firstRun={null} openFeatures={new Set(available ? ['teamwork'] : [])} teamworkStarter={starter}
        startTeamwork={available ? async () => undefined : undefined}
        onHeroChange={vi.fn()} onOpenConversation={vi.fn()} onOpenPending={vi.fn()} onNotify={notify}
        onOpenTeamwork={vi.fn()} onOpenAgents={vi.fn()} onOpenSkills={vi.fn()} />,
    )
  }
  return { chat, starter, draw }
}

describe('home draft delivery mode', () => {
  it.each(['xm', 'api'] as const)('keeps the ordinary chat hint through edits and folder confirmation on %s', async site => {
    const { chat, starter, draw } = await openHome([{ ...home, extras: [{ kind: 'folder', name: '周报' }] }], site)
    expect(chat.getState().homeMissing).toHaveLength(1)
    expect(draw()).toMatch(/role="status"[^>]*>[^<]*普通对话[^<]*多 AI 分工/)
    chat.dismissMissing(null)
    chat.setHomeText(home.text + '，按日期排')
    expect(draw()).toContain('普通对话')
    starter.setHomeTeamwork(true)
    expect(draw()).not.toContain('普通对话')
    starter.setHomeTeamwork(false)
    expect(draw()).toContain('普通对话')
    expect(draw(false)).not.toContain('多 AI 分工')
  })

  it('retires the hint on clearing and changing accounts even for identical new words', async () => {
    const { chat, draw } = await openHome([home])
    expect(draw()).toContain('普通对话')
    chat.signIn('xm:8')
    await settle()
    chat.setHomeText(home.text)
    expect(draw()).not.toContain('普通对话')
    chat.signIn('xm:7')
    await settle()
    expect(draw()).toContain('普通对话')
    chat.setHomeText('')
    chat.setHomeText(home.text)
    expect(draw()).not.toContain('普通对话')
  })

  it('leaves fresh home text alone when only a conversation has saved words', async () => {
    const { chat, draw } = await openHome([{ ...home, conversationId: 'other' }])
    chat.setHomeText(home.text)
    expect(draw()).not.toContain('普通对话')
  })
})
