import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRig, pairFeishu, take, xiaoming, type Rig } from './remote-control.test-support'

let rig: Rig
beforeEach(async () => {
  rig = createRig()
  await pairFeishu(rig)
  await say('做一件事')
  rig.feishu.texts.splice(0)
})
afterEach(() => rig.cleanUp())

async function say(text: string): Promise<void> {
  rig.feishu.say(text)
  await rig.clock.settle()
}

const lastSaid = () => rig.feishu.said().at(-1) ?? ''

async function ask(...input: Parameters<ReturnType<typeof rig.chats.turn>['askApproval']>) {
  rig.chats.turn().askApproval(...input)
  await rig.clock.settle()
  return rig.feishu.cards.at(-1)
}

describe('approving from the phone', () => {
  it('sends a card with a number and a one-time nonce, and allows once', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    expect(card.message.request).toMatchObject({ approvalId: '1', nonce: expect.stringMatching(/^nonce_/) })
    expect(card.message.text).toContain('npm test')
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toEqual([{ requestId: expect.any(String), decision: 'allow-once' }])
    expect(card.outcome).toBe('accepted')
  })

  it('refuses from the phone', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    rig.feishu.press(card, 'decline')
    await rig.clock.settle()
    expect(rig.chats.responses[0].decision).toBe('deny')
    expect(card.outcome).toBe('declined')
  })

  it('takes 同意 1 and 拒绝 2 as well, but never without a number', async () => {
    await ask()
    await say('同意')
    expect(lastSaid()).toContain('请带上编号')
    expect(rig.chats.responses).toHaveLength(0)
    await say('同意 9')
    expect(lastSaid()).toBe('没有第 9 条待确认的操作。')
    await say('同意 1')
    expect(rig.chats.responses.map(({ decision }) => decision)).toEqual(['allow-once'])
    await ask()
    await say('拒绝 2')
    expect(rig.chats.responses.map(({ decision }) => decision)).toEqual(['allow-once', 'deny'])
    await say('同意 2')
    expect(lastSaid()).toBe('第 2 条已经处理过了。')
    expect(rig.chats.responses).toHaveLength(2)
  })

  it.each([null, 'forged', undefined])('ignores a card with the wrong nonce (%s)', async (nonce) => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    rig.feishu.press(card, 'accept', nonce === undefined ? 'nonce_00000000' : nonce)
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(0)
    expect(lastSaid()).toContain('已失效')
  })

  it('works only once', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    rig.feishu.press(card, 'accept')
    rig.feishu.press(card, 'accept')
    rig.feishu.press(card, 'decline')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(1)
  })

  it('sends no card with an allow button for what may only be refused', async () => {
    const card = await ask({ showCommandReasons: [{ code: 'requires-elevation' }] })
    expect(card).toBeUndefined()
    expect(lastSaid()).toContain('需要管理员权限')
    await say('同意 1')
    expect(rig.chats.responses).toHaveLength(0)
    expect(lastSaid()).toContain('不能在手机上同意')
    await say('拒绝 1')
    expect(rig.chats.responses.map(({ decision }) => decision)).toEqual(['deny'])
  })

  it('does not count as agreed when the content never reached the phone', async () => {
    rig.feishu.failSending = true
    await ask()
    rig.feishu.failSending = false
    await say('同意 1')
    expect(rig.chats.responses).toHaveLength(0)
    await say('状态')
    expect(rig.feishu.cards).toHaveLength(1)
    await say('同意 1')
    expect(rig.chats.responses).toHaveLength(1)
  })

  it('says so when the answer did not take effect, and lets it be answered again', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    rig.chats.respondFails = true
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(lastSaid()).toContain('没有生效')
    rig.chats.respondFails = false
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(1)
  })

  it('goes on counting after a restart so an old number cannot hit a new request', async () => {
    await ask()
    rig.chats.turn().complete()
    await rig.clock.settle()
    await rig.remote.dispose()
    const again = rig.reopen()
    await again.remote.follow(xiaoming)
    take(await again.remote.service.setEnabled({ channel: 'feishu', enabled: true }))
    await again.clock.settle()
    again.feishu.say('再做一件', { messageId: 'after-restart' })
    await again.clock.settle()
    rig.chats.turn().askApproval()
    await again.clock.settle()
    expect(again.feishu.cards[0].message.request.approvalId).toBe('2')
    await again.remote.dispose()
  })
})

