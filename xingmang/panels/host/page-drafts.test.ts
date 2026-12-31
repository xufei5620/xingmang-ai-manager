import { describe, expect, it } from 'vitest'
import type { MailReplyDraft } from '../../core/mail-contract'
import { taskDraftOf } from '../pages/code/task-draft'
import { editDraft, readyDraft } from '../pages/mail/reply-work'
import { createEmptyDraft, emptyFollowUp } from './group-chat/group-chat-store'
import { groupChatKeeperOf, hasPageDraft, mailMemoryOf, pageDraftLabels, trackPendingDraft, watchPageDrafts } from './page-drafts'
import { unsavedWorkOf } from './unsaved-work'

const image = { id: 'file', name: '照片', icon: 'image', image: true } as const

describe('in-memory page drafts', () => {
  it('keeps a new automation in the account warning until cleared, even after leaving its editor', () => {
    const scope = {}
    const work = unsavedWorkOf(scope)
    const reports: boolean[] = []
    const stop = watchPageDrafts(scope, busy => reports.push(busy))
    work.setAutomationDraft(true)
    work.setAutomationDraft(true)
    expect(pageDraftLabels(scope, true)).toEqual(['自动任务'])
    expect(pageDraftLabels({})).toEqual([])
    expect(work.count()).toBe(0)
    work.setAutomationDraft(false)
    expect(pageDraftLabels(scope)).toEqual([])
    expect(reports).toEqual([false, true, false])
    stop()
  })

  it('reports only changes in the combined flag and ignores the account left behind', () => {
    const scope = {}
    const reports: boolean[] = []
    const stop = watchPageDrafts(scope, (busy) => reports.push(busy))
    const { replyWork } = mailMemoryOf(scope)
    replyWork.change('a', (work) => ({ ...work, instruction: '只在页面里' }))
    taskDraftOf(scope).write('做一份报告')
    replyWork.retain(new Set())
    const clear = trackPendingDraft(scope)
    taskDraftOf(scope).write('')
    expect(reports).toEqual([false, true])
    clear()
    const release = unsavedWorkOf(scope).trackMailDraft()
    release()
    stop()
    taskDraftOf(scope).write('旧账号的迟到修改')
    const next = watchPageDrafts({}, (busy) => reports.push(busy))
    expect(reports).toEqual([false, true, false, true, false, false])
    next()
  })

  it('checks new and existing group messages, including images without text', () => {
    const scope = {}
    const keeper = groupChatKeeperOf(scope)
    const empty = createEmptyDraft([])
    keeper.work = { currentGroupId: 'b', draft: { ...empty, text: '  ' }, followUps: { b: emptyFollowUp } }
    expect(hasPageDraft(scope)).toBe(false)
    keeper.work = { ...keeper.work, draft: { ...empty, text: '新消息' } }
    // 新开的那份也是每改一次就存，没存成的才拦着问。
    expect(hasPageDraft(scope)).toBe(false)
    keeper.startDraft.notSaved = true
    expect(hasPageDraft(scope)).toBe(true)
    keeper.work = { ...keeper.work, draft: { ...empty, attachments: [image] } }
    expect(hasPageDraft(scope)).toBe(true)
    keeper.work = { ...keeper.work, draft: null, followUps: { a: { ...emptyFollowUp, text: '追问' }, b: emptyFollowUp } }
    // 追问每改一次就存到本机，退出再登回来还在，不用拦着问。
    expect(hasPageDraft(scope)).toBe(false)
    keeper.followUp.notSaved.add('a')
    expect(hasPageDraft(scope)).toBe(true)
    keeper.work = { ...keeper.work, followUps: { a: { ...emptyFollowUp, attachments: [image] } } }
    expect(pageDraftLabels(scope)).toEqual(['AI 群聊'])
    keeper.work = { ...keeper.work, followUps: { a: emptyFollowUp } }
    expect(hasPageDraft(scope)).toBe(false)
  })

  it('does not ask twice about the reply draft the mail page has just asked about', () => {
    const scope = {}
    const { replyWork } = mailMemoryOf(scope)
    const draft = readyDraft({ mailId: 'a', source: { choice: 'agree' }, parts: [{ kind: 'text', text: '原稿' }], chineseMeaning: null } as unknown as MailReplyDraft)
    replyWork.change('a', (work) => ({ ...work, drafts: { agree: draft } }))
    expect(hasPageDraft(scope)).toBe(false)
    const edited = editDraft(draft, [{ kind: 'text', text: '改过' }])
    replyWork.change('a', (work) => ({ ...work, drafts: { agree: edited } }))
    expect(pageDraftLabels(scope, true)).toEqual(['邮件汇报'])
    const close = unsavedWorkOf(scope).trackMailDraft()
    expect(pageDraftLabels(scope, true)).toEqual([])
    expect(pageDraftLabels(scope)).toEqual(['邮件汇报'])
    close()
    replyWork.change('a', (work) => ({ ...work, drafts: { agree: editDraft(edited, draft.pieces) } }))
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
    keeper.startDraft.notSaved = true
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
