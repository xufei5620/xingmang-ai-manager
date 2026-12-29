import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRig, pairFeishu, take, xiaoming, type Rig } from './remote-control.test-support'
import type { RemoteControlState } from './state-store'

let rig: Rig
beforeEach(async () => {
  rig = createRig()
  await pairFeishu(rig)
})
afterEach(() => rig.cleanUp())

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

async function say(text: string, extra?: Parameters<Rig['feishu']['say']>[1]): Promise<void> {
  rig.feishu.say(text, extra)
  await rig.clock.settle()
}

function lastSaid(): string {
  return rig.feishu.said().at(-1) ?? ''
}

async function readState(): Promise<RemoteControlState> {
  return JSON.parse(await fs.promises.readFile(rig.stateFile, 'utf8')) as RemoteControlState
}

/** 盘上写不进去：把存放的文件夹换成一个文件。 */
async function breakDisk(): Promise<() => Promise<void>> {
  const folder = path.dirname(rig.stateFile)
  await fs.promises.rename(folder, `${folder}-aside`)
  await fs.promises.writeFile(folder, '')
  return async () => {
    await fs.promises.rm(folder)
    await fs.promises.rename(`${folder}-aside`, folder)
  }
}

describe('sending a message from the phone', () => {
  it('hands it to the shared conversation service with ask-every-write and returns only the answer', async () => {
    await say('帮我整理会议记录')
    expect(rig.chats.opened).toEqual([expect.objectContaining({ providerId: 'codex', projectPath: null, permission: 'ask-every-write', title: '帮我整理会议记录' })])
    expect(rig.chats.sends).toEqual([expect.objectContaining({ text: '帮我整理会议记录', permission: 'ask-every-write', lease: xiaoming })])
    expect(lastSaid()).toBe('已收到，Codex 开始处理。')
    rig.chats.turn().text()
    rig.chats.turn().complete('已整理好，见 C:\\Users\\sample\\notes\\会议.md')
    await rig.clock.settle()
    expect(lastSaid()).toBe('已整理好，见 会议.md')
  })

  it('goes on in the same conversation', async () => {
    await say('第一句')
    rig.chats.turn().complete()
    await say('第二句')
    expect(rig.chats.opened).toHaveLength(1)
    expect(rig.chats.sends.map(({ conversationId }) => conversationId)).toEqual(['conversation-1', 'conversation-1'])
  })

  it('does one turn when the platform delivers the same message twice', async () => {
    await say('只做一次', { messageId: 'same' })
    await say('只做一次', { messageId: 'same' })
    rig.chats.turn().complete()
    await say('只做一次', { messageId: 'same' })
    expect(rig.chats.sends).toHaveLength(1)
    expect(rig.chats.turns).toHaveLength(1)
  })

  it('still does one turn when the message comes again after a restart', async () => {
    await say('只做一次', { messageId: 'same' })
    rig.chats.turn().complete()
    await rig.clock.settle()
    await rig.remote.dispose()
    // 渠道自己记的最近消息也没了，只剩发送编号。
    const settings = JSON.parse(await fs.promises.readFile(rig.settingsFile, 'utf8')) as { channels: { feishu: { recentMessageIds: string[] } } }
    settings.channels.feishu.recentMessageIds = []
    await fs.promises.writeFile(rig.settingsFile, JSON.stringify(settings))
    const again = rig.reopen()
    await again.remote.follow(xiaoming)
    take(await again.remote.service.setEnabled({ channel: 'feishu', enabled: true }))
    await again.clock.settle()
    again.feishu.say('只做一次', { messageId: 'same' })
    await again.clock.settle()
    expect(rig.chats.sends).toHaveLength(1)
    again.feishu.say('另一件事', { messageId: 'next' })
    await again.clock.settle()
    expect(rig.chats.sends).toHaveLength(2)
    expect(rig.chats.resumed).toEqual(['conversation-1'])
    await again.remote.dispose()
  })

  it('writes the request number to disk before sending', async () => {
    const seen: string[] = []
    const { send } = rig.chats.port
    rig.chats.port.send = async (input) => {
      const { sends } = (await readState()).accounts['xm:7']
      seen.push(...sends.map(({ number, outcome }) => `${outcome}:${number === input.clientRequestId}`))
      return send(input)
    }
    await say('记下再发')
    expect(seen).toEqual(['sending:true'])
    expect((await readState()).accounts['xm:7'].sends).toEqual([expect.objectContaining({ outcome: 'accepted', conversationId: 'conversation-1' })])
  })

  it('does not store what was said', async () => {
    await say('标题之外的内容'.padEnd(80, '很长'))
    const text = await fs.promises.readFile(rig.stateFile, 'utf8')
    expect(text).not.toContain('很长'.repeat(20))
  })

  it('does not send when the disk cannot be written', async () => {
    const repair = await breakDisk()
    await say('写不进去')
    expect(rig.chats.sends).toHaveLength(0)
    expect(lastSaid()).toContain('没有发送')
    await repair()
    await say('写不进去')
    expect(rig.chats.sends).toHaveLength(1)
  })

  it('refuses a second message while answering instead of queueing it', async () => {
    await say('第一件')
    await say('第二件')
    expect(lastSaid()).toBe('正在回答，请稍后再发。如需中断，请发送「停止」。')
    rig.chats.turn().complete()
    await rig.clock.settle()
    expect(rig.chats.sends).toHaveLength(1)
  })

  it('says so when the computer is using the conversation', async () => {
    rig.chats.nextSend = { outcome: 'not-sent', code: 'TURN_ALREADY_RUNNING' }
    await say('做事')
    expect(lastSaid()).toContain('电脑上正在进行这个对话')
  })

  it('tries once more when the account has only just settled', async () => {
    rig.chats.refusals = 1
    await say('刚登录就发')
    await rig.clock.pass(600)
    expect(rig.chats.turns).toHaveLength(1)
    expect(lastSaid()).toContain('已收到')
  })

  it('hides keys in the title and in the answer', async () => {
    await say('用 sk-abcdefghijklmnopqrstuvwxyz123456 试')
    expect(rig.chats.opened[0].title).not.toContain('abcdefghijklmnop')
    rig.chats.turn().complete('密钥 sk-abcdefghijklmnopqrstuvwxyz123456 可用')
    await rig.clock.settle()
    expect(lastSaid()).not.toContain('abcdefghijklmnop')
  })

  it('logs neither text nor people', async () => {
    await say('只有我们知道的一句话')
    rig.chats.turn().complete('只有我们知道的回答')
    await rig.clock.settle()
    const logs = JSON.stringify(rig.logs)
    for (const secret of ['只有我们知道', rig.feishu.owner, '林晓']) expect(logs).not.toContain(secret)
  })
})