describe('many requests in one task', () => {
  it('numbers and shows them in the order they were asked, each with its own ten minutes', async () => {
    const commands = ['Get-Content a.md', 'Get-Content b.md', 'npm test', 'git status', 'npm run build']
    for (const command of commands) {
      rig.chats.turn().askApproval({ command })
      await rig.clock.settle()
      await rig.clock.pass(60_000)
      rig.feishu.press(rig.feishu.cards.at(-1)!, 'accept')
      await rig.clock.settle()
    }
    expect(rig.feishu.cards.map(({ message }) => message.request.approvalId)).toEqual(['1', '2', '3', '4', '5'])
    expect(rig.feishu.cards.map(({ message }, index) => message.text.includes(commands[index]))).toEqual([true, true, true, true, true])
    expect(rig.feishu.cards.every(({ outcome }) => outcome === 'accepted')).toBe(true)
    expect(rig.chats.responses).toHaveLength(5)
    // 第五条是第 5 分钟才问的：前面几条的 10 分钟、提醒都不能算到后来的头上。
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    await rig.clock.pass(7 * 60_000 - 1)
    expect(rig.feishu.said().join()).not.toContain('自动拒绝')
  })

  it('keeps their order when several arrive in the same moment', async () => {
    const turn = rig.chats.turn()
    for (const command of ['first', 'second', 'third']) turn.askApproval({ command })
    await rig.clock.settle()
    expect(rig.feishu.cards.map(({ message }) => [message.request.approvalId, message.text.match(/first|second|third/)?.[0]])).toEqual([
      ['1', 'first'], ['2', 'second'], ['3', 'third'],
    ])
  })

  it('sends one card per request and nothing else, whoever answers', async () => {
    for (let index = 0; index < 20; index += 1) {
      const card = await ask()
      if (!card) throw new Error('没有卡片')
      if (index % 2 === 0) rig.feishu.press(card, 'accept')
      else rig.chats.turn().answeredOnComputer()
      await rig.clock.settle()
    }
    expect(rig.feishu.cards).toHaveLength(20)
    expect(rig.feishu.said()).toEqual([])
  })

  it('still answers in words when the card could not be changed', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    rig.feishu.failUpdating = true
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(lastSaid()).toBe('已同意第 1 条。')
  })
})

describe('whoever answers first', () => {
  it('turns the card into handled when the computer answered', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    rig.chats.turn().answeredOnComputer()
    await rig.clock.settle()
    expect(card.outcome).toBe('第 1 条已在电脑上处理。')
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(0)
  })

  it('treats a lost race as handled elsewhere', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    const { respondApproval } = rig.chats.port
    rig.chats.port.respondApproval = async (input) => {
      rig.chats.turn().answeredOnComputer()
      return respondApproval(input)
    }
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(0)
    expect(card.outcome).toBe('第 1 条已在电脑上处理。')
  })
})

describe('waiting too long', () => {
  it('reminds three minutes before and refuses after ten', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    await rig.clock.pass(7 * 60_000 - 1)
    expect(rig.feishu.said().join()).not.toContain('3 分钟后自动拒绝')
    await rig.clock.pass(1)
    expect(rig.feishu.said().filter((text) => text.includes('3 分钟后自动拒绝'))).toHaveLength(1)
    await rig.clock.pass(3 * 60_000)
    expect(rig.chats.responses.map(({ decision }) => decision)).toEqual(['deny'])
    expect(card.outcome).toBe('expired')
    expect(lastSaid()).toContain('已自动拒绝')
  })

  it('refuses even when nobody could be told', async () => {
    rig.feishu.failSending = true
    await ask()
    await rig.clock.pass(10 * 60_000)
    expect(rig.chats.responses.map(({ decision }) => decision)).toEqual(['deny'])
  })

  it('leaves turns started on the computer alone', async () => {
    rig.chats.turn().complete()
    await rig.clock.settle()
    await rig.chats.port.send({ lease: xiaoming, conversationId: 'conversation-1', clientRequestId: 'computer-1', text: '电脑上发的', permission: 'ask-every-write' })
    rig.chats.turn().askApproval()
    await rig.clock.pass(20 * 60_000)
    expect(rig.feishu.cards).toHaveLength(0)
    expect(rig.chats.responses).toHaveLength(0)
  })
})

describe('cards that no longer count', () => {
  it('voids them when the turn is stopped', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    await say('停止')
    expect(card.outcome).toBe('第 1 条已作废。')
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(0)
  })

  it('voids them when another phone is paired and asks again there under a new number', async () => {
    const card = await ask()
    if (!card) throw new Error('没有卡片')
    const code = take(await rig.remote.service.startPairing({ channel: 'feishu' })).channels[0].pairing?.code ?? ''
    rig.feishu.owner = 'ou_new_phone'
    rig.feishu.say(code)
    await rig.clock.settle()
    expect(card.outcome).toBe('第 1 条已作废。')
    const next = rig.feishu.cards.at(-1)
    expect(next?.message.request.approvalId).toBe('2')
    rig.feishu.press(card, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(0)
    if (next) rig.feishu.press(next, 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(1)
  })
})
