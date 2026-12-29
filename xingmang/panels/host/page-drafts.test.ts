import { describe, expect, it } from 'vitest'
import { taskDraftOf } from '../pages/code/task-draft'
import { createEmptyDraft, emptyFollowUp } from './group-chat/group-chat-store'
import { groupChatKeeperOf, hasPageDraft, mailMemoryOf, pageDraftLabels, trackPendingDraft } from './page-drafts'

const image = { id: 'file', name: '照片', icon: 'image', image: true } as const

describe('in-memory page drafts', () => {
  it('checks new and existing group messages, including images without text', () => {
    const scope = {}
    const keeper = groupChatKeeperOf(scope)
    const empty = createEmptyDraft([])
    keeper.work = { currentGroupId: 'b', draft: { ...empty, text: '  ' }, followUps: { b: emptyFollowUp } }
    expect(hasPageDraft(scope)).toBe(false)
    keeper.work = { ...keeper.work, draft: { ...empty, text: '新消息' } }
    expect(hasPageDraft(scope)).toBe(true)
    keeper.work = { ...keeper.work, draft: { ...empty, attachments: [image] } }
    expect(hasPageDraft(scope)).toBe(true)
    keeper.work = { ...keeper.work, draft: null, followUps: { a: { ...emptyFollowUp, text: '追问' }, b: emptyFollowUp } }
    expect(hasPageDraft(scope)).toBe(true)
    keeper.work = { ...keeper.work, followUps: { a: { ...emptyFollowUp, attachments: [image] } } }
    expect(pageDraftLabels(scope)).toEqual(['AI 群聊'])
    keeper.work = { ...keeper.work, followUps: { a: emptyFollowUp } }
    expect(hasPageDraft(scope)).toBe(false)
  })

  it('tracks a pending message edit and an addition independently until each is gone', () => {
    const scope = {}
    const endEdit = trackPendingDraft(scope)
    const endAddition = trackPendingDraft(scope)
    expect(pageDraftLabels(scope)).toEqual(['待发送消息'])
    endEdit()
    endEdit()
    expect(hasPageDraft(scope)).toBe(true)
    endAddition()
    expect(hasPageDraft(scope)).toBe(false)
  })

  it('reads the latest state after navigating away and exposes only page labels for this login', () => {
    const scope = {}
    expect(hasPageDraft(scope)).toBe(false)
    const mail = mailMemoryOf(scope)
    mail.replyWork.change('a', (work) => ({ ...work, instruction: '这句话不能出现在提醒里' }))
    const keeper = groupChatKeeperOf(scope)
    keeper.work = { ...keeper.work, draft: { ...createEmptyDraft([]), text: '新消息' } }
    taskDraftOf(scope).write('任务内容')
    const endEdit = trackPendingDraft(scope)
    expect(pageDraftLabels(scope)).toEqual(['邮件汇报', 'AI 群聊', '智能编程', '待发送消息'])
    expect(pageDraftLabels({})).toEqual([])
    expect(hasPageDraft({})).toBe(false)
    expect(mailMemoryOf(scope)).toBe(mail)
    expect(groupChatKeeperOf(scope)).toBe(keeper)
    mail.replyWork.retain(new Set())
    taskDraftOf(scope).write('')
    keeper.work = { ...keeper.work, draft: null }
    endEdit()
    expect(hasPageDraft(scope)).toBe(false)
  })
})
