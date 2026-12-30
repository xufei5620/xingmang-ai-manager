import { afterEach, describe, expect, it, vi } from 'vitest'
import { GROUP_CHAT_LIMITS, type GroupChatEvent, type GroupChatFollowUpDraft, type GroupChatFollowUpInput, type GroupChatStartDraft, type GroupChatView } from '../../../core/group-chat-contract'
import { createMockGroupChatMember, createMockGroupChatView, mockGroupChatAdoptionPreview, mockGroupChatInspection, mockGroupChatMembers } from '../../../core/mocks/group-chat-mock'
import type { ToastMessage } from '../../ui/Toast'
import { groupChatKeeperOf, pageDraftLabels, watchPageDrafts } from '../page-drafts'
import { createGroupChatKeeper, createGroupChatStore, maximumImageBytes, placeGroup, type GroupChatDomain, type GroupChatKeeper, type GroupChatStore } from './group-chat-store'

const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
const group = createMockGroupChatView()
const members = mockGroupChatMembers.map((member) => ({ ...member, available: true, unavailableReason: null }))
const ref = { providerId: 'codex', version: 1 }

function ok<TData>(data: TData) {
  return { ok: true as const, data }
}

function failed(code: string, customerMessage = '没有做成') {
  return { ok: false as const, error: { code, customerMessage, retryable: true } }
}

