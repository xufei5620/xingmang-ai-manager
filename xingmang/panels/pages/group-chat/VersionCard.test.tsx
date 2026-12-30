import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createMockGroupChatMember, createMockGroupChatView } from '../../../core/mocks/group-chat-mock'
import type { GroupChatMemberView, GroupChatView } from '../../../core/group-chat-contract'
import { groupChatUndrawnFixtures, sampleVersionFiles } from '../../fixtures/group-chat'
import { VersionCard, type VersionCardLayout } from './VersionCard'

function doNothing() {}

function card(change: Partial<GroupChatMemberView>, layout: VersionCardLayout = 'plain', groupChange: Partial<GroupChatView> = {}) {
  const member = createMockGroupChatMember('codex', change)
  const group = createMockGroupChatView({ members: [member], ...groupChange })
  return renderToStaticMarkup(
    <VersionCard
      group={group} member={member} layout={layout} device="desktop" picture={{ status: 'none' }} files={sampleVersionFiles} switchable={[]}
      onReplyClose={doNothing} onDeviceChange={doNothing} onZoom={doNothing} onAdopt={doNothing} onUseColors={doNothing}
      onReselect={doNothing} onKeepAdopted={doNothing} onSelectVersion={doNothing} onOpenFolder={doNothing} onOpenFile={doNothing}
      onStop={doNothing} onResume={doNothing} onShowRequest={doNothing} onCopy={doNothing}
    />,
  )
}

describe('Group chat version actions', () => {
  const { versions } = groupChatUndrawnFixtures.versionRounds.groups[0].members[0]

  it('explains an older stopped follow-up with a reply and keeps Continue on its adopted card', () => {
    const html = card({
      state: 'stopped', round: 2, currentVersion: 1, hasProgress: true, failure: null, answer: '我会把标题改为红色。',
    }, 'featured', { adoption: { providerId: 'codex', version: 1 } })
    expect(html).toContain('已收到部分回复，未生成新版本')
    expect(html).toContain('>继续</button>')
    expect(html).not.toContain('采用新版本')
  })

  it.each(['failed', 'stopped', 'interrupted'] as const)('offers the completed files after the second round is %s', (state) => {
    const html = card({ state, round: 2 })
    expect(html).toContain('采用第 1 版')
    expect(html).toContain('继续')
    expect(html).not.toContain('全屏预览')
    const aside = card({ state, round: 2 }, 'aside', { adoption: { providerId: 'claude', version: 1 } })
    expect(aside).toContain('改用第 1 版')
  })

  it.each(['plain', 'aside', 'zoomed', 'featured'] as const)('shows the current and earlier versions in %s cards', (layout) => {
    const html = card({ versions, currentVersion: 2 }, layout)
    expect(html).toMatch(/aria-checked="false" aria-label="版本 1"/)
    expect(html).toMatch(/aria-checked="true" aria-label="版本 2"/)
  })

  it('keeps the adoption checks when unfinished work is visible', () => {
    const failed = { state: 'failed', round: 2 } as const
    expect(card({ ...failed, versions: [], currentVersion: null })).not.toContain('采用')
    expect(card({ ...failed, stopUnconfirmed: true })).not.toContain('采用')
    expect(card({ state: 'running' })).not.toContain('采用')
    expect(card(failed, 'plain', { unrestoredFiles: ['稿件.txt'] })).not.toContain('采用')
    expect(card(failed, 'plain', { adoption: { providerId: 'codex', version: 1 } })).toContain('已采用')
  })
})