describe('messages that are not acted on', () => {
  it('ignores groups and other people without a word', async () => {
    await say('在群里说', { direct: false })
    await say('帮我删文件', { from: 'ou_stranger' })
    await say('状态', { from: 'ou_stranger' })
    expect(rig.chats.sends).toHaveLength(0)
    expect(rig.feishu.texts).toHaveLength(0)
  })

  it('answers but does not run a message older than ten minutes', async () => {
    await rig.clock.pass(30 * 60_000)
    await say('旧消息', { sentAt: rig.clock.now() - 11 * 60_000 })
    expect(rig.chats.sends).toHaveLength(0)
    expect(lastSaid()).toContain('未执行')
  })

  it('answers but does not run a message sent before turning on', async () => {
    await say('开之前发的', { sentAt: rig.clock.now() - 5 * 60_000 })
    expect(rig.chats.sends).toHaveLength(0)
    expect(lastSaid()).toContain('遥控开启以前')
  })

  it('does not catch up on what was missed while asleep', async () => {
    await rig.clock.pass(30 * 60_000)
    const missedAt = rig.clock.now() - 3 * 60_000
    rig.remote.woke()
    await say('睡着时发的', { sentAt: missedAt })
    expect(rig.chats.sends).toHaveLength(0)
    await say('醒来以后发的', { sentAt: rig.clock.now() + 1000 })
    expect(rig.chats.sends).toHaveLength(1)
  })
})

