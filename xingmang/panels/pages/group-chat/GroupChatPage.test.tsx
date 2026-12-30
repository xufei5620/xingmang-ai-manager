import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { emptyFollowUpDraft, groupChatFixtures, groupChatMembers, groupChatProjects, groupChatUndrawnFixtures, samplePicture, sampleRoundTexts, sampleVersionFiles, type GroupChatFixture } from '../../fixtures/group-chat'
import { allFeatures } from '../../fixtures/open-features'
import { UndoConfirmation, UndoReport } from './GroupChatDialogs'
import { GroupChatPage } from './GroupChatPage'
import { GroupChatRounds } from './GroupChatRounds'
import type { GroupChatActions, GroupChatFollowUpDraft, GroupChatPageProps } from './types'

function doNothing() {}

const actions: GroupChatActions = {
  onNew: doNothing, onOpenGroup: doNothing, onDraftChange: doNothing, onBrowseFolder: doNothing, onUpload: doNothing, onPasteFiles: doNothing, onDropFiles: doNothing, onStart: doNothing,
  onCancelStart: doNothing, onFollowUpDraftChange: doNothing, onFollowUp: doNothing, onResume: doNothing, onStop: doNothing, onRespond: doNothing, onSelectVersion: doNothing,
  onPreviewAdoption: doNothing, onDropAdoptionPreview: doNothing, onBrowseDestination: doNothing, onAdopt: doNothing, onUndo: doNothing, onConfirmUndo: doNothing, onKeepAsIs: doNothing, onRequestDelete: doNothing, onDelete: doNothing,
  onDialogClose: doNothing, onOpenFolder: doNothing, onOpenProjectFile: doNothing, onOpenVersionFile: doNothing, onCopy: doNothing, onOpenLink: doNothing, onVoice: doNothing,
}

function draw({ dialog: _dialog, ...fixture }: GroupChatFixture & Pick<GroupChatActions, 'onRecharge'>, followUpDraft: GroupChatFollowUpDraft = emptyFollowUpDraft, unreadable = 0, answersOf: GroupChatPageProps['answersOf'] = (_groupId, round) => sampleRoundTexts[round]): string {
  return renderToStaticMarkup(
    <GroupChatPage {...actions} {...fixture} dialog={null} openFeatures={allFeatures} back={{ label: '应用中心', onBack: doNothing }} members={groupChatMembers} projects={groupChatProjects} voice={{ status: 'ready' }} followUpDraftOf={() => followUpDraft} unreadable={unreadable} pictureOf={(_groupId, { providerId }, device) => samplePicture(providerId, device)} filesOf={() => sampleVersionFiles} answersOf={answersOf} />,
  )
}

function card(html: string, name: string): string {
  return html.split('<section').find((part) => part.includes(`aria-label="${name}"`))?.split('</section>')[0] ?? ''
}