function createDomain(known: Partial<Record<keyof GroupChatDomain, unknown>> = {}) {
  const listeners = new Set<(event: GroupChatEvent) => void>()
  const drafts = new Map<string, GroupChatFollowUpDraft>()
  let startDraft: GroupChatStartDraft | null = null
  const methods = {
    getSnapshot: vi.fn(async () => ok({ lease, groups: [group], unreadable: 0 })),
    listMembers: vi.fn(async () => ok(members)),
    listFollowUpDrafts: vi.fn(async () => ok([...drafts.values()])),
    saveFollowUpDraft: vi.fn(async (draft: GroupChatFollowUpDraft) => {
      if (draft.text || draft.attachments.length) drafts.set(draft.groupId, draft)
      else drafts.delete(draft.groupId)
      return ok(null)
    }),
    readStartDraft: vi.fn(async (): Promise<unknown> => ok(startDraft)),
    saveStartDraft: vi.fn(async (draft: GroupChatStartDraft): Promise<unknown> => {
      startDraft = draft.text || draft.attachments.length ? draft : null
      return ok(null)
    }),
    listFolders: vi.fn(async () => ok([{ folderId: 'flower-shop', name: '花店' }])),
    readAnswers: vi.fn(async () => ok(group)),
    readRound: vi.fn(async () => ok({ answers: [] })),
    subscribe: (listener: (event: GroupChatEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    ...known,
  }
  return { domain: methods as unknown as GroupChatDomain, listeners, emit: (event: GroupChatEvent) => [...listeners].forEach((listener) => listener(event)) }
}

function holdStart() {
  let finish: (result: unknown) => void = () => undefined
  const pending = new Promise((resolve) => { finish = resolve })
  const start = vi.fn((_input: { clientRequestId: string }) => pending)
  const events = createDomain({ start, inspectFolder: async () => ok(mockGroupChatInspection) })
  return { ...events, start, finish }
}

const firstImage = { attachmentId: 'picture1', name: '图片 1', kind: 'image', sizeBytes: 3 } as const
const nextImage = { ...firstImage, attachmentId: 'picture2', name: '图片 2' }
const targets = { providerIds: ['codex'], references: [] }

function holdFollowUp(keeps = false) {
  let finish: (result: unknown) => void = () => undefined
  const pending = new Promise((resolve) => { finish = resolve })
  const followUp = vi.fn((_input: GroupChatFollowUpInput) => pending)
  const chooseImages = vi.fn(async (): Promise<unknown> => ok({ images: [firstImage] }))
  const saveFollowUpDraft = vi.fn(async (_draft: GroupChatFollowUpDraft) => ok(null))
  // 跟真的主进程一样，没确认发出去的那一句还读得到。
  const listFollowUpDrafts = vi.fn(async (): Promise<unknown> => ok(keeps ? saveFollowUpDraft.mock.calls.slice(-1).map(([draft]) => draft) : []))
  const events = createDomain({ followUp, chooseImages, saveFollowUpDraft, listFollowUpDrafts })
  return { ...events, followUp, chooseImages, saveFollowUpDraft, finish }
}

let store: GroupChatStore | undefined
let toasts: ToastMessage[] = []
const counts = new WeakMap<GroupChatKeeper, number>()

async function open(domain: GroupChatDomain, keeper: GroupChatKeeper = createGroupChatKeeper()) {
  toasts = []
  store = createGroupChatStore({ domain, keeper, notify: (message) => toasts.push(message), createId: () => {
    const count = (counts.get(keeper) ?? 0) + 1
    counts.set(keeper, count)
    return `request-${count}`
  } })
  await store.load()
  return store
}

function later(change: Partial<GroupChatView>, updatedAt = '2030-01-01T00:00:00.000Z'): GroupChatView {
  return { ...group, ...change, updatedAt }
}

function historyGroup(latest: number, codexRound = latest): GroupChatView {
  const members = [createMockGroupChatMember('dsh', { round: latest }), createMockGroupChatMember('codex', { round: codexRound })]
  const rounds = Array.from({ length: latest }, (_, i) => ({
    number: i + 1, text: String(i + 1), attachments: [], askedAt: group.createdAt,
    members: members.filter(({ round }) => round > i).map(({ providerId, round }) => ({ providerId, end: round === i + 1 ? null : 'ready' as const })),
  }))
  return createMockGroupChatView({ members, rounds })
}

function roundResult(dsh: string | null, codex: string | null) {
  return ok({ answers: [{ providerId: 'dsh', text: dsh }, { providerId: 'codex', text: codex }] })
}

async function openHistory(history: GroupChatView, readRound: GroupChatDomain['readRound'], other: Partial<GroupChatDomain> = {}) {
  const events = createDomain({ readRound, readAnswers: async () => ok(history), getSnapshot: async () => ok({ lease, groups: [history], unreadable: 0 }), ...other })
  const live = await open(events.domain)
  live.openGroup(history.groupId)
  return { live, emit: events.emit }
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => store?.dispose())

const notice = { noticeId: 'e1e1e1e1e1e1', reason: 'busy' as const, earlierFolder: true }

describe('the group chat page on real data', () => {
  it('says that reading failed instead of showing an empty list', async () => {
    const { domain } = createDomain({ getSnapshot: async () => failed('STORAGE_FAILED', '群聊读取失败') })
    expect((await open(domain)).getState()).toMatchObject({ phase: 'failed', failure: '群聊读取失败' })
  })

  it('keeps the newer of an event and a result, whichever comes first', async () => {
    const events = createDomain()
    const live = await open(events.domain)
    events.emit({ sessionRevision: 1, type: 'group-updated', group: later({ title: '新的' }) })
    events.emit({ sessionRevision: 1, type: 'group-updated', group: { ...group, title: '旧的' } })
    expect(live.getState().groups.map(({ title }) => title)).toEqual(['新的'])
    expect(placeGroup([later({})], { ...group, groupId: 'b' }).map(({ groupId }) => groupId)).toEqual([group.groupId, 'b'])
    events.emit({ sessionRevision: 1, type: 'group-removed', groupId: group.groupId })
    expect(live.getState().groups).toEqual([])
  })

  it('does not bring back a group that was removed while the list was being read', async () => {
    const events = createDomain({
      getSnapshot: async () => {
        events.emit({ sessionRevision: 1, type: 'group-removed', groupId: group.groupId })
        return ok({ lease, groups: [group], unreadable: 0 })
      },
    })
    expect((await open(events.domain)).getState().groups).toEqual([])
  })

  it('sends the same words under one number until they are accepted, and other words under a new one', async () => {
    const start = vi.fn<(input: { clientRequestId: string }) => Promise<unknown>>(async () => failed('STORAGE_FAILED'))
    const live = await open(createDomain({ start }).domain)
    live.changeDraft({ text: '做网页' })
    await live.start()
    await live.start()
    expect(live.getState().draft?.text).toBe('做网页')
    live.changeDraft({ text: '做海报' })
    start.mockResolvedValueOnce(ok(group))
    await live.start()
    live.openNew()
    live.changeDraft({ text: '做海报' })
    await live.start()
    expect(start.mock.calls.map(([input]) => input.clientRequestId)).toEqual(['request-1', 'request-1', 'request-2', 'request-3'])
  })

  it('keeps the follow-up text and pictures on failure and retries the same submission', async () => {
    const image = { attachmentId: 'asset-1', name: '图片 1', kind: 'image', sizeBytes: 3 } as const
    const followUp = vi.fn(async (): Promise<unknown> => ok(group))
      .mockResolvedValueOnce(failed('STORAGE_FAILED'))
      .mockRejectedValueOnce(new Error('failed'))
    const live = await open(createDomain({ followUp, chooseImages: async () => ok({ images: [image] }) }).domain)
    live.changeFollowUp(group.groupId, { text: '保留这张图片' })
    await live.addImages(group.groupId)
    const draft = live.getState().followUps[group.groupId]
    const input = { ...draft, providerIds: ['codex'], references: [] }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await live.followUp(group.groupId, input)
      expect(live.getState().followUps[group.groupId]).toEqual(attempt === 0 ? draft : { ...draft, unconfirmed: true })
      expect(live.getState().busy).toBe(false)
    }
    await live.followUp(group.groupId, input)
    expect(followUp).toHaveBeenCalledTimes(3)
    for (const attempt of [1, 2, 3]) {
      expect(followUp).toHaveBeenNthCalledWith(attempt, { ...input, groupId: group.groupId, clientRequestId: 'request-1', attachments: [image] })
    }
    expect(live.getState().followUps[group.groupId]).toEqual({ text: '', attachments: [] })
  })

  it('passes the confirmed preview ids only with the follow-up they belong to', async () => {
    const followUp = vi.fn(async () => ok(group))
    const live = await open(createDomain({ followUp }).domain)
    const input = { text: '改标题', attachments: [], providerIds: ['codex'], references: [] }
    const replacePreviewIds = ['ab1234567890']
    await live.followUp(group.groupId, { ...input, replacePreviewIds })
    live.changeFollowUp(group.groupId, { text: input.text, attachments: [] })
    await live.followUp(group.groupId, input)
    expect(followUp).toHaveBeenNthCalledWith(1, expect.objectContaining({ replacePreviewIds }))
    expect(followUp).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ replacePreviewIds }))
  })

  it('does not erase a newer draft when an earlier follow-up is accepted', async () => {
    let accept: (result: unknown) => void = () => undefined
    const live = await open(createDomain({ followUp: () => new Promise((resolve) => { accept = resolve }) }).domain)
    live.changeFollowUp(group.groupId, { text: '已发送' })
    const pending = live.followUp(group.groupId, { text: '已发送', attachments: [], providerIds: ['codex'], references: [] })
    live.changeFollowUp(group.groupId, { text: '下一句' })
    accept(ok(group))
    await pending
    expect(live.getState().followUps[group.groupId]?.text).toBe('下一句')
  })

  it('settles a follow-up on the returning page and keeps just the next words and pictures', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const events = holdFollowUp()
    const first = await open(events.domain, keeper)
    first.openGroup(groupId)
    first.changeFollowUp(groupId, { text: '已发出去' })
    await first.addImages(groupId)
    const sent = { ...first.getState().followUps[groupId], ...targets }
    const pending = first.followUp(groupId, sent)
    first.dispose()
    const again = await open(events.domain, keeper)
    expect(again.getState()).toMatchObject({ busy: true, followUps: { [groupId]: { text: '', attachments: [] } } })
    void again.followUp(groupId, sent)
    expect(events.followUp).toHaveBeenCalledTimes(1)
    again.changeFollowUp(groupId, { text: '下一句' })
    events.chooseImages.mockResolvedValueOnce(ok({ images: [nextImage, nextImage] }))
    await again.addImages(groupId, 'paste')
    events.finish(ok(later({ title: '刚收下' })))
    await pending
    expect(again.getState()).toMatchObject({ currentGroupId: groupId, busy: false, groups: [{ title: '刚收下' }] })
    expect(again.getState().followUps[groupId]).toEqual({ text: '下一句', attachments: [{ id: nextImage.attachmentId, name: nextImage.name, image: true, icon: 'image' }] })
    expect(keeper.images.has(firstImage.attachmentId)).toBe(false)
    expect(keeper.images.get(nextImage.attachmentId)).toEqual(nextImage)
    expect(keeper.requests.has(groupId)).toBe(false)
    const saved = events.saveFollowUpDraft.mock.calls.at(-1)?.[0]
    expect(saved).toMatchObject({ groupId, text: '下一句', attachments: [nextImage] })
    expect(saved?.clientRequestId).not.toBe(events.followUp.mock.calls[0][0].clientRequestId)
  })

  it('consumes a receipt while away even when a returning page has started reading an older draft', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const events = holdFollowUp()
    const first = await open(events.domain, keeper)
    first.openGroup(groupId)
    first.changeFollowUp(groupId, { text: '还没收下' })
    const pending = first.followUp(groupId, { ...first.getState().followUps[groupId], ...targets })
    first.dispose()
    let finishList: (result: unknown) => void = () => undefined
    const slow = createDomain({
      getSnapshot: () => new Promise((resolve) => { finishList = resolve }),
      listFollowUpDrafts: async () => ok([{ groupId, text: '还没收下', clientRequestId: 'request-1', attachments: [] }]),
    })
    const returning = open(slow.domain, keeper)
    events.finish(ok(later({ title: '已收下' })))
    await pending
    expect(keeper.requests.has(groupId)).toBe(false)
    expect(keeper.work.followUps[groupId]).toEqual({ text: '', attachments: [] })
    finishList(ok({ lease: { ...lease, sessionRevision: 2 }, groups: [group], unreadable: 0 }))
    expect((await returning).getState()).toMatchObject({ busy: false, groups: [{ title: '已收下' }], followUps: { [groupId]: { text: '' } } })
  })

  it('restores pictures and an unconfirmed request after restart, changing its number only for a different target', async () => {
    const { groupId } = group
    const saved = { groupId, text: '  改颜色\n', attachments: [firstImage, firstImage], clientRequestId: 'unconfirmed', target: targets }
    const followUp = vi.fn(async (_input: GroupChatFollowUpInput) => failed('SEND_UNCONFIRMED'))
    const saveFollowUpDraft = vi.fn(async (_draft: GroupChatFollowUpDraft) => ok(null))
    const events = createDomain({ listFollowUpDrafts: async () => ok([saved, { ...saved, groupId: 'deleted' }]), followUp, saveFollowUpDraft })
    const keeper = createGroupChatKeeper()
    const live = await open(events.domain, keeper)
    const draft = live.getState().followUps[groupId]
    expect(draft).toMatchObject({ text: saved.text, attachments: [{ id: firstImage.attachmentId, name: firstImage.name }] })
    expect(live.getState().followUps.deleted).toBeUndefined()
    expect(keeper.images.get(firstImage.attachmentId)).toEqual(firstImage)
    expect(followUp).not.toHaveBeenCalled()
    await live.followUp(groupId, { ...draft, ...targets })
    expect(followUp).toHaveBeenLastCalledWith({ ...targets, groupId, text: saved.text, attachments: [firstImage], clientRequestId: saved.clientRequestId })
    await live.followUp(groupId, { ...draft, ...targets, references: [ref] })
    const changed = followUp.mock.calls[1][0].clientRequestId
    expect(changed).not.toBe(saved.clientRequestId)
    expect(saveFollowUpDraft).toHaveBeenLastCalledWith({ ...saved, clientRequestId: changed, attachments: [firstImage], target: { ...targets, references: [ref] }, chosenIds: ['codex'] })
    await live.followUp(groupId, { ...draft, ...targets, references: [ref] })
    expect(followUp.mock.calls[2][0].clientRequestId).toBe(changed)
    await live.followUp(groupId, { ...draft, ...targets, providerIds: ['dsh'], references: [ref] })
    expect(followUp.mock.calls[3][0].clientRequestId).not.toBe(changed)
  })

  it('hands off edits immediately, including pictures alone and clearing the last item', async () => {
    const { groupId } = group
    const events = holdFollowUp()
    const first = await open(events.domain)
    first.changeFollowUp(groupId, { text: '  追加说明\n' })
    await first.addImages(groupId)
    first.dispose()
    const saved = events.saveFollowUpDraft.mock.calls.at(-1)?.[0]
    expect(saved).toEqual({ groupId, clientRequestId: 'request-1', text: '  追加说明\n', attachments: [firstImage] })
    const again = await open(createDomain({ listFollowUpDrafts: async () => ok([saved]), saveFollowUpDraft: events.saveFollowUpDraft }).domain)
    again.changeFollowUp(groupId, { text: '' })
    expect(events.saveFollowUpDraft).toHaveBeenLastCalledWith({ ...saved, text: '' })
    again.changeFollowUp(groupId, { attachments: [] })
    expect(events.saveFollowUpDraft).toHaveBeenLastCalledWith({ ...saved, text: '', attachments: [] })
    expect(events.followUp).not.toHaveBeenCalled()
  })

  it('returns an unconfirmed follow-up alongside new words and images without sending again', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const events = holdFollowUp()
    const first = await open(events.domain, keeper)
    first.openGroup(groupId)
    first.changeFollowUp(groupId, { text: '  原话\n' })
    await first.addImages(groupId)
    const pending = first.followUp(groupId, { ...first.getState().followUps[groupId], ...targets })
    expect(events.saveFollowUpDraft).toHaveBeenLastCalledWith({ groupId, text: '  原话\n', attachments: [firstImage], target: targets, clientRequestId: events.followUp.mock.calls[0][0].clientRequestId })
    first.dispose()
    const again = await open(events.domain, keeper)
    again.changeFollowUp(groupId, { text: '  下面补一句' })
    events.chooseImages.mockResolvedValueOnce(ok({ images: [firstImage, nextImage] }))
    await again.addImages(groupId)
    events.finish(failed('SEND_UNCONFIRMED', '请先查看群聊记录'))
    await pending
    const restored = again.getState().followUps[groupId]
    expect(restored.text).toBe('  原话\n  下面补一句')
    expect(restored.attachments.map(({ id }) => id)).toEqual([firstImage.attachmentId, nextImage.attachmentId])
    expect(events.saveFollowUpDraft).toHaveBeenLastCalledWith({ groupId, text: restored.text, attachments: [firstImage, nextImage], clientRequestId: 'request-2', unconfirmed: true })
    expect(keeper.requests.get(groupId)?.id).toBe(events.followUp.mock.calls[0][0].clientRequestId)
    expect(toasts).toEqual([{ text: '请先查看群聊记录' }])
    expect(events.followUp).toHaveBeenCalledTimes(1)
  })

  it('asks only the AI the customer ticked after signing in again', async () => {
    const { groupId } = group
    const events = holdFollowUp()
    const first = await open(events.domain)
    first.changeFollowUp(groupId, { chosenIds: ['codex'] })
    // 框里还没有字，只勾选不用写盘。
    expect(events.saveFollowUpDraft).not.toHaveBeenCalled()
    first.changeFollowUp(groupId, { text: '只问一家' })
    await first.addImages(groupId)
    first.dispose()
    const saved = events.saveFollowUpDraft.mock.calls.at(-1)?.[0]
    expect(saved).toMatchObject({ text: '只问一家', chosenIds: ['codex'], attachments: [firstImage] })
    const again = await open(createDomain({ listFollowUpDrafts: async () => ok([saved]), saveFollowUpDraft: events.saveFollowUpDraft }).domain)
    expect(again.getState().followUps[groupId]).toMatchObject({ text: '只问一家', chosenIds: ['codex'] })
    again.changeFollowUp(groupId, { text: '' })
    expect(again.getState().followUps[groupId]).toEqual({ text: '', attachments: again.getState().followUps[groupId].attachments, chosenIds: ['codex'] })
    expect(events.followUp).not.toHaveBeenCalled()
  })

  it('does not replace a follow-up being sent when only the ticks change', async () => {
    const { groupId } = group
    const events = holdFollowUp(true)
    const live = await open(events.domain)
    live.changeFollowUp(groupId, { text: '正在发', chosenIds: ['codex'] })
    const pending = live.followUp(groupId, { ...live.getState().followUps[groupId], ...targets })
    const sent = events.saveFollowUpDraft.mock.calls.at(-1)?.[0]
    live.changeFollowUp(groupId, { chosenIds: ['codex', 'claude'] })
    expect(events.saveFollowUpDraft.mock.calls.at(-1)?.[0]).toBe(sent)
    events.finish(failed('SEND_UNCONFIRMED'))
    await pending
    expect(live.getState().followUps[groupId]).toMatchObject({ text: '正在发', chosenIds: ['codex', 'claude'], unconfirmed: true })
    // 字没动，换了勾选也不丢上次的编号和收件人。
    live.changeFollowUp(groupId, { chosenIds: ['claude'] })
    expect(events.saveFollowUpDraft).toHaveBeenLastCalledWith({ ...sent, chosenIds: ['claude'], unconfirmed: true })
  })

  it('keeps failed group edits busy off page until the latest save succeeds or the draft is cleared', async () => {
    const scope = {}
    const reports: boolean[] = []
    const stop = watchPageDrafts(scope, (busy) => reports.push(busy))
    const { domain } = createDomain({ saveStartDraft: async () => failed('STORAGE_FAILED') })
    const live = await open(domain, groupChatKeeperOf(scope))
    live.changeDraft({ text: '新群聊' })
    await vi.waitFor(() => expect(pageDraftLabels(scope)).toEqual(['AI 群聊']))
    live.dispose()
    expect(reports).toEqual([false, true])
    const again = await open(createDomain().domain, groupChatKeeperOf(scope))
    await vi.waitFor(() => expect(reports.at(-1)).toBe(false))
    again.changeFollowUp(group.groupId, { text: '追问' })
    expect(reports.at(-1)).toBe(true)
    await vi.waitFor(() => expect(reports).toEqual([false, true, false, true, false]))
    stop()
  })

  it('tells a refused follow-up from one that may have been sent after reopening', async () => {
    const { groupId } = group
    async function reopen(code: string, more?: string) {
      const events = holdFollowUp(true)
      const live = await open(events.domain)
      live.changeFollowUp(groupId, { text: '第一句' })
      const pending = live.followUp(groupId, { ...live.getState().followUps[groupId], ...targets })
      if (more) live.changeFollowUp(groupId, { text: more })
      events.finish(failed(code))
      await pending
      live.dispose()
      const saved = events.saveFollowUpDraft.mock.calls.at(-1)?.[0]
      const again = await open(createDomain({ listFollowUpDrafts: async () => ok([saved]) }).domain)
      return again.getState().followUps[groupId]
    }
    const refused = await reopen('INVALID_INPUT')
    expect(refused).toMatchObject({ text: '第一句' })
    expect(refused.unconfirmed).toBeUndefined()
    expect(await reopen('SEND_UNCONFIRMED')).toMatchObject({ text: '第一句', unconfirmed: true })
    expect(await reopen('SEND_UNCONFIRMED', '第二句')).toMatchObject({ text: '第一句\n第二句', unconfirmed: true })
  })

  it('does not apply a delayed receipt to a different account with the same group number', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const firstEvents = holdFollowUp()
    const first = await open(firstEvents.domain, keeper)
    first.changeFollowUp(groupId, { text: '第一份' })
    const pending = first.followUp(groupId, { ...first.getState().followUps[groupId], ...targets })
    first.dispose()
    const other = holdFollowUp()
    const second = await open(createDomain({ followUp: other.followUp, getSnapshot: async () => ok({ lease: { ...lease, siteId: 'api' }, groups: [group], unreadable: 0 }) }).domain, keeper)
    expect(second.getState().followUps).toEqual({})
    second.changeFollowUp(groupId, { text: '第二份' })
    const active = second.followUp(groupId, { ...second.getState().followUps[groupId], ...targets })
    firstEvents.finish(ok(later({ title: '第一份收到了' })))
    await pending
    expect(second.getState()).toMatchObject({ busy: true, groups: [group] })
    expect(keeper.requests.get(groupId)?.id).toBe(other.followUp.mock.calls[0][0].clientRequestId)
    other.finish(failed('STORAGE_FAILED'))
    await active
    expect(second.getState().followUps[groupId].text).toBe('第二份')
  })

  it('does not overwrite another group or resurrect a removed one on a late receipt', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const events = holdFollowUp()
    const live = await open(events.domain, keeper)
    live.openGroup(groupId)
    events.emit({ sessionRevision: 1, type: 'group-updated', group: { ...group, groupId: 'b' } })
    live.changeFollowUp(groupId, { text: '原话' })
    const pending = live.followUp(groupId, { ...live.getState().followUps[groupId], ...targets })
    live.openGroup('b')
    live.changeFollowUp('b', { text: '另一组' })
    expect(live.getState().busy).toBe(false)
    events.emit({ sessionRevision: 1, type: 'group-removed', groupId })
    events.finish(ok(group))
    await pending
    expect(live.getState().groups.map(({ groupId }) => groupId)).toEqual(['b'])
    expect(live.getState().followUps).toEqual({ b: { text: '另一组', attachments: [] } })
    expect(keeper.requests.has(groupId)).toBe(false)
  })

  it('warns once on failed saves and ignores an older write failure after newer words were saved', async () => {
    const { groupId } = group
    let finish: (result: unknown) => void = () => undefined
    const save = vi.fn(async (): Promise<unknown> => failed('STORAGE_FAILED'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce(ok(null))
      .mockRejectedValueOnce(new Error('PRIVATE'))
    const live = await open(createDomain({ saveFollowUpDraft: save }).domain)
    live.changeFollowUp(groupId, { text: '甲' })
    live.changeFollowUp(groupId, { text: '乙' })
    finish(failed('STORAGE_FAILED'))
    await nextTask()
    expect(toasts).toEqual([])
    live.changeFollowUp(groupId, { text: '丙' })
    await nextTask()
    live.changeFollowUp(groupId, { text: '丁' })
    await nextTask()
    expect(toasts).toEqual([{ text: expect.stringContaining('没能保存') }])
    expect(live.getState().followUps[groupId].text).toBe('丁')
    expect(toasts[0].text).not.toContain('PRIVATE')
  })

  it('hands unsaved edits to a renewed session without submitting them', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const first = await open(createDomain({ saveFollowUpDraft: async () => failed('ACCOUNT_SWITCHED') }).domain, keeper)
    first.changeFollowUp(groupId, { text: '刚写的字' })
    first.dispose()
    await nextTask()
    const renewed = holdFollowUp()
    const again = await open(createDomain({
      getSnapshot: async () => ok({ lease: { ...lease, sessionRevision: 2 }, groups: [group], unreadable: 0 }),
      saveFollowUpDraft: renewed.saveFollowUpDraft,
      followUp: renewed.followUp,
    }).domain, keeper)
    expect(again.getState().followUps[groupId].text).toBe('刚写的字')
    expect(renewed.saveFollowUpDraft).toHaveBeenCalledExactlyOnceWith({ groupId, clientRequestId: 'request-1', text: '刚写的字', attachments: [] })
    expect(renewed.followUp).not.toHaveBeenCalled()
  })

  it('does not refill a confirmed save cleared by the host after its reply was lost', async () => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const events = holdFollowUp()
    const first = await open(events.domain, keeper)
    first.changeFollowUp(groupId, { text: '先查记录' })
    const pending = first.followUp(groupId, { ...first.getState().followUps[groupId], ...targets })
    events.finish(failed('UNAVAILABLE'))
    await pending
    expect(events.domain.listFollowUpDrafts).toHaveBeenCalledTimes(2)
    expect(first.getState().followUps[groupId]).toEqual({ text: '', attachments: [], unconfirmed: true })
    expect(keeper.requests.get(groupId)?.id).toBe(events.followUp.mock.calls[0][0].clientRequestId)
    first.changeFollowUp(groupId, { text: '先查记录！' })
    expect(first.getState().followUps[groupId].unconfirmed).toBe(true)
    expect(events.followUp).toHaveBeenCalledTimes(1)
  })

  it.each(['read', 'save'])('keeps the unconfirmed draft and warning when its %s failed', async (failure) => {
    const keeper = createGroupChatKeeper()
    const { groupId } = group
    const list = vi.fn(async (): Promise<unknown> => failure === 'read' ? failed('STORAGE_FAILED') : ok([])).mockResolvedValueOnce(ok([]))
    const followUp = vi.fn(async (_input: GroupChatFollowUpInput) => { throw new Error('PRIVATE') })
    const live = await open(createDomain({
      listFollowUpDrafts: list,
      saveFollowUpDraft: async () => failure === 'save' ? failed('STORAGE_FAILED') : ok(null),
      followUp,
    }).domain, keeper)
    live.changeFollowUp(groupId, { text: '保留原话' })
    await live.followUp(groupId, { ...live.getState().followUps[groupId], ...targets })
    expect(live.getState().followUps[groupId]).toEqual({ text: '保留原话', attachments: [], unconfirmed: true })
    expect(keeper.requests.get(groupId)?.id).toBe(followUp.mock.calls[0][0].clientRequestId)
    live.changeFollowUp(groupId, { text: '保留原话！' })
    expect(live.getState().followUps[groupId].unconfirmed).toBe(true)
    live.changeFollowUp(groupId, { text: '' })
    expect(live.getState().followUps[groupId].unconfirmed).toBeUndefined()
    expect(followUp).toHaveBeenCalledTimes(1)
  })

  it('counts a double click once', async () => {
    const start = vi.fn(async () => ok(group))
    const live = await open(createDomain({ start }).domain)
    live.changeDraft({ text: '做网页' })
    await Promise.all([live.start(), live.start()])
    expect(start).toHaveBeenCalledTimes(1)
    expect(live.getState()).toMatchObject({ currentGroupId: group.groupId, draft: null, busy: false })
  })

  it('keeps one start across page changes even if the text and members are changed', async () => {
    const keeper = createGroupChatKeeper()
    const events = holdStart()
    const first = await open(events.domain, keeper)
    first.changeDraft({ text: '做网页', folder: { kind: 'project', folderId: mockGroupChatInspection.folderId } })
    const sent = first.getState().draft
    const pending = first.start()
    first.dispose()
    const again = await open(events.domain, keeper)
    again.changeDraft({ text: '做网页！', providerIds: ['claude', 'codex'] })
    const duplicate = again.start()
    expect(events.start).toHaveBeenCalledTimes(1)
    expect(again.getState()).toMatchObject({ draft: sent, busy: true, starting: true })
    events.emit({ type: 'group-updated', sessionRevision: 1, group: later({ title: '已开始' }) })
    events.finish(ok(group))
    await Promise.all([pending, duplicate])
    expect(again.getState()).toMatchObject({ draft: null, currentGroupId: group.groupId, groups: [{ title: '已开始' }], busy: false, starting: false })
    expect(keeper.requests.has('start')).toBe(false)
  })

  it('opens a start accepted while away on the next visit without asking to send it again', async () => {
    const keeper = createGroupChatKeeper()
    const events = holdStart()
    const first = await open(events.domain, keeper)
    first.changeDraft({ text: '做网页' })
    const pending = first.start()
    first.dispose()
    events.finish(ok(group))
    await pending
    expect(keeper.work).toMatchObject({ currentGroupId: group.groupId, draft: null })
    expect(keeper.requests.has('start')).toBe(false)
    expect(events.domain.readAnswers).not.toHaveBeenCalled()
    const again = await open(events.domain, keeper)
    expect(again.getState()).toMatchObject({ currentGroupId: group.groupId, draft: null, busy: false })
    expect(events.start).toHaveBeenCalledTimes(1)
  })

  it('keeps a start accepted after the returning page asked for an older list', async () => {
    const keeper = createGroupChatKeeper()
    const events = holdStart()
    const first = await open(events.domain, keeper)
    first.changeDraft({ text: '做网页' })
    const pending = first.start()
    first.dispose()
    let finishList: (result: unknown) => void = () => undefined
    const next = open(createDomain({ getSnapshot: () => new Promise((resolve) => { finishList = resolve }) }).domain, keeper)
    events.finish(ok(group))
    await pending
    finishList(ok({ lease, groups: [], unreadable: 0 }))
    expect((await next).getState()).toMatchObject({ currentGroupId: group.groupId, groups: [group], draft: null, busy: false })
  })

  it('keeps a newer event through a renewed session even when its snapshot and the start arrive late', async () => {
    const keeper = createGroupChatKeeper()
    const events = holdStart()
    const first = await open(events.domain, keeper)
    first.changeDraft({ text: '做网页' })
    const pending = first.start()
    events.emit({ type: 'group-updated', sessionRevision: 1, group })
    expect(first.getState()).toMatchObject({ starting: true, currentGroupId: null })
    first.dispose()
    let finishList: (result: unknown) => void = () => undefined
    const renewed = createDomain({ getSnapshot: () => new Promise((resolve) => { finishList = resolve }) })
    const returning = open(renewed.domain, keeper)
    renewed.emit({ type: 'group-updated', sessionRevision: 2, group: later({ title: '已经开始' }) })
    finishList(ok({ lease: { ...lease, sessionRevision: 2 }, groups: [group], unreadable: 0 }))
    const live = await returning
    expect(live.getState()).toMatchObject({ starting: true, groups: [{ title: '已经开始' }] })
    events.finish(ok(group))
    await pending
    expect(live.getState()).toMatchObject({ draft: null, starting: false, currentGroupId: group.groupId, groups: [{ title: '已经开始' }] })
    expect(events.domain.readAnswers).not.toHaveBeenCalled()
    expect(renewed.domain.readAnswers).toHaveBeenCalledOnce()
  })

  it('restores the failed start on return and retries with the same request number', async () => {
    const keeper = createGroupChatKeeper()
    const events = holdStart()
    const first = await open(events.domain, keeper)
    first.changeDraft({ text: '做网页', folder: { kind: 'project', folderId: mockGroupChatInspection.folderId }, includeSecretFiles: true })
    const sent = first.getState().draft
    const pending = first.start()
    first.dispose()
    const again = await open(events.domain, keeper)
    again.changeDraft({ text: '另一句' })
    events.finish(failed('STORAGE_FAILED', '没发出去，请重试'))
    await pending
    expect(again.getState()).toMatchObject({ currentGroupId: null, busy: false, draft: sent })
    expect(toasts).toEqual([{ text: '没发出去，请重试' }])
    events.start.mockResolvedValueOnce(ok(group))
    await again.start()
    expect(events.start.mock.calls[1]).toEqual(events.start.mock.calls[0])
    expect(again.getState()).toMatchObject({ currentGroupId: group.groupId, draft: null, busy: false })
  })

  it('does not leave another group when a new one is accepted', async () => {
    const events = holdStart()
    const live = await open(events.domain)
    live.changeDraft({ text: '做网页' })
    const pending = live.start()
    live.openGroup(group.groupId)
    events.finish(ok({ ...group, groupId: 'new' }))
    await pending
    expect(live.getState()).toMatchObject({ currentGroupId: group.groupId, draft: null, busy: false })
    expect(live.getState().groups.map(({ groupId }) => groupId)).toContain('new')
  })

  it.each([{ ...lease, userId: 8 }, { ...lease, siteId: 'api' }])('never applies an old start to a different account with its own request on $siteId', async (otherLease) => {
    const keeper = createGroupChatKeeper()
    const events = holdStart()
    const first = await open(events.domain, keeper)
    first.changeDraft({ text: '第一份' })
    const pending = first.start()
    first.dispose()
    const other = holdStart()
    const live = await open(createDomain({ start: other.start, getSnapshot: async () => ok({ lease: otherLease, groups: [], unreadable: 0 }) }).domain, keeper)
    expect(live.getState()).toMatchObject({ busy: false, draft: null })
    live.changeDraft({ text: '第二份' })
    const own = live.start()
    events.finish(ok(group))
    await pending
    expect(live.getState()).toMatchObject({ draft: { text: '第二份' }, groups: [], busy: true })
    expect(keeper.requests.has('start')).toBe(true)
    other.finish(failed('STORAGE_FAILED'))
    await own
    expect(live.getState()).toMatchObject({ draft: { text: '第二份' }, busy: false })
  })

  it('forgets a consent about files as soon as another folder is chosen', async () => {
    const live = await open(createDomain({ inspectFolder: async ({ folderId }: { folderId: string }) => ok({ ...mockGroupChatInspection, folderId }) }).domain)
    live.changeDraft({ folder: { kind: 'project', folderId: 'a' } })
    live.changeDraft({ includeSecretFiles: true, downloadCloudFiles: true })
    live.changeDraft({ folder: { kind: 'project', folderId: 'b' } })
    expect(live.getState().draft).toMatchObject({ includeSecretFiles: false, downloadCloudFiles: false })
    await vi.waitFor(() => expect(live.getState().inspection?.folderId).toBe('b'))
  })

  it('keeps unfinished words for the same person after a renewed sign-in, and drops them for anybody else', async () => {
    const keeper = createGroupChatKeeper()
    const first = await open(createDomain().domain, keeper)
    first.changeDraft({ text: '写到一半' })
    first.changeFollowUp(group.groupId, { text: '改颜色' })
    first.dispose()
    const again = await open(createDomain({ getSnapshot: async () => ok({ lease: { ...lease, sessionRevision: 2 }, groups: [group], unreadable: 0 }) }).domain, keeper)
    expect(again.getState()).toMatchObject({ draft: { text: '写到一半' }, followUps: { [group.groupId]: { text: '改颜色' } } })
    again.dispose()
    const other = await open(createDomain({ getSnapshot: async () => ok({ lease: { ...lease, userId: 8 }, groups: [], unreadable: 0 }) }).domain, keeper)
    expect(other.getState()).toMatchObject({ draft: null, followUps: {} })
  })

  it('draws nothing and says nothing once the page is gone', async () => {
    let finish: (value: unknown) => void = () => undefined
    const events = createDomain({ previewUndo: () => new Promise((resolve) => { finish = resolve }) })
    const live = await open(events.domain)
    const pending = live.undo(group.groupId)
    live.dispose()
    finish(failed('FILE_IN_USE'))
    await pending
    expect(toasts).toEqual([])
    expect(events.listeners.size).toBe(0)
  })

  it('offers a scoped stop on adoption without stopping anyone until asked', async () => {
    const afterAdoption = 'deadbeef1234'
    const adopted = later({ adoption: { ...ref, stopOthersId: afterAdoption }, members: [
      createMockGroupChatMember('codex'), createMockGroupChatMember('claude', { state: 'awaiting' }),
    ] })
    const stop = vi.fn(async () => ok({ group: later({ adoption: ref }), stopped: ['claude'], unconfirmed: [] }))
    const live = await open(createDomain({ previewAdoption: async () => ok(mockGroupChatAdoptionPreview), adopt: async () => ok(adopted), stop }).domain)
    await live.previewAdoption(group.groupId, ref)
    await live.adopt({ previewId: mockGroupChatAdoptionPreview.previewId })
    expect(stop).not.toHaveBeenCalled()
    const notice = toasts.at(-1)
    expect(notice).toMatchObject({ text: '已将 Codex 的版本保存到“花店”', actionLabel: '停下其他 AI' })
    expect(notice?.secondaryAction?.label).toBe('撤销')
    notice?.onAction?.()
    notice?.onAction?.()
    await nextTask()
    expect(stop).toHaveBeenCalledExactlyOnceWith({ groupId: group.groupId, afterAdoption })
  })

  it('keeps undo independent from stopping the remaining AIs', async () => {
    const stop = vi.fn()
    const undoAdoption = vi.fn(async () => ok({ group, restored: 1, kept: [], blocked: [] }))
    const preview = { groupId: group.groupId, folderName: '花店', previewId: 'undo-1', restore: ['a'], remove: [], kept: [], blocked: [] }
    const adopted = later({ adoption: { ...ref, stopOthersId: 'abcdef123456' } })
    const live = await open(createDomain({
      previewAdoption: async () => ok(mockGroupChatAdoptionPreview), adopt: async () => ok(adopted), stop, previewUndo: async () => ok(preview), undoAdoption,
    }).domain)
    await live.previewAdoption(group.groupId, ref)
    await live.adopt({ previewId: mockGroupChatAdoptionPreview.previewId })
    toasts.at(-1)?.secondaryAction?.onAction()
    await nextTask()
    // 撤销照样先列清单，点了确认才动文件。
    expect(live.getState().dialog).toMatchObject({ kind: 'confirm-undo', preview: { previewId: 'undo-1' } })
    expect(undoAdoption).not.toHaveBeenCalled()
    await live.confirmUndo('undo-1')
    expect(undoAdoption).toHaveBeenCalledExactlyOnceWith({ groupId: group.groupId, previewId: 'undo-1' })
    expect(stop).not.toHaveBeenCalled()
  })

  it.each([true, false])('takes the adoption notice back when the customer leaves the page, with others still working: %s', async (others) => {
    const adopted = later({ adoption: { ...ref, ...(others ? { stopOthersId: 'abcdef123456' } : {}) } })
    const live = await open(createDomain({ previewAdoption: async () => ok(mockGroupChatAdoptionPreview), adopt: async () => ok(adopted) }).domain)
    await live.previewAdoption(group.groupId, ref)
    await live.adopt({ previewId: mockGroupChatAdoptionPreview.previewId })
    const notice = toasts.at(-1)
    expect(notice?.actionLabel).toBe(others ? '停下其他 AI' : '撤销')
    expect(notice?.signal?.aborted).toBe(false)
    live.dispose()
    expect(notice?.signal?.aborted).toBe(true)
  })

  it('asks again when the files changed after the customer agreed', async () => {
    const adopt = vi.fn(async (): Promise<unknown> => failed('PREVIEW_EXPIRED', '文件已变化，请重新确认'))
    let count = 0
    const previewAdoption = vi.fn(async () => ok({ ...mockGroupChatAdoptionPreview, groupId: group.groupId, ...ref, previewId: `preview-${count += 1}` }))
    const live = await open(createDomain({ adopt, previewAdoption }).domain)
    await live.previewAdoption(group.groupId, ref)
    await live.adopt({ previewId: 'preview-1' })
    expect(live.getState().dialog).toMatchObject({ kind: 'adopt', preview: { previewId: 'preview-2' } })
    // 上一份已经不算数了。
    await live.adopt({ previewId: 'preview-1' })
    expect(adopt).toHaveBeenCalledTimes(1)
    adopt.mockResolvedValueOnce(ok(later({ adoption: ref })))
    await live.adopt({ previewId: 'preview-2' })
    expect(live.getState().dialog).toBeNull()
    expect(toasts.at(-1)).toMatchObject({ actionLabel: '撤销' })
  })

  it('asks again about the same new folder, and drops the old list when that fails too', async () => {
    const previewAdoption = vi.fn(async (): Promise<unknown> => failed('FOLDER_UNAVAILABLE'))
    previewAdoption.mockResolvedValueOnce(ok({ ...mockGroupChatAdoptionPreview, groupId: group.groupId, ...ref, previewId: 'preview-1' }))
    const live = await open(createDomain({ adopt: async () => failed('PREVIEW_EXPIRED'), previewAdoption }).domain)
    await live.previewAdoption(group.groupId, ref, { kind: 'new' })
    await live.adopt({ previewId: 'preview-1' })
    expect(previewAdoption).toHaveBeenLastCalledWith({ groupId: group.groupId, ...ref, destination: { kind: 'new' } })
    expect(live.getState().dialog).toBeNull()
  })

  describe('when the list of files is still being read', () => {
    const second = { providerId: 'codex', version: 2 }
    type Asked = { readonly input: { providerId: string; version: number }; answer(result: unknown): void }
    async function openReading() {
      const asked: Asked[] = []
      const previewAdoption = vi.fn((input: Asked['input']) => new Promise((resolve) => asked.push({ input, answer: resolve })))
      const listOf = ({ providerId, version }: Asked['input']) => ok({ ...mockGroupChatAdoptionPreview, groupId: group.groupId, providerId, version, previewId: `${providerId}-${version}` })
      const live = await open(createDomain({ previewAdoption, selectVersion: async () => ok(group) }).domain)
      return { live, asked, previewAdoption, listOf }
    }

    it.each([[ref, second], [second, ref]])('shows the version adopted last, not the one still being read: %o then %o', async (first, last) => {
      const { live, asked, listOf } = await openReading()
      const reading = live.previewAdoption(group.groupId, first)
      void live.previewAdoption(group.groupId, last)
      void live.previewAdoption(group.groupId, last)
      asked[0]?.answer(listOf(first))
      await nextTask()
      expect(live.getState().dialog).toBeNull()
      expect(asked.map(({ input }) => input.version)).toEqual([first.version, last.version])
      asked[1]?.answer(listOf(last))
      await reading
      expect(live.getState().dialog).toMatchObject({ kind: 'adopt', preview: last })
      expect(asked).toHaveLength(2)
    })

    it('says nothing about a list that could not be read once another version was adopted', async () => {
      const { live, asked, listOf } = await openReading()
      const reading = live.previewAdoption(group.groupId, second)
      void live.previewAdoption(group.groupId, ref)
      asked[0]?.answer(failed('FOLDER_UNAVAILABLE'))
      await nextTask()
      asked[1]?.answer(listOf(ref))
      await reading
      expect(toasts).toEqual([])
      expect(live.getState().dialog).toMatchObject({ kind: 'adopt', preview: ref })
    })

    it('drops the list when the customer switches to another version of the same AI', async () => {
      const { live, asked, listOf, previewAdoption } = await openReading()
      const reading = live.previewAdoption(group.groupId, second)
      live.dropAdoptionPreview(group.groupId, 'claude')
      await live.selectVersion(group.groupId, ref)
      asked[0]?.answer(listOf(second))
      await reading
      expect(live.getState()).toMatchObject({ dialog: null, busy: false })
      // 再点采用照常重新读。
      const again = live.previewAdoption(group.groupId, second)
      asked[1]?.answer(listOf(second))
      await again
      expect(previewAdoption).toHaveBeenCalledTimes(2)
      expect(live.getState().dialog).toMatchObject({ kind: 'adopt', preview: second })
    })

    it('reads a version only once however often it is clicked', async () => {
      const { live, asked, listOf } = await openReading()
      const reading = live.previewAdoption(group.groupId, ref)
      await Promise.all([live.previewAdoption(group.groupId, ref), live.previewAdoption(group.groupId, ref)])
      asked[0]?.answer(listOf(ref))
      await reading
      expect(asked).toHaveLength(1)
    })
  })

  it('names the version in the notice when that AI made several', async () => {
    const codex = createMockGroupChatMember('codex')
    const [made] = codex.versions
    if (!made) throw new Error('the sample has no version')
    const several = { ...codex, versions: [{ ...made, number: 1 }, { ...made, number: 2 }] }
    const live = await open(createDomain({
      previewAdoption: async () => ok({ ...mockGroupChatAdoptionPreview, groupId: group.groupId, ...ref }), adopt: async () => ok(later({ adoption: ref, members: [several] })),
    }).domain)
    await live.previewAdoption(group.groupId, ref)
    await live.adopt({ previewId: mockGroupChatAdoptionPreview.previewId })
    expect(toasts.at(-1)?.text).toBe('已将 Codex 的第 1 版保存到“花店”')
  })

  it('gives the next continue a new number even when the page was left before the last answer', async () => {
    let accept: (result: unknown) => void = () => undefined
    const resume = vi.fn((_input: { clientRequestId: string }) => new Promise((resolve) => { accept = resolve }))
    const { domain } = createDomain({ resume })
    const keeper = createGroupChatKeeper()
    const first = await open(domain, keeper)
    const left = first.resume(group.groupId, 'codex')
    first.dispose()
    accept(ok(group))
    await left
    expect(keeper.requests.size).toBe(0)
  })

  it('waits for confirmation and rejects a cancelled undo even when another preview is open', async () => {
    const preview = { groupId: group.groupId, folderName: '花店', restore: ['首页.html'], remove: ['海报.png'], kept: [], blocked: [] }
    let count = 0
    const previewUndo = vi.fn(async () => ok({ ...preview, previewId: String(++count) }))
    const undoAdoption = vi.fn(async () => ok({ restored: 2, kept: [], blocked: [], group }))
    const live = await open(createDomain({ previewUndo, undoAdoption }).domain)
    await live.undo(group.groupId)
    expect(undoAdoption).not.toHaveBeenCalled()
    expect(live.getState().dialog).toMatchObject({ kind: 'confirm-undo', title: group.title, preview: { ...preview, previewId: '1' } })
    live.closeDialog()
    await live.undo(group.groupId)
    await live.confirmUndo('1')
    expect(undoAdoption).not.toHaveBeenCalled()
    await Promise.all([live.confirmUndo('2'), live.confirmUndo('2')])
    expect(undoAdoption).toHaveBeenCalledExactlyOnceWith({ groupId: group.groupId, previewId: '2' })
    expect(live.getState().dialog).toBeNull()
  })

  it('previews again after a change and never submits the replacement without a new click', async () => {
    const previewUndo = vi.fn(async () => ok({ groupId: group.groupId, folderName: '花店', previewId: 'first', restore: ['a'], remove: ['b'], kept: [] as string[], blocked: [] }))
    const undoAdoption = vi.fn(async () => failed('PREVIEW_EXPIRED'))
    const live = await open(createDomain({ previewUndo, undoAdoption }).domain)
    await live.undo(group.groupId)
    previewUndo.mockResolvedValueOnce(ok({ groupId: group.groupId, folderName: '花店', previewId: 'second', restore: ['a'], remove: [], kept: ['b'], blocked: [] }))
    await live.confirmUndo('first')
    expect(live.getState().dialog).toMatchObject({ kind: 'confirm-undo', preview: { previewId: 'second', kept: ['b'] } })
    await live.confirmUndo('first')
    expect(undoAdoption).toHaveBeenCalledTimes(1)
  })

  it('drops a late undo preview after moving to the new group page', async () => {
    const preview = { groupId: group.groupId, folderName: '花店', previewId: 'first', restore: ['a'], remove: [], kept: [], blocked: [] }
    let finish: () => void = () => undefined
    const previewUndo = vi.fn(() => new Promise((resolve) => { finish = () => resolve(ok(preview)) }))
    const live = await open(createDomain({ previewUndo }).domain)
    live.openGroup(group.groupId)
    const pending = live.undo(group.groupId)
    expect(previewUndo).toHaveBeenCalledExactlyOnceWith({ groupId: group.groupId })
    live.openNew()
    finish()
    await pending
    expect(live.getState().dialog).toBeNull()
  })

  it.each(['switch', 'close', 'stay'])('scopes a delayed undo preview failure to its visit and dialog on %s', async (action) => {
    const other = createMockGroupChatView({ groupId: '112233445566' })
    const preview = { groupId: group.groupId, folderName: '花店', previewId: 'first', restore: ['a'], remove: [], kept: [], blocked: [] }
    let finish: () => void = () => undefined
    const previewUndo = vi.fn(() => new Promise((resolve, reject) => {
      finish = () => action === 'close' ? reject(new Error('read failed')) : resolve(failed('FILE_IN_USE', '文件正在使用'))
    }))
    const live = await open(createDomain({
      getSnapshot: async () => ok({ lease, groups: [group, other], unreadable: 0 }),
      previewUndo: previewUndo.mockResolvedValueOnce(ok(preview)),
      undoAdoption: async () => ok({ restored: 0, kept: [], blocked: ['a'], group }),
    }).domain)
    live.openGroup(group.groupId)
    await live.undo(group.groupId)
    await live.confirmUndo('first')
    expect(live.getState().dialog).toMatchObject({ kind: 'undo', blocked: ['a'] })
    if (action !== 'close') live.closeDialog()
    const retry = live.undo(group.groupId)
    expect(previewUndo).toHaveBeenCalledTimes(2)
    if (action === 'close') live.closeDialog()
    if (action === 'switch') live.openGroup(other.groupId)
    finish()
    await retry
    expect(live.getState().dialog).toBeNull()
    expect(toasts).toEqual(action === 'stay' ? [{ text: '文件正在使用' }] : [])
  })

  it.each([1, 2])('distinguishes removed files from restored files when undoing %i changes', async (restored) => {
    const preview = { groupId: group.groupId, folderName: '花店', previewId: 'check', restore: restored === 2 ? ['a'] : [], remove: ['b'], kept: [], blocked: [] }
    const live = await open(createDomain({
      previewUndo: async () => ok(preview),
      undoAdoption: async () => ok({ restored, removed: 1, kept: [], blocked: [], group }),
    }).domain)
    await live.undo(group.groupId)
    await live.confirmUndo('check')
    expect(toasts).toEqual([{ text: restored === 2 ? '已撤销，改回 1 个文件，删除 1 个文件' : '已撤销，删除 1 个文件' }])
  })

  it('lists the files that were not undone, and only then', async () => {
    const undoAdoption = vi.fn(async () => ok({ restored: 2, kept: ['价目表.csv'], blocked: [] as string[], group }))
    const previewUndo = async () => ok({ groupId: group.groupId, folderName: '花店', previewId: 'check', restore: ['a', 'b'], remove: [], kept: ['价目表.csv'], blocked: [] })
    const live = await open(createDomain({ previewUndo, undoAdoption }).domain)
    await live.undo(group.groupId)
    await live.confirmUndo('check')
    expect(live.getState().dialog).toMatchObject({ kind: 'undo', kept: ['价目表.csv'] })
    undoAdoption.mockResolvedValueOnce({ ...ok({ restored: 3, kept: [], blocked: [], group }) })
    await live.undo(group.groupId)
    await live.confirmUndo('check')
    expect(live.getState().dialog).toBeNull()
    expect(toasts).toEqual([{ text: '已撤销，恢复了 3 个文件' }])
  })

  it('restores the folder left behind instead of undoing the current one, also on retry', async () => {
    const undoAdoption = vi.fn(async () => ok({ restored: 1, kept: [] as string[], blocked: ['价目表.csv'], group }))
    const live = await open(createDomain({ undoAdoption }).domain)
    await live.undo(group.groupId, notice)
    expect(undoAdoption).toHaveBeenLastCalledWith({ groupId: group.groupId, earlierFolder: true, notice: { noticeId: 'e1e1e1e1e1e1', reason: 'busy' } })
    expect(live.getState().dialog).toMatchObject({ kind: 'undo', blocked: ['价目表.csv'] })
    undoAdoption.mockResolvedValueOnce(ok({ restored: 2, kept: [], blocked: [], group }))
    await live.undo(group.groupId, notice)
    expect(toasts).toEqual([{ text: '已将 2 个文件改回写入前的内容' }])
  })

  it('keeps things as they are only for the notice the customer saw', async () => {
    const undoAdoption = vi.fn(async () => ok({ restored: 0, kept: [] as string[], blocked: [] as string[], group }))
    const live = await open(createDomain({ undoAdoption }).domain)
    await live.keepAsIs(group.groupId, 'e1e1e1e1e1e1')
    expect(undoAdoption).toHaveBeenCalledWith({ groupId: group.groupId, keepNoticeId: 'e1e1e1e1e1e1' })
    expect(toasts).toEqual([{ text: '已保留现状' }])
  })

  it('opens a kept file as one left by the last undo, and stays quiet when the customer still has to decide', async () => {
    const waiting = { ...group, unrestoredFiles: ['a.css'], unrestoredReason: 'changed' as const, unrestoredNoticeId: 'e1e1e1e1e1e1' }
    const undoAdoption = vi.fn(async () => ok({ restored: 0, kept: [] as string[], blocked: [] as string[], group: waiting }))
    const showInFolder = vi.fn(async () => ok({ shown: true as const }))
    const live = await open(createDomain({ undoAdoption, showInFolder }).domain)
    await live.undo(group.groupId, { ...notice, earlierFolder: false })
    expect(undoAdoption).toHaveBeenCalledWith({ groupId: group.groupId, notice: { noticeId: 'e1e1e1e1e1e1', reason: 'busy' } })
    expect(toasts).toEqual([])
    await live.showKept(group.groupId, 'a.css')
    expect(showInFolder).toHaveBeenCalledWith({ groupId: group.groupId, relativePath: 'a.css', kept: true })
  })

  it('can stop while something else is being submitted', async () => {
    const stop = vi.fn(async () => ok({ stopped: ['codex'], unconfirmed: [], group }))
    const live = await open(createDomain({ stop, followUp: () => new Promise(() => undefined) }).domain)
    void live.followUp(group.groupId, { text: '改', providerIds: ['codex'], attachments: [], references: [] })
    expect(live.getState().busy).toBe(true)
    await live.stop(group.groupId)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('asks once for a picture, and tells no page from one that could not be drawn', async () => {
    const getPagePicture = vi.fn(async ({ providerId }: { providerId: string }): Promise<unknown> => providerId === 'codex' ? ok(null) : failed('STORAGE_FAILED'))
    const live = await open(createDomain({ getPagePicture }).domain)
    live.openGroup(group.groupId)
    expect(live.pictureOf(group.groupId, ref, 'desktop')).toEqual({ status: 'loading' })
    live.pictureOf(group.groupId, ref, 'desktop')
    live.pictureOf(group.groupId, { providerId: 'claude', version: 1 }, 'desktop')
    await vi.waitFor(() => expect(live.pictureOf(group.groupId, { providerId: 'claude', version: 1 }, 'desktop')).toEqual({ status: 'failed' }))
    expect(live.pictureOf(group.groupId, ref, 'desktop')).toEqual({ status: 'none' })
    expect(getPagePicture).toHaveBeenCalledTimes(2)
    expect(toasts).toEqual([])
  })

  it('reads replies back once after a restart', async () => {
    const lost = later({ members: [createMockGroupChatMember('codex', { state: 'ready', answer: null })] })
    const readAnswers = vi.fn(async () => failed('STORAGE_FAILED'))
    const events = createDomain({ readAnswers, getSnapshot: async () => ok({ lease, groups: [lost], unreadable: 0 }) })
    const live = await open(events.domain)
    live.openGroup(lost.groupId)
    events.emit({ sessionRevision: 1, type: 'group-updated', group: lost })
    expect(readAnswers).toHaveBeenCalledTimes(1)
  })

  it('asks about a group whenever it is opened, so a folder that is gone is noticed', async () => {
    const { domain } = createDomain()
    const live = await open(domain)
    live.openGroup(group.groupId)
    live.openNew()
    live.openGroup(group.groupId)
    expect(domain.readAnswers).toHaveBeenCalledTimes(2)
  })

  it('puts the words back after sending was taken back', async () => {
    const live = await open(createDomain({ cancelStart: async () => ok({ removed: true }) }).domain)
    live.openGroup(group.groupId)
    await live.cancelStart(group.groupId)
    expect(live.getState()).toMatchObject({ currentGroupId: null, groups: [], draft: { text: group.requestText, folder: { kind: 'project', folderId: group.folder.folderId } } })
  })

  it('sends an added image by its own number', async () => {
    const image = { attachmentId: 'asset-1', name: '图片 1', kind: 'image', sizeBytes: 3 } as const
    const start = vi.fn(async () => ok(group))
    const chooseImages = vi.fn(async () => ok({ images: [image] }))
    const live = await open(createDomain({ start, chooseImages }).domain)
    live.changeDraft({ text: '做网页' })
    await live.addImages(null)
    expect(live.getState().draft?.attachments).toEqual([{ id: 'asset-1', name: '图片 1', icon: 'image', image: true }])
    await live.start()
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ attachments: [image] }))
  })

  it('hands over dropped pictures and never passes them on once the page belongs to someone else', async () => {
    const picture = { attachmentId: 'asset-1', name: '图片 1', kind: 'image' as const, mimeType: 'image/png', sizeBytes: 3 }
    const chooseImages = vi.fn(async () => ok({ images: [picture] }))
    const live = await open(createDomain({ chooseImages }).domain)
    const dropped = { files: [new File([new Uint8Array([1, 2, 3])], '门头.png')], folders: 0 }
    await live.addImages(null, { files: [], folders: 1 })
    expect(toasts).toEqual([{ text: '暂不支持拖入文件夹，请在新建时选择工作文件夹' }])
    expect(chooseImages).not.toHaveBeenCalled()
    await live.addImages(null, dropped)
    expect(chooseImages).toHaveBeenCalledWith({ attached: 0, files: [{ name: '门头.png', sizeBytes: 3, bytes: new Uint8Array([1, 2, 3]) }] })
    expect(live.getState().draft?.attachments).toHaveLength(1)
    const reading = live.addImages(null, dropped)
    await live.addImages(null, dropped)
    expect(toasts.at(-1)).toEqual({ text: '上一次选的还在添加，请稍后再拖一次' })
    live.dispose()
    await reading
    expect(chooseImages).toHaveBeenCalledOnce()
  })

  it('adds the same picture only once', async () => {
    const picture = (attachmentId: string, name: string) => ({ attachmentId, name, kind: 'image' as const, mimeType: 'image/png', sizeBytes: 3 })
    const chooseImages = vi.fn(async () => ok({ images: [picture('asset-1', '图片 1')] }))
    const live = await open(createDomain({ chooseImages }).domain)
    await live.addImages(null, 'paste')
    await live.addImages(null, 'paste')
    expect(live.getState().draft?.attachments).toHaveLength(1)
    expect(toasts).toEqual([{ text: '该图片已添加' }])
    chooseImages.mockResolvedValueOnce(ok({ images: [picture('asset-1', '图片 2'), picture('asset-2', '图片 3')] }))
    await live.addImages(null)
    expect(live.getState().draft?.attachments.map(({ id }) => id)).toEqual(['asset-1', 'asset-2'])
  })

  it('brings a half-written new chat back after a restart and starts it only when asked', async () => {
    const picture = { attachmentId: 'asset-1', name: '图片 1', kind: 'image' as const, mimeType: 'image/png', sizeBytes: 3 }
    const start = vi.fn(async (_input: { clientRequestId: string }) => failed('STORAGE_FAILED', '发送失败，请重试'))
    const inspectFolder = vi.fn(async () => ok(mockGroupChatInspection))
    const { domain } = createDomain({ start, inspectFolder, chooseImages: async () => ok({ images: [picture] }) })
    const first = await open(domain)
    first.changeDraft({ text: '做网页', providerIds: ['claude'] })
    first.changeDraft({ folder: { kind: 'project', folderId: 'flower-shop' } })
    first.changeDraft({ includeSecretFiles: true })
    await first.addImages(null)
    const { clientRequestId } = vi.mocked(domain.saveStartDraft).mock.lastCall![0]
    first.dispose()
    inspectFolder.mockClear()
    const again = await open(domain)
    const chips = [{ id: 'asset-1', name: '图片 1', icon: 'image', image: true }]
    // 点过的「仍要提供」不带回来，发出去以前再问一次。
    expect(again.getState()).toMatchObject({
      currentGroupId: null, draft: { text: '做网页', providerIds: ['claude'], folder: { kind: 'project', folderId: 'flower-shop' }, attachments: chips, includeSecretFiles: false },
    })
    expect(inspectFolder).toHaveBeenCalledWith({ folderId: 'flower-shop' })
    expect(start).not.toHaveBeenCalled()
    await again.start()
    expect(start.mock.calls[0][0]).toMatchObject({ clientRequestId, text: '做网页', attachments: [picture] })
    // 没收下的还在，改过又改回来，仍是同一次。
    again.changeDraft({ text: '做网页！' })
    again.changeDraft({ text: '做网页' })
    await again.start()
    expect(start.mock.calls[1][0].clientRequestId).toBe(clientRequestId)
  })

  it('leaves nothing behind once the new chat has started, and never replaces newer words with the stored ones', async () => {
    const { domain } = createDomain({ start: async () => ok(later({ title: '已开始' })) })
    const keeper = createGroupChatKeeper()
    const live = await open(domain, keeper)
    live.changeDraft({ text: '做网页' })
    const reading = open(domain, keeper)
    expect((await reading).getState().draft?.text).toBe('做网页')
    await store!.start()
    expect(keeper.startDraft).toEqual({ loaded: true, latest: null, notSaved: false })
    expect(keeper.work.draft).toBeNull()
  })

  it('says once that a new chat could not be kept, and asks before leaving only then', async () => {
    const scope = {}
    const saveStartDraft = vi.fn(async (_draft: GroupChatStartDraft): Promise<unknown> => failed('STORAGE_FAILED'))
    const live = await open(createDomain({ saveStartDraft }).domain, groupChatKeeperOf(scope))
    live.changeDraft({ text: '做' })
    live.changeDraft({ text: '做网页' })
    await nextTask()
    live.changeDraft({ text: '做网页吧' })
    await nextTask()
    expect(toasts).toEqual([{ text: '这段内容没能保存到电脑，退出账号或关闭星芒后可能丢失' }])
    expect(pageDraftLabels(scope)).toEqual(['AI 群聊'])
    saveStartDraft.mockResolvedValue(ok(null))
    // 回到这一页会再存一次，存成了就不再拦。
    const again = await open(createDomain({ saveStartDraft }).domain, groupChatKeeperOf(scope))
    await nextTask()
    expect(again.getState().draft?.text).toBe('做网页吧')
    expect(pageDraftLabels(scope)).toEqual([])
    expect(toasts).toEqual([])
  })

  it('says that the words of last time cannot be read instead of showing an empty box silently', async () => {
    const live = await open(createDomain({ readStartDraft: async () => failed('STORAGE_FAILED') }).domain)
    expect(live.getState()).toMatchObject({ phase: 'ready', draft: null })
    expect(toasts).toEqual([{ text: '上次没发出去的内容暂时读不出来，请重新打开群聊再试' }])
  })

  it('adds no more pictures than can go out together, and says so', async () => {
    expect(maximumImageBytes).toBe(GROUP_CHAT_LIMITS.imageBytes)
    const megabyte = 1024 ** 2
    const picture = (attachmentId: string, sizeBytes: number) => ({ attachmentId, name: attachmentId, kind: 'image' as const, mimeType: 'image/png', sizeBytes })
    const chooseImages = vi.fn(async () => ok({ images: [picture('asset-1', 2 * megabyte), picture('asset-2', 2 * megabyte)] }))
    const live = await open(createDomain({ chooseImages }).domain)
    await live.addImages(null)
    chooseImages.mockResolvedValueOnce(ok({ images: [picture('asset-3', 2 * megabyte), picture('asset-4', 1)] }))
    await live.addImages(null)
    expect(live.getState().draft?.attachments.map(({ id }) => id)).toEqual(['asset-1', 'asset-2'])
    expect(toasts).toEqual([{ text: '图片合计不能超过 6 MB，请减少图片' }])
    // 正好 6 MB 的加得进来，已经加过的那张不算两遍。
    chooseImages.mockResolvedValueOnce(ok({ images: [picture('asset-1', 2 * megabyte), picture('asset-3', 2 * megabyte)] }))
    await live.addImages(null)
    expect(live.getState().draft?.attachments).toHaveLength(3)
    expect(toasts).toHaveLength(1)
  })

  it('adds the good pictures and says which could not be added', async () => {
    const image = { attachmentId: 'asset-1', name: '图片 1', kind: 'image' as const, mimeType: 'image/png', sizeBytes: 3 }
    const chooseImages = vi.fn(async () => ok({ images: [image], skippedReason: '“b.png”是空文件，没有内容。' }))
    const live = await open(createDomain({ chooseImages }).domain)
    await live.addImages(null)
    expect(live.getState().draft?.attachments).toHaveLength(1)
    await live.addImages(null)
    expect(live.getState().draft?.attachments).toHaveLength(1)
    expect(toasts).toEqual([{ text: '“b.png”是空文件，没有内容。' }, { text: '该图片已添加。“b.png”是空文件，没有内容。' }])
  })

  it('reads the answers of an earlier round once, and again when another AI has moved on', async () => {
    const members = ['dsh', 'codex'].map((providerId) => ({ ...group.members[0], providerId, round: 1 }))
    const rounds = [1, 2].map((number) => ({ number, text: `${number}`, attachments: [], askedAt: group.createdAt, members: members.map(({ providerId }) => ({ providerId, end: null })) }))
    const asked = { ...group, rounds, members: [{ ...members[0], round: 2 }, members[1]] }
    const readRound = vi.fn(async () => ok({ answers: [{ providerId: 'dsh', text: '一甲' }, { providerId: 'codex', text: null }] as { providerId: string; text: string | null }[] }))
    const events = createDomain({ readRound, readAnswers: async () => ok(asked), getSnapshot: async () => ok({ lease, groups: [asked], unreadable: 0 }) })
    const live = await open(events.domain)
    live.openGroup(group.groupId)
    expect(live.answersOf(group.groupId, 1)).toBeUndefined()
    await vi.waitFor(() => expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '一甲', codex: null }))
    expect(readRound).toHaveBeenCalledTimes(1)
    readRound.mockResolvedValueOnce(ok({ answers: [{ providerId: 'dsh', text: '一甲' }, { providerId: 'codex', text: '一乙' }] }))
    events.emit({ type: 'group-updated', sessionRevision: 1, group: { ...asked, updatedAt: '2099-01-01T00:00:00.000Z', members: members.map((member) => ({ ...member, round: 2 })) } })
    // 没读回来以前还显示上一次读到的，不闪成空的。
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '一甲', codex: null })
    await vi.waitFor(() => expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '一甲', codex: '一乙' }))
    expect(readRound).toHaveBeenCalledTimes(2)
  })

  it('retries a missed earlier reply even if the member skipped all following rounds', async () => {
    const history = historyGroup(2, 1)
    const missing = { ...history, members: history.members.map((member) => ({ ...member, answer: null })) }
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult('甲', '补回了'))
      .mockResolvedValueOnce(roundResult('甲', null))
    const { live } = await openHistory(missing, readRound)
    live.answersOf(group.groupId, 1)
    await nextTask()
    live.answersOf(group.groupId, 1, true)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '甲', codex: '补回了' })
    expect(readRound.mock.calls.map(([input]) => input.round)).toEqual([1, 1])
  })

  it.each(['stopped', 'failed', 'interrupted'] as const)('reads a skipped %s partial reply in place and retries only that round without sending', async (state) => {
    const history = historyGroup(2, 1)
    const [first, second] = history.members
    const skipped = { ...second, state, answer: null, hasProgress: true }
    const missing = { ...history, members: [first, skipped] }
    const resume = vi.fn<GroupChatDomain['resume']>()
    const followUp = vi.fn<GroupChatDomain['followUp']>()
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult(null, '写到一半的原文'))
      .mockResolvedValueOnce(roundResult('完整回答', null))
    const { live } = await openHistory(missing, readRound, { resume, followUp })
    live.answersOf(group.groupId, 1)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '完整回答', codex: null })
    live.answersOf(group.groupId, 1, true)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '完整回答', codex: '写到一半的原文' })
    expect(live.getState().groups[0].members[1]).toEqual(skipped)
    expect(readRound.mock.calls.map(([input]) => input.round)).toEqual([1, 1])
    expect(resume).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })

  it.each(['during', 'after'] as const)('refreshes a skipped reply when a stale read returns %s another attempt at the same round', async (when) => {
    const history = historyGroup(2, 1)
    const [first, second] = history.members
    const stopped = { ...second, state: 'stopped' as const, answer: null, hasProgress: true, finishedAt: history.updatedAt }
    let finish: (value: ReturnType<typeof roundResult>) => void = () => undefined
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult('甲', '已保存的半段'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { live, emit } = await openHistory({ ...history, members: [first, stopped] }, readRound)
    live.answersOf(group.groupId, 1)
    await nextTask()
    // 点「继续」后切到成品页，期间不再渲染问答。又停下时仍需读这一轮。
    emit({ type: 'group-updated', sessionRevision: 1, group: later({ ...history, members: [first, { ...stopped, state: 'running', finishedAt: undefined }] }) })
    if (when === 'during') finish(roundResult('甲', null))
    await nextTask()
    const ended = '2030-01-01T00:00:01.000Z'
    emit({ type: 'group-updated', sessionRevision: 1, group: later({ ...history, members: [first, { ...stopped, finishedAt: ended }] }, ended) })
    if (when === 'after') finish(roundResult('甲', null))
    await nextTask()
    live.answersOf(group.groupId, 1)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '甲', codex: '已保存的半段' })
    expect(readRound).toHaveBeenCalledTimes(2)
  })

  it('does not reuse a pending read when a missing current answer is restored and then becomes history', async () => {
    const history = historyGroup(2, 1)
    const missing = { ...history, members: history.members.map((member) => ({ ...member, answer: null })) }
    let finish: (value: ReturnType<typeof roundResult>) => void = () => undefined
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult('甲', '乙'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { live, emit } = await openHistory(missing, readRound)
    live.answersOf(group.groupId, 1)
    await nextTask()
    emit({ type: 'group-updated', sessionRevision: 1, group: later(history) })
    finish(roundResult('甲', null))
    await nextTask()
    emit({ type: 'group-updated', sessionRevision: 1, group: later(historyGroup(2), '2031-01-01T00:00:00.000Z') })
    live.answersOf(group.groupId, 1)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '甲', codex: '乙' })
  })

  it('ignores a late answer from before another member moved on', async () => {
    let finish: (value: ReturnType<typeof roundResult>) => void = () => undefined
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult('甲', '乙'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { live, emit } = await openHistory(historyGroup(2, 1), readRound)
    live.answersOf(group.groupId, 1)
    await nextTask()
    expect(readRound).toHaveBeenCalledTimes(1)
    emit({ type: 'group-updated', sessionRevision: 1, group: { ...historyGroup(2), updatedAt: '2030-01-01T00:00:00.000Z' } })
    live.answersOf(group.groupId, 1)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '甲', codex: '乙' })
    finish(roundResult('旧的', null))
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '甲', codex: '乙' })
  })

  it.each(['reopen', 'account change'])('discards reads from a previous visit after %s even for the same group id', async (mode) => {
    let finish: (value: ReturnType<typeof roundResult>) => void = () => undefined
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult('新的', '乙'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const history = historyGroup(2)
    let userId = 7
    const { live } = await openHistory(history, readRound, { getSnapshot: async () => ok({ lease: { ...lease, userId }, groups: [history], unreadable: 0 }) })
    live.answersOf(group.groupId, 1)
    await nextTask()
    if (mode === 'account change') {
      userId += 1
      await live.load()
    } else live.openNew()
    live.openGroup(group.groupId)
    live.answersOf(group.groupId, 1)
    await nextTask()
    finish(roundResult('旧的', null))
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '新的', codex: '乙' })
  })

  it('drops cached replies and late reads when a group is removed', async () => {
    let finish: (value: ReturnType<typeof ok<GroupChatView>>) => void = () => undefined
    const history = historyGroup(2)
    const { live, emit } = await openHistory(history, async () => roundResult('甲', '乙'), {
      readAnswers: () => new Promise((resolve) => { finish = resolve }),
    })
    live.answersOf(group.groupId, 1)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '甲', codex: '乙' })
    emit({ type: 'group-removed', sessionRevision: 1, groupId: group.groupId })
    finish(ok(history))
    await nextTask()
    expect(live.getState()).toMatchObject({ groups: [], currentGroupId: null })
    expect(live.getState().rounds).toEqual({})
  })

  it('retries only the requested failed round, keeping valid and empty replies', async () => {
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => roundResult(null, '补回'))
      .mockResolvedValueOnce(roundResult('', null))
      .mockResolvedValueOnce(roundResult('甲', '乙'))
      .mockRejectedValueOnce(new Error('failed'))
    const { live } = await openHistory(historyGroup(3), readRound)
    live.answersOf(group.groupId, 1)
    live.answersOf(group.groupId, 2)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '', codex: null })
    expect(live.answersOf(group.groupId, 2, true)).toEqual({ dsh: '甲', codex: '乙' })
    live.answersOf(group.groupId, 1, true)
    live.answersOf(group.groupId, 1, true)
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '' })
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '', codex: null })
    expect(toasts).toEqual([])
    live.answersOf(group.groupId, 1, true)
    await nextTask()
    expect(live.answersOf(group.groupId, 1)).toEqual({ dsh: '', codex: '补回' })
    expect(readRound.mock.calls.map(([input]) => input.round)).toEqual([1, 2, 1, 1])
  })

  it('defers and bounds history reads, drains the queue and cancels unopened rounds when leaving', async () => {
    let release: () => void = () => undefined
    let gate = new Promise<void>((resolve) => { release = resolve })
    const readRound = vi.fn<GroupChatDomain['readRound']>(async () => {
      await gate
      return roundResult('甲', '乙')
    })
    const { live } = await openHistory(historyGroup(13), readRound)
    const readAll = () => {
      for (let round = 1; round <= 12; round += 1) {
        live.answersOf(group.groupId, round)
        live.answersOf(group.groupId, round)
      }
    }
    readAll()
    expect(readRound).not.toHaveBeenCalled()
    await nextTask()
    expect(readRound).toHaveBeenCalledTimes(4)
    release()
    await nextTask()
    expect(readRound).toHaveBeenCalledTimes(12)
    expect(Object.keys(live.getState().rounds)).toHaveLength(12)
    live.openGroup(group.groupId)
    gate = new Promise<void>((resolve) => { release = resolve })
    readAll()
    await nextTask()
    live.openNew()
    release()
    await nextTask()
    expect(readRound).toHaveBeenCalledTimes(16)
    expect(live.getState().rounds).toEqual({})
  })

  it('takes pasted pictures from the clipboard, and says so when there is none', async () => {
    const image = { attachmentId: 'asset-1', name: '图片 1', kind: 'image' as const, mimeType: 'image/png', sizeBytes: 3 }
    const chooseImages = vi.fn(async () => ok({ images: [image] }))
    const live = await open(createDomain({ chooseImages }).domain)
    await live.addImages(group.groupId, 'paste')
    expect(chooseImages).toHaveBeenCalledWith({ attached: 0, source: 'paste' })
    expect(live.getState().followUps[group.groupId]?.attachments).toHaveLength(1)
    chooseImages.mockResolvedValueOnce(ok({ images: [] }))
    await live.addImages(group.groupId, 'paste')
    expect(toasts).toEqual([{ text: '仅支持粘贴 PNG、JPG 和 WebP 图片' }])
  })
})