describe('when it is unclear whether a message arrived', () => {
  it('says so and never sends again by itself', async () => {
    rig.chats.nextSend = { outcome: 'unknown', code: 'NETWORK_ERROR' }
    await say('做一件事')
    expect(lastSaid()).toContain('不确定是否已送达')
    expect(lastSaid()).toContain('可能已扣费')
    await rig.clock.pass(30 * 60_000)
    expect(rig.chats.sends).toHaveLength(1)
    expect((await readState()).accounts['xm:7'].sends[0].outcome).toBe('unknown')
  })

  it('asks again with the same number, so what arrived is not done twice', async () => {
    // 其实已经收到、也做完了，只是电脑上没等到回应，这一轮的消息也一条都没来。
    const { send } = rig.chats.port
    rig.chats.port.send = async (input) => {
      rig.chats.port.send = send
      const events = rig.chats.mute()
      await send(input)
      rig.chats.turn().complete('早就做好了')
      events.resume()
      return { outcome: 'unknown', error: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } }
    }
    await say('做一件事')
    expect(lastSaid()).toContain('不确定是否已送达')
    await say('重试')
    expect(rig.chats.turns).toHaveLength(1)
    expect(lastSaid()).toBe('早就做好了')
  })

  it('takes the turn back when it turns out to be running after all', async () => {
    rig.chats.nextSend = { outcome: 'unknown', code: 'NETWORK_ERROR', arrives: true }
    await say('做一件事')
    expect(lastSaid()).toBe('已收到，Codex 开始处理。')
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    expect(rig.feishu.cards).toHaveLength(1)
    rig.feishu.press(rig.feishu.cards[0], 'accept')
    await rig.clock.settle()
    rig.chats.turn().complete('做好了')
    await rig.clock.settle()
    expect(lastSaid()).toBe('做好了')
    expect((await readState()).accounts['xm:7'].sends[0].outcome).toBe('accepted')
  })

  it('really sends it when it never arrived', async () => {
    rig.chats.nextSend = { outcome: 'unknown', code: 'NETWORK_ERROR' }
    await say('做一件事')
    await say('重试')
    expect(rig.chats.sends.map(({ clientRequestId }) => clientRequestId)).toEqual([rig.chats.sends[0].clientRequestId, rig.chats.sends[0].clientRequestId])
    expect(rig.chats.turns).toHaveLength(1)
    rig.chats.turn().complete('做好了')
    await rig.clock.settle()
    expect(lastSaid()).toBe('做好了')
  })

  it('stops waiting after three minutes and says it is unclear', async () => {
    rig.chats.port.send = () => new Promise(() => undefined)
    await say('做一件事')
    await rig.clock.pass(2 * 60_000)
    expect(rig.feishu.said()).toHaveLength(0)
    await rig.clock.pass(60_000)
    expect(lastSaid()).toContain('不确定是否已送达')
    expect((await readState()).accounts['xm:7'].sends[0].outcome).toBe('unknown')
    await say('再说一句')
    expect(lastSaid()).not.toContain('正在回答')
  })

  it('takes over a turn that starts after it had stopped waiting, whatever was said in between', async () => {
    const { send } = rig.chats.port
    let arrive: () => void = () => undefined
    rig.chats.port.send = async (input) => {
      await new Promise<void>((resolve) => { arrive = resolve })
      return send(input)
    }
    await say('做一件事')
    await rig.clock.pass(3 * 60_000)
    rig.chats.port.send = send
    rig.chats.nextSend = { outcome: 'not-sent', code: 'TURN_ALREADY_RUNNING' }
    await say('再说一句')
    expect(lastSaid()).toContain('电脑上正在进行这个对话')
    rig.chats.nextSend = null
    arrive()
    await rig.clock.settle()
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    expect(rig.feishu.cards).toHaveLength(1)
    await say('停止')
    expect(lastSaid()).toBe('已停止。')
  })

  it.each(['listProviders', 'open'] as const)('does not wait forever for %s, and has sent nothing', async (step) => {
    rig.chats.port[step] = () => new Promise<never>(() => undefined)
    await say('做一件事')
    await rig.clock.pass(60_000)
    expect(lastSaid()).toBe('没有发送：电脑上的 AI 暂时没有回应，请稍后重试。')
    expect(rig.chats.sends).toHaveLength(0)
  })

  it.each(['fail', 'stop'] as const)('lets go when asking again finds a turn that had already ended with %s', async (ending) => {
    const { send } = rig.chats.port
    rig.chats.port.send = async (input) => {
      rig.chats.port.send = send
      const events = rig.chats.mute()
      await send(input)
      rig.chats.turn()[ending]()
      events.resume()
      return { outcome: 'unknown', error: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } }
    }
    await say('做一件事')
    await say('重试')
    expect(rig.chats.turns).toHaveLength(1)
    expect(lastSaid()).toContain('可能没有完成')
    await say('重试')
    expect(lastSaid()).toContain('从头再做一遍')
    await say('确认重试')
    expect(rig.chats.turns).toHaveLength(2)
  })

  it('goes on waiting when asking again finds the turn still running', async () => {
    rig.chats.nextSend = { outcome: 'unknown', code: 'NETWORK_ERROR', arrives: true }
    const events = rig.chats.mute()
    await say('做一件事')
    await say('重试')
    expect(lastSaid()).toBe('已收到，Codex 开始处理。')
    // 之后它停了，可是停的那一下没有传到。
    rig.chats.turn().stop()
    events.resume()
    await rig.clock.pass(5 * 60_000)
    expect(lastSaid()).toContain('可能没有完成')
  })

  it('treats a thrown error as unclear', async () => {
    rig.chats.port.send = async () => { throw new Error('socket hang up') }
    await say('做一件事')
    expect(lastSaid()).toContain('不确定是否已送达')
    expect(rig.feishu.said().join()).not.toContain('socket')
  })
})

