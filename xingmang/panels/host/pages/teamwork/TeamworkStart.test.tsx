import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatProviderAvailability } from '../../../../core/chat-contract'
import type { TeamworkListItem } from '../../../../core/teamwork-contract'
import { emptyChatState, type ChatSession, type ChatSessionState } from '../../chat/chat-session'
import { emptyChoice, toComposerProvider } from '../../chat/provider-options'
import { createFakeProvider } from '../../fake-bridge'
import type { TeamworkStartDraftKeeper, TeamworkStartDraftState } from './start-draft'
import { TeamworkStart } from './TeamworkStart'

const report = { id: 'report', name: '周报整理', summary: '整理一周的工作' }

function draftWith(change: Partial<TeamworkStartDraftState>): TeamworkStartDraftKeeper {
  const state: TeamworkStartDraftState = { text: '做周报', folder: null, changes: {}, reading: false, ...change }
  return { getState: () => state, subscribe: () => () => undefined } as Partial<TeamworkStartDraftKeeper> as TeamworkStartDraftKeeper
}

function render(change: Partial<ChatSessionState>, availability: ChatProviderAvailability = 'ready', items: TeamworkListItem[] = [], draft: Partial<TeamworkStartDraftState> = {}): string {
  const provider = toComposerProvider(createFakeProvider('codex', { availability }))
  const state = { ...emptyChatState, catalog: 'ready' as const, providers: [provider], providerId: provider.id, ...change }
  return renderToStaticMarkup(
    <TeamworkStart chat={{} as ChatSession} state={state} entrance={{ items, draft: draftWith(draft), start: async () => undefined, open: () => undefined }} back={{ label: '应用中心', shortcut: 'Alt ←', onBack: () => undefined }} onNotify={() => undefined} onOpenAgents={() => undefined} />,
  )
}

describe('teamwork start', () => {
  it('prefers the last working coordinator and skips a more recent refusal even if still listed as ready', () => {
    const providers = [toComposerProvider(createFakeProvider('codex')), toComposerProvider(createFakeProvider('claude'))]
    const last: TeamworkListItem = { teamworkId: '1', conversationId: 'one', title: '甲', status: 'completed', folderName: '旧目录', updatedAt: '2026-12-27T01:00:00Z', coordinatorProviderId: 'claude' }
    const refusal: TeamworkListItem = { ...last, teamworkId: '2', conversationId: 'two', updatedAt: '2026-12-28T01:00:00Z', status: 'plan-failed', coordinatorRejected: true }
    expect(render({ providers }, 'ready', [last])).toContain(`切换 AI，当前：${providers[1].name}`)
    expect(render({ providers, providerId: 'claude' }, 'ready', [last, refusal])).toContain(`切换 AI，当前：${providers[0].name}`)
    expect(render({ providers: [providers[1]], providerId: 'claude' }, 'ready', [refusal])).toContain('选择 AI')
  })

  it('does not suggest either coordinator after consecutive refusals in one team', () => {
    const providers = [toComposerProvider(createFakeProvider('codex')), toComposerProvider(createFakeProvider('claude'))]
    const failed = { teamworkId: '1', conversationId: 'one', title: '甲', status: 'plan-failed' as const, folderName: '目录', updatedAt: '2026-12-28T01:00:00Z', coordinatorProviderId: 'claude', coordinatorRejected: true, rejectedCoordinatorIds: ['codex', 'claude'] }
    expect(render({ providers }, 'ready', [failed])).toContain('选择 AI')
    const success = { ...failed, teamworkId: '2', conversationId: 'two', updatedAt: '2026-12-28T02:00:00Z', status: 'awaiting-start' as const, coordinatorRejected: false, rejectedCoordinatorIds: [] }
    expect(render({ providers }, 'ready', [failed, success])).toContain('切换 AI，当前：Claude Code')
  })

  it('shows nothing that was written or chosen on the home page', () => {
    const page = render({ homeText: '首页写着的', homeSkills: [report], homeMissing: [{ kind: 'attachment', name: '销售表.xlsx' }], creating: true })
    expect(page).toContain('做周报')
    for (const other of ['首页写着的', '周报整理', '销售表.xlsx', '正在新建对话']) expect(page).not.toContain(other)
  })

  it('names the folder that came back after a restart even though the home page does not know it', () => {
    expect(render({}, 'ready', [], { folder: { folderId: 'again', name: '销售数据' } })).toContain('销售数据')
  })

  it('blocks sending while the saved words are read and until a missing folder is acknowledged', () => {
    const choices = { codex: { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask' } } as const
    const disabled = /class="composer-send"[^>]*disabled/
    expect(render({ choices })).not.toMatch(disabled)
    const missing = render({ choices }, 'ready', [], { missingFolder: '工作' })
    expect(missing).toContain('知道了')
    expect(missing).toContain('请先重新选择，不需要时可点“知道了”')
    expect(missing).toMatch(disabled)
    const reading = render({ choices }, 'ready', [], { text: '', reading: true })
    expect(reading).toContain('inert')
    expect(reading).toMatch(disabled)
  })

  it('leads to the place where the chosen AI can be installed, and only when that helps', () => {
    expect(render({}, 'not-installed')).toContain('去安装')
    expect(render({})).not.toContain('去安装')
    expect(render({}, 'unsupported-on-platform')).not.toContain('去安装')
  })

  it('says what the chosen AI does before anything is started', () => {
    expect(render({})).toContain('由输入框里选的 AI 拆任务、列清单，确认后开始')
  })
})
