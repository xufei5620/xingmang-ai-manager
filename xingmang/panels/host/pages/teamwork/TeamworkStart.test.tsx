import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { emptyChatState, type ChatSession, type ChatSessionState } from '../../chat/chat-session'
import { toComposerProvider } from '../../chat/provider-options'
import { createFakeProvider } from '../../fake-bridge'
import { TeamworkStart } from './TeamworkStart'

const report = { id: 'report', name: '周报整理', summary: '整理一周的工作' }

function render(change: Partial<ChatSessionState>): string {
  const provider = toComposerProvider(createFakeProvider('codex'))
  const state = { ...emptyChatState, catalog: 'ready' as const, providers: [provider], providerId: provider.id, homeText: '做周报', ...change }
  return renderToStaticMarkup(
    <TeamworkStart chat={{} as ChatSession} state={state} entrance={{ items: [], start: async () => undefined, open: () => undefined }} back={{ label: '应用中心', shortcut: 'Alt ←', onBack: () => undefined }} />,
  )
}

describe('teamwork start', () => {
  it('shows a skill chosen on the home page and asks to remove it, instead of dropping it silently', () => {
    const page = render({ homeSkills: [report] })
    expect(page).toContain('周报整理')
    expect(page).toContain('多 AI 分工暂不支持使用技能')
  })

  it('says what did not come back with the words, like the home page does', () => {
    const page = render({ homeMissing: [{ kind: 'attachment', name: '销售表.xlsx' }] })
    expect(page).toContain('附件“销售表.xlsx”没有保留')
    expect(page).toContain('知道了')
  })

  it('can start as soon as no skill is chosen', () => {
    expect(render({})).not.toContain('暂不支持')
  })
})