describe('a task that ends without being asked to', () => {
  it('says so when the AI on the computer may still be going', async () => {
    await say('做一件事')
    rig.chats.turn().stop('tool-exited', true, false)
    await rig.clock.settle()
    expect(lastSaid()).toContain('可能还没有完全停下')
    await say('再做一件事')
    rig.chats.turn().stop('tool-exited', true)
    await rig.clock.settle()
    expect(lastSaid()).not.toContain('可能还没有完全停下')
  })
})

describe('retrying', () => {
  it('sends right away under a new number when nothing had been done', async () => {
    await say('做一件事')
    rig.chats.turn().fail()
    await say('重试')
    expect(rig.chats.sends).toHaveLength(2)
    expect(rig.chats.sends[1]).toMatchObject({ text: '做一件事', conversationId: 'conversation-1' })
    expect(rig.chats.sends[1].clientRequestId).not.toBe(rig.chats.sends[0].clientRequestId)
  })

  it('explains first and waits for 确认重试 when something had been done', async () => {
    await say('做一件事')
    rig.chats.turn().fail('PROVIDER_RESPONSE_FAILED', '出错了', true)
    await say('重试')
    expect(rig.chats.sends).toHaveLength(1)
    expect(lastSaid()).toContain('从头再做一遍')
    await say('确认重试')
    expect(rig.chats.sends).toHaveLength(2)
  })

  it('does not take 确认重试 out of nowhere or too late', async () => {
    await say('确认重试')
    expect(lastSaid()).toContain('没有等待确认的重试')
    await say('做一件事')
    rig.chats.turn().complete()
    await say('重试')
    await rig.clock.pass(10 * 60_000)
    await say('确认重试')
    expect(rig.chats.sends).toHaveLength(1)
  })

  it('has nothing to retry at first', async () => {
    await say('重试')
    expect(lastSaid()).toBe('没有可以重试的消息，请重新发送。')
  })
})