describe('GroupChatPage', () => {
  it.each(['versions', 'answers'] as const)('keeps the unconfirmed send warning beside a stopped reply in %s', (presentation) => {
    const { groups: [group], ...rest } = groupChatFixtures.done
    const failure = { code: 'SEND_UNCONFIRMED', customerMessage: '上次发送未确认，可能已扣费。继续会带上原话和附件，可能重复发送，请先核对内容和用量', retryable: false }
    const [first, second, third] = group.members
    const stopped = { ...first, state: 'stopped' as const, hasProgress: true, stopUnconfirmed: false, failure }
    const withoutVersion = { ...second, state: 'stopped' as const, versions: [], currentVersion: null, hasProgress: true, stopUnconfirmed: false, failure }
    const confirmed = { ...third, state: 'stopped' as const, failure: null }
    const html = draw({ ...rest, groups: [{ ...group, presentation, members: [stopped, withoutVersion, confirmed] }] })
    const [, one, two, three] = html.split('data-provider="')
    for (const reply of [one, two]) {
      expect(reply).toContain('已停止')
      expect(reply).toContain(failure.customerMessage)
      expect(reply).toContain('>继续</button>')
    }
    expect(three).toContain('已停止')
    expect(three).not.toContain(failure.customerMessage)
  })

  it.each(['versions', 'answers'] as const)('offers recharge only to members with a balance failure in %s and keeps manual recovery', (presentation) => {
    const { groups: [group], ...rest } = groupChatFixtures.done
    const [first, second, third] = group.members
    const failure = { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足', retryable: true }
    const members = [
      { ...first, state: 'failed' as const, hasProgress: false, failure },
      { ...second, state: 'failed' as const, versions: [], currentVersion: null, hasProgress: false, failure },
      { ...third, state: 'failed' as const, hasProgress: false, failure: { ...failure, code: 'SUBSCRIPTION_LIMIT', customerMessage: '订阅额度已用完' } },
    ]
    const fixture = { ...rest, groups: [{ ...group, members, presentation }] }
    expect(draw(fixture)).not.toContain('>充值</button>')
    const html = draw({ ...fixture, onRecharge: doNothing })
    const [withVersion, withoutVersion, subscription] = html.split('data-provider="').slice(1)
    expect(withVersion).toContain('>充值</button>')
    expect(withVersion).toContain('>重试</button>')
    expect(withoutVersion).toContain('>充值</button>')
    expect(withoutVersion).toContain('>重试</button>')
    expect(subscription).not.toContain('>充值</button>')
    const partial = members.map((member) => ({ ...member, hasProgress: true }))
    const continued = draw({ ...rest, onRecharge: doNothing, groups: [{ ...group, presentation, members: partial }] })
    expect(continued).toContain('>继续</button>')
    expect(continued).not.toContain('>充值</button>')
    const stopping = members.map((member) => ({ ...member, state: 'stopping' as const, stopUnconfirmed: true }))
    const blocked = draw({ ...rest, onRecharge: doNothing, groups: [{ ...group, presentation, members: stopping }] })
    expect(blocked).toContain('>再次停止</button>')
    expect(blocked).not.toContain('>充值</button>')
  })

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

  it('offers one read retry per failed round, without retrying empty, pending or current replies', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.rounds
    const members = group.members.map((member, index) => ({ ...member, answer: index === 0 ? '' : index === 1 ? null : '这次的回复' }))
    const html = draw({ ...rest, groups: [{ ...group, members }] }, emptyFollowUpDraft, 0, (_groupId, round) => round === 1
      ? { dsh: '', codex: null, claude: null }
      : { codex: '停下前的回复' })
    const [first, second, last] = html.split('class="group-chat-round"').slice(1)
    expect(first.match(/aria-label="重新读取第 1 轮回复"/g)).toHaveLength(1)
    expect(first).toContain('没有文字回复')
    expect(first).not.toContain('aria-label="复制"')
    expect(second).toContain('正在读取回复')
    expect(second).toContain('停下前的回复')
    expect(second).toContain('已停止')
    expect(second).not.toContain('重新读取')
    expect(last).toContain('没有文字回复')
    expect(last).toContain('未读取到回复')
    expect(last.match(/aria-label="复制"/g)).toHaveLength(1)
    expect(last).not.toContain('重新读取')
  })

  it('names the requesting AI and its own task even when other members have moved on', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.awaiting
    const [round] = group.rounds
    const rounds = [{ ...round, text: '给花店改标题' }, { ...round, number: 2, text: '另一家在写页脚' }]
    const html = draw({ ...rest, groups: [{ ...group, rounds }] })
    const owner = html.split('class="group-chat-prompt-owner"')[1].split('</div>')[0]
    expect(owner).toContain('DeepSeek')
    expect(owner).toContain('给花店改标题')
    expect(owner).not.toContain('另一家在写页脚')
  })

  it('shows the refusal while a member with an earlier version is still working', () => {
    const { groups: [group], ...rest } = groupChatFixtures.done
    const [first, ...others] = group.members
    const members = [{ ...first, state: 'running' as const, activity: '已拒绝，等待 AI 回复' }, ...others]
    expect(card(draw({ ...rest, groups: [{ ...group, members }] }), first.displayName)).toContain('已拒绝，等待 AI 回复')
  })

  it('keeps partial answers visible and lets the customer stop or answer an individual member', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.awaiting
    const members = group.members.map((member) => ({ ...member, answer: `${member.displayName} 已写下的文字` }))
    const html = draw({ ...rest, groups: [{ ...group, presentation: 'answers', members }] })
    const round = html.split('class="group-chat-round"')[1]
    for (const { displayName } of members) {
      expect(round).toContain(`${displayName} 已写下的文字`)
      expect(round).toContain(`aria-label="停止 ${displayName}"`)
    }
    expect(round).toContain('正在排版')
    expect(round).toContain('等待确认')
    expect(round).toContain('aria-label="查看 Codex 的请求"')
    expect(html).toContain('aria-label="DeepSeek 待确认"')
  })

  it('shows the file preparation status and never offers a second stop while stopping', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.rounds
    const [first, second, third] = group.members
    const members = [{ ...first, state: 'preparing' as const, preparePercent: 48, answer: null }, { ...second, state: 'stopping' as const, answer: '还未停下' }, third]
    const html = draw({ ...rest, groups: [{ ...group, members }] })
    expect(html).toContain('准备文件中 48%')
    expect(html).toContain('aria-label="停止 DeepSeek"')
    expect(html).toContain('还未停下')
    expect(html).toContain('正在停止')
    expect(html).not.toContain('aria-label="停止 Codex"')
  })

  it('can reread an earlier answer even if this member skipped every later question', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.versionRounds
    const members = group.members.map((member) => member.providerId === 'claude' ? { ...member, state: 'ready' as const, answer: null } : member)
    const current = { ...rest, groups: [{ ...group, members, presentation: 'answers' as const }] }
    const show = (claude: string | null) => draw(current, emptyFollowUpDraft, 0, (_id, round) => ({ ...sampleRoundTexts[round], claude }))
    expect(show(null)).toContain('重新读取第 1 轮回复')
    expect(show('补回的第一轮内容')).toContain('补回的第一轮内容')
  })

  it.each([['stopped', '已停止'], ['failed', '生成失败'], ['interrupted', '已中断']] as const)('shows the recovered part of a skipped %s reply with its original action', (state, status) => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.rounds
    const [first, second] = group.rounds
    const [dsh, codex] = group.members
    const rounds = [
      { ...first, members: [{ providerId: 'dsh', end: 'ready' as const }, { providerId: 'codex', end: null }] },
      { ...second, members: [{ providerId: 'dsh', end: null }] },
    ]
    const show = (text: string | null, hasProgress = true) => {
      const members = [{ ...dsh, round: 2 }, { ...codex, round: 1, answer: null, state, hasProgress }]
      const html = draw({ ...rest, groups: [{ ...group, members, rounds }] }, emptyFollowUpDraft, 0, () => ({ dsh: '第一轮回答', codex: text }))
      return html.split('class="group-chat-round"')[1].split('data-provider="codex"')[1]
    }
    const partial = show('写到一半的原文')
    expect(partial).toContain('data-latest="true"')
    expect(partial).toContain('写到一半的原文')
    expect(partial).toContain('aria-label="复制"')
    expect(partial).toContain(status)
    expect(partial).toContain('>继续</button>')
    expect(partial).not.toContain('重新读取')
    const missing = show(null)
    expect(missing).toContain(status)
    expect(missing).toContain('未读取到回复')
    expect(missing).toContain('重新读取第 1 轮回复')
    expect(show('')).not.toMatch(/重新读取|未读取到回复/)
    expect(show(null, false)).not.toMatch(/重新读取|未读取到回复/)
  })

  it('marks the latest answer of each member, even if they skipped the final round', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.versionRounds
    const html = draw({ ...rest, groups: [{ ...group, presentation: 'answers' }] })
    const [first, second, last] = html.split('class="group-chat-round"').slice(1)
    expect(first).toContain('data-provider="claude" data-latest="true"')
    expect(first).not.toContain('data-provider="codex" data-latest')
    expect(second).not.toContain('data-latest')
    expect(last).toContain('data-provider="codex" data-latest="true"')
  })

  it('reserves the saved space for a returning group only while its earlier replies are loading', () => {
    const [group] = groupChatUndrawnFixtures.rounds.groups
    const saved = { rounds: 3, number: 1, offset: -675, height: 790 }
    const render = (groupId: string, rounds = saved.rounds, number = saved.number) => renderToStaticMarkup(
      <GroupChatRounds group={group} covered={false} positions={{ current: new Map([[groupId, { ...saved, rounds, number }]]) }}
        answersOf={(_id, round) => round === 1 ? undefined : sampleRoundTexts[round]}
        onCopy={doNothing} onStop={doNothing} onResume={doNothing} onShowRequest={doNothing} />,
    )
    expect(render(group.groupId).match(/min-height:790px/g)).toHaveLength(1)
    expect(render(group.groupId, 3, 2)).not.toContain('min-height:')
    expect(render('other')).not.toContain('min-height:')
    expect(render(group.groupId, 2)).not.toContain('min-height:')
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

  it('avoids guessing the first question when a legacy first version could have been made later', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.versionRounds
    const [first, second] = group.rounds
    const show = (request: string | null) => {
      const members = group.members.map((member) => member.providerId === 'codex'
        ? { ...member, currentVersion: 1, versions: [{ ...member.versions[0], request }] }
        : member)
      return card(draw({ ...rest, groups: [{ ...group, members }] }), 'Codex')
    }
    expect(show(null)).not.toContain('<small title=')
    expect(show(second.text)).toContain(`<small title="${second.text}">`)
    expect(show(second.text)).not.toContain(first.text)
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

  it('describes a partial undo and asks for a new preview when a file was never confirmed', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.unrestored
    const pending = { ...group, undoPending: true as const, unrestoredFiles: ['index.html'] }
    expect(draw({ ...rest, groups: [pending] })).toContain('撤销未完成')
    const html = draw({ ...rest, groups: [{ ...pending, unrestoredNoticeId: null, unrestoredReason: null }] })
    expect(html).toContain('重新确认撤销清单')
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
    expect(html).toMatch(/<textarea\b[^>]*>换成蓝色<\/textarea>/)
    expect(draw(groupChatFixtures.done, { text: '换成蓝色\n  保留留白\n', attachments: [] })).toMatch(/<textarea\b[^>]*>换成蓝色\n  保留留白\n<\/textarea>/)
  })

  it('distinguishes browsing an earlier version from discarding unfinished edits', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.versionRounds
    const members = group.members.map((member) => member.providerId === 'codex'
      ? { ...member, state: 'stopped' as const, hasProgress: true, currentVersion: 1, replacePreviewId: 'ab1234567890' }
      : member)
    const html = draw({ ...rest, groups: [{ ...group, members, adoption: { providerId: 'codex', version: 2 } }] })
    expect(card(html, 'Codex')).toContain('仅预览第 1 版')
    expect(card(html, 'Codex')).toContain('保留未完成的修改')
    expect(card(html, 'Codex')).toContain('>继续</button>')
  })

  it('identifies the unfinished version separately from the version on display', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.versionRounds
    const members = group.members.map((member) => member.providerId === 'codex'
      ? { ...member, state: 'stopped' as const, hasProgress: true, currentVersion: 1, unfinishedFromVersion: 2, replacePreviewId: 'ab1234567890' }
      : member)
    const html = draw({ ...rest, groups: [{ ...group, members, adoption: { providerId: 'codex', version: 2 } }] })
    expect(card(html, 'Codex')).toContain('仅预览第 1 版')
    expect(card(html, 'Codex')).toContain('在第 2 版上')
  })

  it('limits the follow-up to an adopted member only while showing the featured version', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.versionRounds
    const adopted = { ...group, adoption: { providerId: 'codex', version: 2 } }
    const featured = draw({ ...rest, groups: [adopted] })
    expect(featured).toContain('继续让 Codex 修改')
    expect(featured).not.toContain('aria-label="选择 AI"')
    const answers = draw({ ...rest, groups: [{ ...adopted, presentation: 'answers' }] })
    expect(answers).toContain('aria-label="选择 AI"')
    expect(answers).toContain('3 个 AI 分别计费')
    expect(answers).not.toContain('继续让 Codex 修改')
    expect(draw(groupChatUndrawnFixtures.versionRounds)).toContain('aria-label="选择 AI"')
  })

  it('distinguishes an empty reply from an unreadable one on an answer-only version card', () => {
    const { groups: [group], ...rest } = groupChatUndrawnFixtures.mixed
    const drawCard = (answer: string | null) => card(draw({ ...rest, groups: [{ ...group, members: group.members.map((member) => member.providerId === 'dsh' ? { ...member, answer } : member) }] }), 'DeepSeek')
    const empty = drawCard('')
    expect(empty).toContain('没有文字回复')
    expect(empty).not.toMatch(/未读取到回复|复制/)
    const failed = drawCard(null)
    expect(failed).toContain('未读取到回复')
    expect(failed).not.toMatch(/没有文字回复|复制/)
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

describe('UndoConfirmation', () => {
  const preview = { previewId: 'c1b2c3d4e5f6', groupId: 'a1b2c3d4e5f6', folderName: '花店', restore: [], remove: [], kept: [], blocked: [] }

  it('explains an adoption-only undo and does not warn about deletion when nothing will be deleted', () => {
    const html = renderToStaticMarkup(<UndoConfirmation title="花店官网" preview={preview} onConfirm={doNothing} onClose={doNothing} />)
    expect(html).toContain('不会改动“花店”中的文件')
    expect(html).toContain('不再标为“已采用”')
    expect(html).not.toMatch(/永久删除|回收站|撤销涉及的文件/)
    expect(html).toContain('确认撤销')
  })

  it('names the folders that may be removed even when no files need changing', () => {
    const html = renderToStaticMarkup(<UndoConfirmation title="花店官网" preview={{ ...preview, removeDirectories: ['页面', '页面/图标'] }} onConfirm={doNothing} onClose={doNothing} />)
    expect(html).toContain('页面/图标')
    expect(html).toContain('文件夹空了才会删除')
    expect(html).toContain('不进回收站')
    expect(html).not.toContain('不会改动')
  })

  it('keeps changed files visible, distinguishes a blocked undo and locks both actions during a write', () => {
    const html = renderToStaticMarkup(<UndoConfirmation title="花店官网" preview={{ ...preview, kept: ['门头.jpg'], blocked: ['图\u202e片/花 & 茶\n价目表.xlsx'] }} busy writing onConfirm={doNothing} onClose={doNothing} />)
    expect(html).toContain('不会改动“花店”中的文件')
    expect(html).toContain('保留备份和“已采用”状态')
    expect(html).toContain('门头.jpg')
    expect(html).toContain('图\\u202e片/花 &amp; 茶\\n价目表.xlsx')
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>取消<\/button>/)
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>正在撤销<\/button>/)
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
