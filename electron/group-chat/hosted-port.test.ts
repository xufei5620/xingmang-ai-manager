import { describe, expect, it, vi } from 'vitest'
import { createFakeHostedChatPort } from '../native-chat/internal/fake.test-support'
import { conversationTooLargeMessage } from '../native-chat/types'
import { createHostedGroupChatPort } from './hosted-port'
import type { GroupChatTurnEvent } from './port'

const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
const photo = { attachmentId: 'photo-1', name: '图片 1', kind: 'image', sizeBytes: 3 } as const

async function setUp() {
  const chats = createFakeHostedChatPort({ origin: 'group', lease })
  const readImage = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }))
  const port = createHostedGroupChatPort({ port: chats.port, readImage })
  const events: GroupChatTurnEvent[] = []
  port.subscribe((event) => events.push(event))
  const { conversationId } = await port.openConversation({ lease, providerId: 'codex', folderPath: '/work', title: '花店' })
  const target = { lease, conversationId, folderPath: '/work' }
  let count = 0
  const send = (extra: Partial<Parameters<typeof port.send>[0]> = {}) => port.send({ ...target, clientRequestId: `request-${count += 1}`, text: '做网页', attachments: [], ...extra })
  return { chats, port, readImage, events, conversationId, target, send }
}

describe('group chat on top of the hosted chats', () => {
  it('asks before every write and passes the answer through', async () => {
    const { chats, events, conversationId, send, port, target } = await setUp()
    const outcome = await send({ attachments: [photo] })
    expect(chats.opened()[0]).toMatchObject({ providerId: 'codex', projectPath: '/work', permission: 'ask-every-write' })
    const [turn] = chats.turns
    expect(outcome).toEqual({ status: 'accepted', turnId: turn.turnId })
    expect(turn.input).toMatchObject({ permission: 'ask-every-write', images: [{ bytes: new Uint8Array([1, 2, 3]) }] })
    const decision = turn.askApproval({ writeTargets: [{ absolutePath: '/work/a.html', change: 'create' }] })
    const opened = events.find((event) => event.type === 'request-opened')
    expect(opened).toMatchObject({ conversationId, turnId: turn.turnId, writeTargets: { paths: ['/work/a.html'] } })
    if (opened?.type !== 'request-opened') throw new Error('nothing was asked')
    const { requestId } = opened.request
    await port.respond({ ...target, response: { kind: 'permission', requestId, conversationId, decision: 'allow-once' } })
    expect(await decision).toEqual({ decision: 'allow-once' })
    turn.complete('好了')
    expect(events.at(-1)).toEqual({ type: 'completed', conversationId, turnId: turn.turnId, answer: '好了' })
  })

  it('never offers a command or an incomplete request as a plain write', async () => {
    const { chats, events, send } = await setUp()
    await send()
    void chats.turns[0].askApproval({ approval: { complete: false }, writeTargets: [{ absolutePath: '/work/a', change: 'create' }] })
    expect(events.find((event) => event.type === 'request-opened')).toMatchObject({ writeTargets: null })
  })

  it('tells a message that never left from one that may have arrived, and repeats neither', async () => {
    const { chats, send } = await setUp()
    chats.failNextSend('not-sent')
    expect(await send()).toMatchObject({ status: 'rejected' })
    chats.failNextSend('unknown')
    expect(await send()).toEqual({ status: 'unknown' })
    expect(chats.turns).toHaveLength(0)
  })

  it('says to start a new group chat, not a new conversation, once the pictures no longer fit', async () => {
    const { chats, send } = await setUp()
    vi.spyOn(chats.port, 'send').mockResolvedValue({
      outcome: 'not-sent', error: { code: 'ATTACHMENT_LIMIT_EXCEEDED', customerMessage: conversationTooLargeMessage, retryable: false },
    })
    expect(await send()).toMatchObject({ status: 'rejected', failure: { customerMessage: expect.stringContaining('请新建群聊') } })
  })

  it('sends nothing when an attachment cannot be read', async () => {
    const { chats, readImage, send } = await setUp()
    readImage.mockRejectedValueOnce(new Error('ENOENT /Users/x/photo.png'))
    expect(await send({ attachments: [photo] })).toEqual({
      status: 'rejected', failure: { code: 'INVALID_INPUT', customerMessage: '附件无法读取，请重新添加', retryable: false },
    })
    expect(chats.turns).toHaveLength(0)
  })

  it('counts the pictures by what was read, not by what the interface said', async () => {
    const { chats, readImage, send } = await setUp()
    readImage.mockResolvedValue({ bytes: new Uint8Array(2 * 1024 ** 2) })
    expect(await send({ attachments: [photo, photo, photo, photo] })).toMatchObject({ status: 'rejected', failure: { customerMessage: '图片合计不能超过 6 MB，请减少图片' } })
    expect(chats.turns).toHaveLength(0)
    expect(await send({ attachments: [photo, photo, photo] })).toMatchObject({ status: 'accepted' })
  })

  it('picks a conversation up again after a restart, and knows that nothing was running', async () => {
    const { chats, target } = await setUp()
    chats.restart()
    const reopened = createHostedGroupChatPort({ port: chats.port, readImage: async () => ({ bytes: new Uint8Array() }) })
    expect(await reopened.stop(target)).toEqual({ closed: true })
    expect(await reopened.close(target)).toEqual({ closed: true })
    expect(await reopened.send({ ...target, clientRequestId: 'request-1', text: '继续', attachments: [] })).toMatchObject({ status: 'accepted' })
  })

  it('picks it up again after it was let go or the sign-in was renewed', async () => {
    const { chats, port, target, send } = await setUp()
    expect(await port.close(target)).toEqual({ closed: true })
    expect(await send()).toMatchObject({ status: 'accepted' })
    chats.turns[0].complete()
    chats.accountSwitched({ ...lease, sessionRevision: 2 })
    expect(await send({ lease: { ...lease, sessionRevision: 2 } })).toMatchObject({ status: 'accepted' })
    expect(await send()).toMatchObject({ status: 'rejected', failure: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('holds a result back while the tool may still be writing', async () => {
    const { chats, port, target, events, send, conversationId } = await setUp()
    await send()
    const [turn] = chats.turns
    chats.loseTool()
    turn.complete('好了')
    expect(events.some((event) => event.type === 'completed')).toBe(false)
    expect(await port.stop(target)).toEqual({ closed: false })
    vi.spyOn(chats.port, 'stop').mockResolvedValueOnce({ ok: true, data: { stoppedTurnId: null, toolClosed: true } })
    expect(await port.stop(target)).toEqual({ closed: true })
    expect(events.at(-1)).toEqual({ type: 'completed', conversationId, turnId: turn.turnId, answer: '好了' })
  })
})
