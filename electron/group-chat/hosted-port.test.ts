import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { createFakeHostedChatPort } from '../native-chat/internal/fake.test-support'
import { failure } from '../native-chat/service-scope'
import { conversationTooLargeMessage } from '../native-chat/types'
import { deepSeekOffMessage } from '../remote-features'
import { createHostedGroupChatPort } from './hosted-port'
import type { GroupChatTurnEvent } from './port'

const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
const photo = { attachmentId: 'photo-1', name: '图片 1', kind: 'image', sizeBytes: 3 } as const

async function setUp(receipt?: { requestSent?: boolean; sendUnconfirmed?: true }) {
  const chats = createFakeHostedChatPort({ origin: 'group', lease })
  if (receipt) {
    const { subscribe } = chats.port
    chats.port.subscribe = listener => subscribe(event => listener(
      event.type === 'failed' || event.type === 'stopped' ? { ...event, ...receipt } : event,
    ))
  }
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

  it('does not tell the customer to set up a member that is switched off for everyone', async () => {
    const { chats, port } = await setUp()
    const provider = { id: 'dsh', displayName: 'DeepSeek', availability: 'not-configured', billingSource: { activeSource: null } }
    const list = vi.spyOn(chats.port, 'listProviders')
    for (const [unavailableReason, shown] of [[deepSeekOffMessage, '已暂时停用'], [undefined, '未配置']] as const) {
      list.mockResolvedValueOnce({ ok: true, data: { providers: [{ ...provider, unavailableReason }] } as never })
      expect(await port.listMembers({ lease })).toMatchObject([{ providerId: 'dsh', available: false, unavailableReason: shown }])
    }
  })

  it('never offers a command or an incomplete request as a plain write', async () => {
    const { chats, events, send } = await setUp()
    await send()
    void chats.turns[0].askApproval({ approval: { complete: false }, writeTargets: [{ absolutePath: '/work/a', change: 'create' }] })
    expect(events.find((event) => event.type === 'request-opened')).toMatchObject({ writeTargets: null })
  })

  it('never offers an outside edit as an allowed target regardless of the file names or order', async () => {
    const inside = fc.array(fc.string(), { maxLength: 5 }).map((names) => names.map((displayName) => ({ displayName, outsideProjectFolder: false })))
    await fc.assert(fc.asyncProperty(inside, fc.string(), inside, fc.boolean(), async (before, displayName, after, complete) => {
      const { chats, events, send, port } = await setUp()
      await send()
      const [turn] = chats.turns
      // 即使下层同时给了一条看似可放行的内部路径，也不能拿它盖过越界标记。
      void turn.askApproval({
        approval: { kind: 'edit-file', complete, files: [...before, { displayName, outsideProjectFolder: true }, ...after] },
        writeTargets: [{ absolutePath: '/work/index.html', change: 'create' }],
      })
      expect(events.at(-1)).toMatchObject({ type: 'request-opened', outsideWrite: true, writeTargets: null })
      turn.complete()
      port.dispose()
    }))
  })

  it('tells a message that never left from one that may have arrived, and repeats neither', async () => {
    const { chats, send } = await setUp()
    chats.failNextSend('not-sent')
    expect(await send()).toMatchObject({ status: 'rejected' })
    chats.failNextSend('unknown')
    expect(await send()).toEqual({ status: 'unknown' })
    expect(chats.turns).toHaveLength(0)
  })

  it.each(['failed', 'stopped'] as const)('preserves an unconfirmed send on a %s event arriving before the receipt', async type => {
    const { chats, send, events, target } = await setUp({ sendUnconfirmed: true })
    const { send: submit } = chats.port
    const sent = vi.spyOn(chats.port, 'send').mockImplementationOnce(async input => {
      await submit(input)
      if (type === 'failed') chats.turns[0].fail()
      else await chats.port.stop(target)
      return { outcome: 'unknown', error: failure('NETWORK_ERROR') }
    })
    expect(await send()).toEqual({ status: 'unknown' })
    expect(events).toMatchObject([{ type, sendUnconfirmed: true }])
    expect(sent).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed resume unsent and uses the same model hint as a new turn', async () => {
    const { chats, port, target, send } = await setUp()
    await port.close(target)
    vi.spyOn(chats.port, 'resume').mockResolvedValueOnce({ ok: false, error: failure('MODEL_UNAVAILABLE') })
    const submit = vi.spyOn(chats.port, 'send')
    expect(await send()).toMatchObject({
      status: 'rejected', failure: { code: 'MODEL_UNAVAILABLE', customerMessage: '这个模型暂时用不了，换一个模型试试' },
    })
    expect(submit).not.toHaveBeenCalled()
  })

  it.each([false, true, undefined])('warns of possible charges based on delivery even before the first word: %s', async (requestSent) => {
    const { chats, send, events } = await setUp({ requestSent })
    await send()
    chats.turns[0].fail(failure('MODEL_TEMPORARILY_UNAVAILABLE'))
    const event = events.at(-1)
    if (event?.type !== 'failed') throw new Error('missing failure')
    expect(event.hasProgress).toBe(false)
    expect(event).not.toHaveProperty('sendUnconfirmed')
    expect(event.failure.customerMessage).toBe('这个模型暂时用不了，换一个模型试试')
    expect(event.mayHaveCharged).toBe(requestSent === false ? undefined : true)
    expect(chats.turns).toHaveLength(1)
  })

  it.each([false, true, undefined])('says the same about a lost connection and a stop before the first word: %s', async (requestSent) => {
    const { chats, send, events, port, target } = await setUp({ requestSent })
    await send()
    chats.turns[0].fail(failure('NETWORK_ERROR'))
    expect(events.at(-1)).toMatchObject({ type: 'failed', hasProgress: false })
    expect('mayHaveCharged' in (events.at(-1) ?? {})).toBe(requestSent !== false)
    await send()
    await port.stop(target)
    expect(events.at(-1)).toMatchObject({ type: 'stopped', hasProgress: false })
    expect('mayHaveCharged' in (events.at(-1) ?? {})).toBe(requestSent !== false)
    await send()
    chats.turns[2].text('写到一半')
    chats.turns[2].fail(failure('NETWORK_ERROR'))
    expect(events.at(-1)).toMatchObject({ type: 'failed', hasProgress: true })
    expect(events.at(-1)).not.toHaveProperty('mayHaveCharged')
  })

  it.each(['INSUFFICIENT_BALANCE', 'PROVIDER_UNAVAILABLE'] as const)('keeps a genuine %s distinct from a model failure', async (code) => {
    const { chats, send, events } = await setUp()
    await send()
    const error = failure(code)
    chats.turns[0].fail(error)
    expect(events.at(-1)).toMatchObject({ type: 'failed', failure: error })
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

  describe('while a picture is still being read', () => {
    async function readSlowly() {
      const world = await setUp()
      let finish = (): void => undefined
      world.readImage.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ bytes: new Uint8Array([1]) }) }))
      const sending = world.send({ attachments: [photo] })
      await vi.waitFor(() => expect(world.readImage).toHaveBeenCalledTimes(1))
      return { ...world, sending, finish: () => finish() }
    }
    const cancelled = { status: 'rejected', failure: { code: 'CANCELLED', customerMessage: '已取消', retryable: false } }

    it('gives the message up as soon as it is stopped', async () => {
      const { chats, port, target, sending, finish } = await readSlowly()
      const stopping = port.stop(target)
      const waited = new Promise((resolve) => setTimeout(() => resolve('还在等图片读完'), 200))
      expect(await Promise.race([sending, waited])).toEqual(cancelled)
      finish()
      await new Promise((resolve) => setImmediate(resolve))
      expect(chats.turns).toHaveLength(0)
      expect(await stopping).toEqual({ closed: true, unsent: true })
      expect(await port.stop(target)).toEqual({ closed: true })
    })

    it('gives it up even if the chat did not answer the stop, and does not let the next message carry it along', async () => {
      const { chats, port, target, send, sending, finish } = await readSlowly()
      vi.spyOn(chats.port, 'stop').mockResolvedValueOnce({ ok: false, error: { code: 'ACCOUNT_SWITCHED', customerMessage: '当前账号已切换', retryable: false } })
      expect(await port.stop(target)).toMatchObject({ closed: false })
      chats.accountSwitched(lease)
      expect(await send({ text: '继续' })).toMatchObject({ status: 'accepted' })
      finish()
      expect(await sending).toEqual(cancelled)
      expect(chats.turns.map(({ input }) => input.text)).toEqual(['继续'])
    })

    it('gives it up when the sign-in changes, also when nobody stopped it', async () => {
      const { chats, sending, finish } = await readSlowly()
      chats.accountSwitched(lease)
      finish()
      expect(await sending).toEqual(cancelled)
      expect(chats.turns).toHaveLength(0)
    })
  })

  it('gives a message up that is stopped while its conversation is still being picked up', async () => {
    const { chats, port, target, send } = await setUp()
    await port.close(target)
    const { resume } = chats.port
    let open = (): void => undefined
    vi.spyOn(chats.port, 'resume').mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { open = resolve })
      return resume(input)
    })
    const sending = send()
    expect(await port.stop(target)).toMatchObject({ closed: true })
    open()
    expect(await sending).toMatchObject({ status: 'rejected', failure: { code: 'CANCELLED' } })
    await new Promise((resolve) => setImmediate(resolve))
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

  it('keeps the receipt uncertain while the tool is still closing', async () => {
    const { chats, events, send } = await setUp({ sendUnconfirmed: true })
    chats.loseTool()
    const submit = chats.port.send
    vi.spyOn(chats.port, 'send').mockImplementationOnce(async input => {
      await submit(input)
      chats.turns[0].fail()
      return { outcome: 'unknown', error: failure('NETWORK_ERROR') }
    })
    expect(await send()).toEqual({ status: 'unknown' })
    expect(events).toMatchObject([{ type: 'activity', sendUnconfirmed: true }])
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