describe('turning off a phone channel from the computer', () => {
  it('keeps the task and its approval card live until that task is confirmed', async () => {
    const { service } = rig.remote
    const changes: Array<string | undefined> = []
    service.subscribe((event) => {
      if (event.type === 'snapshot-changed') changes.push(event.snapshot.channels[0].activeTaskId)
    })
    await say('正在做的事')
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    const card = rig.feishu.cards[0]
    const off = { channel: 'feishu', enabled: false } as const
    expect(await service.setEnabled(off)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(rig.chats.stops).toHaveLength(0)
    expect(rig.remote.runningCount()).toBe(1)
    expect(card.outcome).toBeNull()
    const channel = take(await service.getSnapshot()).channels[0]
    expect(channel.state).toBe('connected')
    expect(channel.activeTaskId).toEqual(expect.any(String))
    expect(changes.at(-1)).toBe(channel.activeTaskId)
    const result = take(await service.setEnabled({ ...off, confirmedTaskId: channel.activeTaskId }))
    expect(result.channels[0]).toMatchObject({ state: 'off', boundPerson: { idTail: '7f3a' } })
    expect(changes.at(-1)).toBeUndefined()
    expect(rig.chats.stops).toEqual(['conversation-1'])
    expect(card.outcome).toBe('第 1 条已作废。')
  })

  it('switches off an idle channel without interrupting the other phone', async () => {
    await rig.host.login?.saveCredential('{"token":"sample-weixin-token"}', 'wx_sample', rig.weixin.owner)
    await rig.clock.settle()
    rig.weixin.say('从微信发起')
    await rig.clock.settle()
    const { service } = rig.remote
    const { channels } = take(await service.setEnabled({ channel: 'feishu', enabled: false }))
    expect(channels[0].state).toBe('off')
    expect(channels[0].activeTaskId).toBeUndefined()
    expect(channels[1].activeTaskId).toEqual(expect.any(String))
    expect(rig.chats.stops).toHaveLength(0)
    expect(rig.remote.runningCount()).toBe(1)
  })

  it('rejects an old confirmation if a different task has already started', async () => {
    const { service } = rig.remote
    await say('第一件事')
    const confirmedTaskId = take(await service.getSnapshot()).channels[0].activeTaskId
    rig.chats.turn().complete()
    await say('第二件事')
    expect(await service.setEnabled({ channel: 'feishu', enabled: false, confirmedTaskId })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(take(await service.getSnapshot()).channels[0].activeTaskId).not.toBe(confirmedTaskId)
    expect(rig.chats.stops).toHaveLength(0)
    expect(rig.remote.runningCount()).toBe(1)
  })
})

describe('stopping', () => {
  it('stops the turn it started', async () => {
    await say('做很久')
    await say('停止')
    expect(rig.chats.stops).toEqual(['conversation-1'])
    expect(lastSaid()).toBe('已停止。')
    await say('停止')
    expect(lastSaid()).toBe('当前没有手机上发起的任务。')
  })

  /** 发送先压着，`release` 以后才真的交出去；`result` 是交回给手机遥控的那句。 */
  function holdSending(result?: { readonly outcome: 'unknown' | 'not-sent' }) {
    const { send } = rig.chats.port
    let release: () => void = () => undefined
    rig.chats.port.send = async (input) => {
      await new Promise<void>((resolve) => { release = resolve })
      if (!result) return send(input)
      return { outcome: result.outcome, error: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } }
    }
    return {
      release: async () => {
        release()
        await rig.clock.settle()
      },
    }
  }
  const sent = { lease: xiaoming, conversationId: 'conversation-1', clientRequestId: '', text: '做很久', permission: 'ask-every-write' } as const

  it('stops a turn that was still being handed over, and says so only then', async () => {
    const sending = holdSending()
    await say('做很久')
    await say('停止')
    expect(lastSaid()).toBe('正在停止，停下后会告诉您。')
    await say('停止')
    expect(rig.feishu.said()).not.toContain('已停止。')
    await sending.release()
    expect(rig.chats.turns).toHaveLength(1)
    expect(lastSaid()).toBe('已停止。')
    expect(rig.feishu.said()).not.toContain('已收到，Codex 开始处理。')
    await say('下一件')
    await sending.release()
    expect(rig.chats.turns).toHaveLength(2)
  })

  it('says it was never sent when stopping came first', async () => {
    const sending = holdSending({ outcome: 'not-sent' })
    await say('做很久')
    await say('停止')
    await sending.release()
    expect(lastSaid()).toBe('已停止，这条消息没有发出去。')
  })

  it('does not call it stopped when the tool was not proven closed after the message was taken', async () => {
    const sending = holdSending()
    await say('做很久')
    await say('停止')
    rig.chats.stopping = 'left-open'
    await sending.release()
    expect(lastSaid()).toContain('没有确认停下')
    expect(rig.feishu.said()).not.toContain('已停止。')
    rig.chats.stopping = 'closed'
    await say('停止')
    expect(lastSaid()).toBe('已停止。')
    await say('停止')
    expect(lastSaid()).toBe('当前没有手机上发起的任务。')
  })

  it('can be asked to stop again when the answer to the first try came before any event', async () => {
    await say('做很久')
    const { stop } = rig.chats.port
    rig.chats.port.stop = async () => ({ ok: true, data: { stoppedTurnId: null, toolClosed: false } })
    await say('停止')
    expect(lastSaid()).toContain('没有确认停下')
    rig.chats.port.stop = stop
    await say('停止')
    expect(lastSaid()).toBe('已停止。')
  })

  it('stops a turn again that turns up after stopping an unclear one', async () => {
    const { send } = rig.chats.port
    let number = ''
    let release: () => void = () => undefined
    rig.chats.port.send = async ({ clientRequestId }) => {
      number = clientRequestId
      await new Promise<void>((resolve) => { release = resolve })
      return { outcome: 'unknown', error: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } }
    }
    await say('做很久')
    await say('停止')
    release()
    await rig.clock.settle()
    expect(lastSaid()).toContain('不确定这条消息是否已送达')
    expect(rig.feishu.said()).not.toContain('已停止。')
    const before = rig.chats.stops.length
    await send({ ...sent, clientRequestId: number })
    await rig.clock.settle()
    expect(rig.chats.stops.length).toBeGreaterThan(before)
    expect(lastSaid()).toBe('已停止。')
    await say('下一件')
    expect(lastSaid()).not.toContain('正在回答')
  })

  it('goes on managing a turn it could not stop: asks again, stops again, and keeps the hour', async () => {
    await say('做很久')
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    rig.chats.stopping = 'refused'
    await say('停止')
    expect(lastSaid()).toContain('没有确认停下')
    expect(rig.feishu.cards).toHaveLength(2)
    expect(rig.feishu.cards[0].outcome).toBe('第 1 条已作废。')
    rig.feishu.press(rig.feishu.cards[1], 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(1)
    await say('别的事')
    expect(lastSaid()).toContain('正在回答')
    const before = rig.chats.stops.length
    await rig.clock.pass(60 * 60_000)
    expect(rig.chats.stops.length).toBeGreaterThan(before)
    rig.chats.stopping = 'closed'
    await rig.clock.pass(5 * 60_000)
    expect(lastSaid()).toContain('已经做了 1 小时')
    await say('继续')
    expect(rig.chats.sends).toHaveLength(2)
  })

  it('does not wait forever for a stop that never answers', async () => {
    await say('做很久')
    rig.chats.stopping = 'silent'
    await say('停止')
    await say('停止')
    expect(lastSaid()).toBe('正在停止，停下后会告诉您。')
    await rig.clock.pass(30_000)
    expect(lastSaid()).toContain('没有确认停下')
    rig.chats.turn().stop()
    await rig.clock.settle()
    expect(lastSaid()).toBe('已停止。')
  })

  it('asks the question again when the turn could not be stopped', async () => {
    await say('做很久')
    rig.chats.stopping = 'refused'
    const stopped = say('停止')
    rig.chats.turn().ask([{ id: 'q', question: '用哪个颜色？', multiSelect: false, options: [{ label: '红' }, { label: '蓝' }] }])
    await stopped
    expect(rig.feishu.said().some((text) => text.includes('用哪个颜色'))).toBe(true)
    await say('2')
    expect(rig.chats.answers).toEqual([{ answers: { q: ['蓝'] } }])
  })

  it('gives the answer instead of calling it stopped when it had just finished', async () => {
    await say('做很久')
    rig.chats.port.stop = async () => {
      rig.chats.turn().complete('刚好做完')
      return { ok: true, data: { stoppedTurnId: null, toolClosed: true } }
    }
    await say('停止')
    expect(lastSaid()).toBe('刚好做完')
  })

  it('stops an unclear message that starts after the phone was switched off', async () => {
    rig.chats.nextSend = { outcome: 'unknown', code: 'NETWORK_ERROR' }
    await say('做很久')
    const { clientRequestId } = rig.chats.sends[0]
    await say('关闭遥控')
    await rig.clock.pass(2000)
    const before = rig.chats.stops.length
    await rig.chats.port.send({ ...sent, clientRequestId })
    await rig.clock.settle()
    expect(rig.chats.stops.length).toBeGreaterThan(before)
    expect(rig.remote.runningCount()).toBe(0)
  })
})

describe('limits', () => {
  it('queues from the thirteenth message within a minute', async () => {
    for (let index = 0; index < 12; index += 1) {
      await say(`第 ${index + 1} 件`)
      rig.chats.turn().complete()
      await rig.clock.settle()
    }
    expect(rig.chats.sends).toHaveLength(12)
    await say('第 13 件')
    expect(rig.chats.sends).toHaveLength(12)
    expect(lastSaid()).toContain('正在排队')
    await say('状态')
    expect(lastSaid()).toContain('正在排队')
    await rig.clock.pass(61_000)
    expect(rig.chats.sends).toHaveLength(13)
  })

  it('cancels a queued message without sending it', async () => {
    for (let index = 0; index < 12; index += 1) {
      await say(`第 ${index + 1} 件`)
      rig.chats.turn().complete()
      await rig.clock.settle()
    }
    await say('第 13 件')
    await say('停止')
    expect(lastSaid()).toContain('这条消息没有发出去')
    await rig.clock.pass(120_000)
    expect(rig.chats.sends).toHaveLength(12)
  })

  it('pauses after three failures in a row until 继续', async () => {
    for (let index = 0; index < 3; index += 1) {
      await say(`第 ${index + 1} 件`)
      rig.chats.turn().fail()
      await rig.clock.settle()
    }
    expect(lastSaid()).toContain('连续 3 次没有完成')
    await say('第 4 件')
    expect(rig.chats.sends).toHaveLength(3)
    await say('继续')
    await say('第 4 件')
    expect(rig.chats.sends).toHaveLength(4)
  })

  it('counts failures in a row only', async () => {
    for (const outcome of ['fail', 'fail', 'complete', 'fail'] as const) {
      await say(`做事 ${outcome}`)
      rig.chats.turn()[outcome]()
      await rig.clock.settle()
    }
    await say('再来')
    expect(rig.chats.sends).toHaveLength(5)
  })

  it('stops after one hour and goes on with 继续', async () => {
    await say('做很久')
    await rig.clock.pass(60 * 60_000)
    expect(rig.chats.stops).toEqual(['conversation-1'])
    expect(lastSaid()).toContain('已经做了 1 小时')
    await say('别的事')
    expect(rig.chats.sends).toHaveLength(1)
    await say('继续')
    expect(rig.chats.sends).toHaveLength(2)
    expect(rig.chats.sends[1]).toMatchObject({ conversationId: 'conversation-1', text: '请继续完成刚才的任务。' })
  })

  it('treats 继续 as a message when nothing is paused', async () => {
    await say('继续')
    expect(rig.chats.sends).toEqual([expect.objectContaining({ text: '继续' })])
  })

  it('repeats what the site says about the balance, without a payment link', async () => {
    rig.chats.nextSend = { outcome: 'not-sent', code: 'INSUFFICIENT_BALANCE', message: '余额不足，请访问 https://example.com/pay 充值' }
    await say('做事')
    expect(lastSaid()).toContain('余额不足')
    expect(lastSaid()).toContain('请在电脑上的星芒中充值')
    expect(lastSaid()).not.toContain('example.com')
  })
})

describe('conversations', () => {
  it('lists and switches without revealing where the project is', async () => {
    await say('第一个对话')
    rig.chats.turn().complete()
    await rig.clock.pass(60_000)
    await say('新对话 Claude')
    expect(lastSaid()).toContain('Claude')
    await say('第二个对话')
    expect(rig.chats.opened[1]).toMatchObject({ providerId: 'claude' })
    expect(lastSaid()).toBe('已收到，Claude 开始处理。')
    rig.chats.turn().complete()
    await say('对话')
    expect(lastSaid()).toMatch(/1\. 第二个对话（Claude.*当前）\n2\. 第一个对话（Codex/)
    await say('对话 2')
    expect(lastSaid()).toContain('已切换到「第一个对话」')
    await say('接着说')
    expect(rig.chats.sends.at(-1)?.conversationId).toBe('conversation-1')
    await say('对话 9')
    expect(lastSaid()).toContain('正在回答')
  })

  it('does not switch to an AI that cannot be used', async () => {
    await say('新对话 DeepSeek')
    expect(lastSaid()).toContain('DeepSeek 现在用不了')
    await say('照旧')
    expect(rig.chats.opened[0].providerId).toBe('codex')
  })

  it('never picks a folder from the text', async () => {
    await say('新对话 D:\\work\\secret')
    expect(rig.chats.opened).toEqual([expect.objectContaining({ projectPath: null })])
    expect(rig.chats.sends).toEqual([expect.objectContaining({ text: '新对话 D:\\work\\secret' })])
  })

  it('starts over when the conversation is gone', async () => {
    await say('第一句')
    rig.chats.turn().complete()
    await rig.clock.settle()
    rig.chats.nextSend = { outcome: 'not-sent', code: 'CONVERSATION_NOT_FOUND' }
    await say('第二句')
    expect(lastSaid()).toContain('原来的对话打不开了')
    await say('第二句')
    expect(rig.chats.opened).toHaveLength(2)
  })

  it('reports the status', async () => {
    await say('状态')
    expect(lastSaid()).toBe('当前对话：新对话\n状态：空闲')
    await say('做一件事')
    await rig.clock.pass(3 * 60_000)
    await say('状态')
    expect(lastSaid()).toContain('当前对话：做一件事（Codex）')
    expect(lastSaid()).toContain('正在处理')
  })

  it('explains the commands', async () => {
    await say('帮助')
    for (const word of ['状态', '停止', '对话 2', '新对话 Claude', '同意 3', '拒绝 3', '重试', '关闭遥控']) expect(lastSaid()).toContain(word)
  })
})

describe('pictures', () => {
  const image = (refs: string[], text?: string, messageId = `p${Math.random()}`) => rig.feishu.receive({
    kind: 'image', images: refs, direct: true, messageId, peer: { channel: 'feishu', userId: rig.feishu.owner }, ...(text ? { text } : {}),
  })

  it('sends the bytes along with the words', async () => {
    rig.feishu.images.set('a', { ok: true, bytes: Buffer.from(png) })
    image(['a'], '看看这张图')
    await rig.clock.settle()
    expect(rig.chats.sends[0]).toMatchObject({ text: '看看这张图', images: [{ bytes: expect.anything() }] })
    expect(lastSaid()).toContain('含 1 张图片')
  })

  it('waits for words when only a picture came', async () => {
    rig.feishu.images.set('a', { ok: true, bytes: Buffer.from(png) })
    image(['a'])
    await rig.clock.settle()
    expect(rig.chats.sends).toHaveLength(0)
    expect(lastSaid()).toContain('请再发一句话')
    await say('做成表格')
    expect(rig.chats.sends[0].images).toHaveLength(1)
  })

  it.each([
    ['cannot be fetched', { ok: false as const, reason: 'failed' as const }, '图片没有取到'],
    ['is too large', { ok: false as const, reason: 'too-large' as const }, '不能超过 2 MB'],
    ['is not a picture', { ok: true as const, bytes: Buffer.from('<html>') }, '只支持 PNG'],
  ])('sends nothing when a picture %s', async (_name, result, message) => {
    rig.feishu.images.set('a', result)
    image(['a'], '看图')
    await rig.clock.settle()
    expect(rig.chats.sends).toHaveLength(0)
    expect(lastSaid()).toContain(message)
  })
})

describe('questions from the AI', () => {
  it('asks one at a time and hands back the choices', async () => {
    await say('做一件事')
    rig.chats.turn().ask([
      { id: 'q1', question: '用哪种格式？', multiSelect: false, options: [{ label: '表格' }, { label: '文档' }] },
      { id: 'q2', question: '标题写什么？', multiSelect: false, options: [], allowFreeText: true },
    ])
    await rig.clock.settle()
    expect(lastSaid()).toContain('1. 表格')
    await say('5')
    expect(lastSaid()).toBe('请回复选项前的数字。')
    await say('2')
    expect(lastSaid()).toContain('标题写什么')
    await say('本周小结')
    expect(rig.chats.answers).toEqual([{ answers: { q1: ['文档'] }, freeTextAnswers: { q2: '本周小结' } }])
    expect(rig.chats.sends).toHaveLength(1)
  })

  it('never asks for a password on the phone', async () => {
    await say('做一件事')
    rig.chats.turn().ask([{ id: 'q', question: '请输入密码', multiSelect: false, options: [], allowFreeText: true, secretInput: true }])
    await rig.clock.settle()
    expect(lastSaid()).toBe('AI 有一个问题需要在电脑上回答，请到电脑上查看。')
    await say('hunter2')
    expect(rig.chats.answers).toHaveLength(0)
    expect(lastSaid()).toContain('正在回答')
  })
})

describe('progress', () => {
  it('uses the card for Codex and plain words for the others', async () => {
    await say('做很久')
    await rig.clock.pass(5 * 60_000)
    expect(rig.feishu.progress).toEqual([{ handle: 'om_progress_1', card: expect.objectContaining({ state: 'running', steps: [], stopNonce: expect.any(String) }) }])
    const nonce = rig.feishu.progress[0].card.stopNonce ?? null
    rig.feishu.receive({ kind: 'stop', nonce: 'forged', direct: true, peer: { channel: 'feishu', userId: rig.feishu.owner } })
    await rig.clock.settle()
    expect(rig.chats.stops).toHaveLength(0)
    rig.feishu.receive({ kind: 'stop', nonce, direct: true, peer: { channel: 'feishu', userId: rig.feishu.owner } })
    await rig.clock.settle()
    expect(rig.chats.stops).toHaveLength(1)
    expect(rig.feishu.progress[0].card.state).toBe('stopped')
    await say('新对话 Claude')
    await say('做很久')
    await rig.clock.pass(5 * 60_000)
    expect(rig.feishu.progress).toHaveLength(1)
    expect(lastSaid()).toContain('仍在处理')
  })
})

describe('settings that change what the phone does', () => {
  it('only watches when 仅允许查看 is on', async () => {
    await say('先开始一件')
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    take(await rig.remote.service.updatePreferences({ viewOnly: true }))
    rig.feishu.press(rig.feishu.cards[0], 'accept')
    await rig.clock.settle()
    expect(rig.chats.responses).toHaveLength(0)
    expect(lastSaid()).toContain('只能拒绝')
    rig.feishu.press(rig.feishu.cards[0], 'decline')
    await rig.clock.settle()
    expect(rig.chats.responses).toEqual([expect.objectContaining({ decision: 'deny' })])
    await say('状态')
    expect(lastSaid()).toContain('仅允许查看：已打开')
    await say('停止')
    expect(rig.chats.stops).toHaveLength(1)
    for (const text of ['再来一件', '重试', '新对话', '对话 1', '继续']) {
      await say(text)
      expect(lastSaid()).toContain('仅允许查看')
    }
    expect(rig.chats.sends).toHaveLength(1)
  })

  it('keeps the finished answer until asked when 完成后通知 is off', async () => {
    take(await rig.remote.service.updatePreferences({ notifyOnComplete: false }))
    await say('做一件事')
    rig.chats.turn().complete('这是回答')
    await rig.clock.settle()
    expect(rig.feishu.said().join()).not.toContain('这是回答')
    await say('状态')
    expect(lastSaid()).toContain('这是回答')
  })

  it('does not push approvals when 需要确认时通知 is off, and shows them on 状态', async () => {
    take(await rig.remote.service.updatePreferences({ notifyOnRequest: false }))
    await say('做一件事')
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    expect(rig.feishu.cards).toHaveLength(0)
    await say('状态')
    expect(rig.feishu.cards).toHaveLength(1)
  })
})
