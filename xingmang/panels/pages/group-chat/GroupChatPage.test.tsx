import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { emptyFollowUpDraft, groupChatFixtures, groupChatMembers, groupChatProjects, groupChatUndrawnFixtures, samplePicture, sampleRoundTexts, sampleVersionFiles, type GroupChatFixture } from '../../fixtures/group-chat'
import { allFeatures } from '../../fixtures/open-features'
import { UndoReport } from './GroupChatDialogs'
import { GroupChatPage } from './GroupChatPage'
import type { GroupChatActions, GroupChatFollowUpDraft } from './types'

function doNothing() {}

const actions: GroupChatActions = {
  onNew: doNothing, onOpenGroup: doNothing, onDraftChange: doNothing, onBrowseFolder: doNothing, onUpload: doNothing, onPasteFiles: doNothing, onStart: doNothing,
  onCancelStart: doNothing, onFollowUpDraftChange: doNothing, onFollowUp: doNothing, onResume: doNothing, onStop: doNothing, onRespond: doNothing, onSelectVersion: doNothing,
  onPreviewAdoption: doNothing, onBrowseDestination: doNothing, onAdopt: doNothing, onUndo: doNothing, onKeepAsIs: doNothing, onRequestDelete: doNothing, onDelete: doNothing,
  onDialogClose: doNothing, onOpenFolder: doNothing, onOpenProjectFile: doNothing, onOpenVersionFile: doNothing, onCopy: doNothing, onOpenLink: doNothing, onVoice: doNothing,
}

function draw({ dialog: _dialog, ...fixture }: GroupChatFixture, followUpDraft: GroupChatFollowUpDraft = emptyFollowUpDraft, unreadable = 0): string {
  return renderToStaticMarkup(
    <GroupChatPage {...actions} {...fixture} dialog={null} openFeatures={allFeatures} back={{ label: '应用中心', onBack: doNothing }} members={groupChatMembers} projects={groupChatProjects} voice={{ status: 'ready' }} followUpDraftOf={() => followUpDraft} unreadable={unreadable} pictureOf={(_groupId, { providerId }, device) => samplePicture(providerId, device)} filesOf={() => sampleVersionFiles} answersOf={(_groupId, round) => sampleRoundTexts[round]} />,
  )
}

function card(html: string, name: string): string {
  return html.split('<section').find((part) => part.includes(`aria-label="${name}"`))?.split('</section>')[0] ?? ''
}

describe('GroupChatPage', () => {
  it('shows a pending start and locks its draft and send button', () => {
    const fixture = groupChatFixtures.drafting
    const sending = { ...fixture, draft: { ...fixture.draft, text: '做网页' }, starting: true }
    const html = draw(sending)
    expect(html).toContain('正在发送')
    expect(html).toMatch(/<textarea[^>]*(?:readOnly|disabled)[^>]*>做网页/)
    expect(html).toMatch(/<button[^>]*class="composer-send"[^>]*disabled/)
    expect(draw(fixture)).not.toContain('正在发送')
  })

  it('says a stop was not confirmed in a plain chat too, and offers to stop again', () => {
    const { groups: [group], ...rest } = groupChatFixtures.done
    const members = group.members.map((member, index) => index === 0 ? { ...member, state: 'stopping' as const, stopUnconfirmed: true } : member)
    const html = draw({ ...rest, groups: [{ ...group, presentation: 'answers', members }] })
    expect(html).toContain('未确认停止')
    expect(html).toContain('再次停止')
    expect(html).not.toContain('正在停止')
  })

  it('keeps every question with its own answers, and says which earlier one was not finished', () => {
    const rounds = draw(groupChatUndrawnFixtures.rounds).split('class="group-chat-round"').slice(1)
    expect(rounds).toHaveLength(3)
    expect(rounds[0]).toMatch(/撰写母亲节贺卡文案.*妈，花会谢，我会常回来。.*晚餐由我来准备/s)
    expect(rounds[1]).toMatch(/改短一些，不超过 20 个字.*妈，花会谢，我常回来。.*已停止/s)
    expect(rounds[1]).not.toContain('Claude Code')
    expect(rounds[2]).toMatch(/再写一句适合发朋友圈的.*DeepSeek 的第三轮回复.*Claude Code 的第三轮回复/s)
  })

  it('writes the question that the versions shown were made for, and offers the earlier ones', () => {
    const html = draw(groupChatUndrawnFixtures.versionRounds)
    expect(html).toContain('<span class="group-chat-request" title="再写一句适合发朋友圈的">')
    expect(html).toContain('全部问答')
    // 这次没问到它，摆着的还是第一句做的那一版，写明是哪一句。
    expect(card(html, 'Claude Code')).toContain('<small title="撰写母亲节贺卡文案">')
    expect(card(html, 'Codex')).toContain('<small title="再写一句适合发朋友圈的">')
    expect(draw(groupChatFixtures.done)).not.toContain('全部问答')
  })

  it('says a secret file was left out only when it really was', () => {
    const { groups: [group], inspection, ...rest } = groupChatFixtures.preparing
    const preparing = (secretFilesIncluded: boolean) => draw({ ...rest, groups: [{ ...group, secretFilesIncluded }], inspection: inspection && { ...inspection, secretFiles: ['.env'] } })
    expect(preparing(false)).toMatch(/未包含：[^<]*\.env/)
    expect(preparing(true)).not.toContain('.env')
  })

  it('shows an AI-made page only as a picture, never as a page', () => {
    const html = draw(groupChatFixtures.done)
    expect(html).toContain('alt="Codex 做的网页"')
    expect(html).not.toMatch(/<iframe|<webview|srcdoc/i)
  })

  it('keeps the finished versions usable when one member fails', () => {
    const html = draw(groupChatFixtures.failed)
    expect(card(html, 'Grok')).toContain('重试')
    expect(card(html, 'Grok')).toContain('模型服务繁忙')
    expect(card(html, 'DeepSeek')).toContain('采用此版本')
  })

  it('puts the request where the input box was, with only deny and allow once', () => {
    const html = draw(groupChatUndrawnFixtures.awaiting)
    expect(html).toContain('1 / 2')
    expect(html).toContain('拒绝')
    expect(html).toContain('允许一次')
    expect(html).not.toContain('补充修改要求')
    expect(card(html, 'Codex')).toContain('待确认')
  })

  it('offers to finish the restore and nothing to adopt after a write broke off', () => {
    const html = draw(groupChatUndrawnFixtures.unrestored)
    expect(html).toContain('index.html、价目表.xlsx 等 3 个文件可能正在使用，请关闭后重试')
    expect(html).toContain('重试')
    expect(html).not.toContain('采用此版本')
  })

  it('offers to restore the folder left behind without blocking the one in use now', () => {
    const html = draw(groupChatUndrawnFixtures.earlierFolder)
    expect(html).toContain('“花店素材”上次写入未完成，2 个文件尚未改回写入前的内容')
    expect(html).toContain('改回写入前</button>')
    expect(html).toContain('保留现状</button>')
    expect(html).not.toContain('重试')
    expect(draw(groupChatUndrawnFixtures.unrestored)).not.toContain('保留现状')
  })

  it('lets a version that was already adopted be saved again once its folder is gone', () => {
    const { groups: [group], ...rest } = groupChatFixtures.adopted
    const shown = (missing: boolean) => draw({ ...rest, groups: [{ ...group, folder: { ...group.folder, missing } }] })
    expect(shown(true)).toContain('保存到新文件夹')
    expect(shown(false)).not.toContain('保存到新文件夹')
  })

  it('neither adopts nor resends a member that may still be running', () => {
    const html = draw(groupChatUndrawnFixtures.stopped)
    expect(card(html, 'Claude Code')).toContain('再次停止')
    expect(card(html, 'Claude Code')).not.toMatch(/采用|继续<|重试/)
    expect(card(html, 'DeepSeek')).toContain('继续')
  })

  it('shows what is attached to a follow-up, and keeps the words the page was given', () => {
    const html = draw(groupChatFixtures.done, { text: '换成蓝色', attachments: [{ id: 'one', name: '门头.jpg', icon: 'image' }] })
    expect(html).toContain('aria-label="移除 门头.jpg"')
    expect(html).toContain('value="换成蓝色"')
  })

  it('bills only the members that will really be asked', () => {
    expect(draw(groupChatFixtures.done)).toContain('3 个 AI 分别计费')
    // 停稳了两家，还有一家没确认停下：只会问停稳的那两家。
    const { stopped } = groupChatUndrawnFixtures
    const groups = stopped.groups.map((group) => ({ ...group, members: group.members.map((member) => member.state === 'stopping' ? { ...member, state: 'stopped' as const } : member) }))
    expect(draw({ ...stopped, groups })).toContain('2 个 AI 分别计费')
  })

  it('says so when a group could not be read', () => {
    expect(draw(groupChatFixtures.done, emptyFollowUpDraft, 2)).toContain('2 个群聊暂时无法读取')
  })

  it('offers the newer version of the member that was adopted earlier', () => {
    expect(card(draw(groupChatUndrawnFixtures.newVersion), 'Codex')).toContain('采用新版本')
  })

  it('shows what an adopted member answered even when no new version came of it', () => {
    const [group, ...others] = groupChatFixtures.adopted.groups
    const answered = { ...group, members: group.members.map((member) => member.providerId === 'codex' ? { ...member, answer: '营业时间写在页面最下面。' } : member) }
    const html = card(draw({ ...groupChatFixtures.adopted, groups: [answered, ...others] }), 'Codex')
    expect(html).toContain('营业时间写在页面最下面。')
  })

  it('shows what the plan says before offering to carry it out', () => {
    const html = draw(groupChatUndrawnFixtures.planned)
    expect(html).toContain('先做首页，再做价目表')
    expect(html.indexOf('先做首页')).toBeLessThan(html.indexOf('开始执行'))
  })

  it('shows a words-only reply to copy and other results as a file list', () => {
    const html = draw(groupChatUndrawnFixtures.mixed)
    expect(card(html, 'DeepSeek')).toContain('复制')
    expect(card(html, 'Grok')).toContain('还有 1 个')
  })
})

describe('UndoReport', () => {
  it('offers to retry the files that could not be undone', () => {
    const blocked = renderToStaticMarkup(<UndoReport restored={5} kept={[]} blocked={['价目表.xlsx']} onOpenFile={doNothing} onRetry={doNothing} onClose={doNothing} />)
    expect(blocked).toContain('已撤销 5 个文件，1 个未撤销')
    expect(blocked).toContain('重试')
    const kept = renderToStaticMarkup(<UndoReport restored={5} kept={['订花.html']} blocked={[]} onOpenFile={doNothing} onRetry={doNothing} onClose={doNothing} />)
    expect(kept).not.toContain('重试')
  })
})
