import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteControlEvent } from '../ui-bridge/core/remote-control-contract'
import { createRig, other, pairFeishu, take, xiaoming, type Rig } from './remote-control.test-support'
import { createRemoteSystemLock } from './system-lock'

let rig: Rig
beforeEach(() => { rig = createRig() })
afterEach(() => rig.cleanUp())

async function channel(target = rig) {
  return take(await target.remote.service.getSnapshot()).channels[0]
}

async function say(text: string): Promise<void> {
  rig.feishu.say(text)
  await rig.clock.settle()
}

describe('changing account', () => {
  it('stops receiving, voids the cards, then stops the conversation', async () => {
    await pairFeishu(rig)
    await say('做一件事')
    rig.chats.turn().askApproval()
    await rig.clock.settle()
    const [card] = rig.feishu.cards
    const { stop } = rig.chats.port
    const order: string[] = []
    rig.chats.port.stop = async (input) => {
      rig.feishu.press(card, 'accept')
      await rig.clock.settle()
      order.push(`stop:${rig.remote.hasOpenChannel()}:${rig.chats.responses.length}`)
      return stop(input)
    }
    await rig.remote.leave()
    await rig.clock.settle()
    expect(order).toEqual(['stop:false:0'])
    expect(card.outcome).toBe('第 1 条已作废。')
    expect(rig.feishu.said().at(-1)).toContain('账号已退出或切换')
    expect(rig.feishu.isRunning()).toBe(false)
    expect(rig.chats.listenerCount()).toBe(0)
  })

  it('does not let the next account use, see or switch on the other one’s phone', async () => {
    await pairFeishu(rig)
    await rig.remote.leave()
    rig.chats.changeLease(other)
    await rig.remote.follow(other)
    await rig.clock.settle()
    const seen = await channel()
    expect(seen).toMatchObject({ state: 'not-connected', boundPerson: null })
    expect(seen.customerMessage).toContain('另一个账号')
    expect(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: true })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await rig.remote.service.disconnect({ channel: 'feishu' })).toMatchObject({ ok: false })
    expect(rig.feishu.starts).toBe(1)
  })

  it('drops the previous person when the next account connects the same app', async () => {
    await pairFeishu(rig)
    await rig.remote.leave()
    rig.chats.changeLease(other)
    await rig.remote.follow(other)
    take(await rig.remote.service.connectFeishuManually({ appId: 'cli_sample1234', appSecret: 'SampleSecret123456' }))
    await rig.clock.settle()
    expect(await channel()).toMatchObject({ state: 'pairing', boundPerson: null })
    rig.feishu.say('帮我做事')
    await rig.clock.settle()
    expect(rig.chats.sends).toHaveLength(0)
    await rig.remote.leave()
    rig.chats.changeLease({ ...xiaoming, sessionRevision: 3 })
    await rig.remote.follow({ ...xiaoming, sessionRevision: 3 })
    expect((await channel()).state).toBe('not-connected')
  })

  it('keeps each account’s settings and conversations apart', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.updatePreferences({ viewOnly: true, autoStart: true }))
    await rig.remote.leave()
    rig.chats.changeLease(other)
    await rig.remote.follow(other)
    expect(take(await rig.remote.service.getSnapshot()).preferences).toEqual({ notifyOnRequest: true, notifyOnComplete: true, viewOnly: false, autoStart: false })
  })

  it('refuses an action that was started under the previous account', async () => {
    await pairFeishu(rig)
    const pending = rig.remote.service.updatePreferences({ viewOnly: true })
    await rig.remote.leave()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('writes and announces nothing when the account changes while Feishu is being asked', async () => {
    await rig.remote.follow(xiaoming)
    let answer: () => void = () => undefined
    const slow = createRig({ directory: rig.directory, clock: rig.clock, chats: rig.chats }, { verifyFeishuCredential: () => new Promise((resolve) => { answer = resolve }) })
    await slow.remote.follow(xiaoming)
    const connecting = slow.remote.service.connectFeishuManually({ appId: 'cli_sample1234', appSecret: 'SampleSecret123456' })
    await slow.clock.settle()
    await slow.remote.leave()
    const events: RemoteControlEvent[] = []
    slow.remote.service.subscribe((event) => events.push(event))
    answer()
    expect((await connecting).ok).toBe(false)
    await slow.clock.settle()
    expect(events).toHaveLength(0)
    expect(slow.feishu.starts).toBe(0)
    expect(fs.existsSync(path.join(rig.directory, 'codex-remote', 'feishu.json'))).toBe(false)
    await slow.remote.dispose()
  })

  it('keeps a running task when the same person only renews the login', async () => {
    await pairFeishu(rig)
    await say('做很久')
    const renewed = { ...xiaoming, sessionRevision: 5 }
    rig.chats.changeLease(renewed)
    await rig.remote.follow(renewed)
    expect(rig.feishu.isRunning()).toBe(true)
    expect(rig.chats.stops).toHaveLength(0)
    await say('停止')
    expect(rig.chats.stops).toHaveLength(1)
    await say('再做一件')
    expect(rig.chats.sends.at(-1)?.lease).toEqual(renewed)
    expect(rig.chats.resumed).toEqual(['conversation-1'])
  })

  it('stops the task with the login of this moment, which goes up as soon as a switch begins', async () => {
    await pairFeishu(rig)
    await say('做很久')
    const now = { ...xiaoming, sessionRevision: 9 }
    rig.chats.changeLease(now)
    rig.remote.renew(now)
    rig.remote.renew(other)
    rig.remote.renew(null)
    await rig.remote.leave()
    expect(rig.chats.stops).toEqual(['conversation-1'])
  })

  it('opens again after a switch that did not go through', async () => {
    await pairFeishu(rig)
    await rig.remote.leave()
    await rig.clock.settle()
    const back = { ...xiaoming, sessionRevision: 6 }
    await rig.remote.follow(back)
    await rig.clock.settle()
    expect((await channel()).state).toBe('connected')
    // 刚跟手机说过已关闭，自己又开了的要说一句，只说一次。
    expect(rig.feishu.said()).toEqual(['电脑上的星芒账号已退出或切换，遥控已关闭。', '遥控已开启，现在可以发送消息。'])
    rig.feishu.status({ state: 'connecting' })
    rig.feishu.status({ state: 'connected' })
    await rig.clock.settle()
    expect(rig.feishu.said()).toHaveLength(2)
  })

  it('tells the phone when the conversation service resets underneath it', async () => {
    await pairFeishu(rig)
    await say('做很久')
    rig.chats.reset()
    await rig.clock.settle()
    expect(rig.feishu.said().at(-1)).toContain('任务已中断')
    await say('再做一件')
    expect(rig.chats.turns).toHaveLength(2)
  })

  it('does not come back for someone who signed out while the previous account was still closing', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.updatePreferences({ autoStart: true }))
    await say('做很久')
    const { stop } = rig.chats.port
    let release: () => void = () => undefined
    rig.chats.port.stop = async (input) => {
      await new Promise<void>((resolve) => { release = resolve })
      return stop(input)
    }
    const switching = rig.remote.follow(other)
    await rig.clock.settle()
    const signingOut = rig.remote.follow(null)
    release()
    await Promise.all([switching, signingOut])
    await rig.clock.settle()
    expect(rig.remote.hasOpenChannel()).toBe(false)
    expect(await rig.remote.service.getSnapshot()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('waits for the settings instead of saying nobody is signed in', async () => {
    const first = rig.remote.follow(xiaoming)
    const [snapshot] = await Promise.all([rig.remote.service.getSnapshot(), first])
    expect(take(snapshot)).toMatchObject({ lease: xiaoming, preferences: { viewOnly: false } })
    const next = rig.remote.follow(other)
    const [switched] = await Promise.all([rig.remote.service.getSnapshot(), next])
    expect(take(switched)).toMatchObject({ lease: other, preferences: { viewOnly: false } })
    expect(rig.chats.listenerCount()).toBe(1)
  })

  it('closes everything after signing out and starts closed for whoever signs in next', async () => {
    await pairFeishu(rig)
    await rig.remote.follow(null)
    await rig.clock.settle()
    expect(rig.feishu.isRunning()).toBe(false)
    expect(await rig.remote.service.getSnapshot()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await rig.remote.follow(xiaoming)
    expect((await channel()).state).toBe('off')
  })
})

describe('starting with the app', () => {
  it('opens by itself only when asked to', async () => {
    await pairFeishu(rig)
    await rig.remote.dispose()
    const closed = rig.reopen()
    await closed.remote.follow(xiaoming)
    await closed.clock.settle()
    expect((await channel(closed)).state).toBe('off')
    take(await closed.remote.service.updatePreferences({ autoStart: true }))
    await closed.remote.dispose()
    const opened = rig.reopen()
    await opened.remote.follow(xiaoming)
    await opened.clock.settle()
    expect((await channel(opened)).state).toBe('connected')
    // 每天开机自己连上的不用说；只有刚说过「已关闭」又接回来的才说。
    expect(opened.feishu.said()).toEqual([])
    await opened.remote.dispose()
  })

  it('leaves a phone bound in the classic interface off until switched on here', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.updatePreferences({ autoStart: true }))
    await rig.remote.dispose()
    // 经典界面绑的：有凭据、有人，没记是哪个账号的。
    const state = JSON.parse(await fs.promises.readFile(rig.stateFile, 'utf8')) as { owners: object }
    state.owners = {}
    await fs.promises.writeFile(rig.stateFile, JSON.stringify(state))
    const again = rig.reopen()
    await again.remote.follow(xiaoming)
    await again.clock.settle()
    expect(await channel(again)).toMatchObject({ state: 'off', boundPerson: { idTail: '7f3a' } })
    take(await again.remote.service.setEnabled({ channel: 'feishu', enabled: true }))
    await again.clock.settle()
    expect((await channel(again)).state).toBe('connected')
    await again.remote.dispose()
  })

  it('leaves the phone of somebody else off until switched on here', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.updatePreferences({ autoStart: true }))
    await rig.clock.settle()
    expect((JSON.parse(await fs.promises.readFile(rig.stateFile, 'utf8')) as { owners: unknown }).owners)
      .toEqual({ feishu: { account: 'xm:7', person: 'ou_owner_7f3a' } })
    await rig.remote.dispose()
    // 客户回经典界面换绑了另一个人。
    const settings = await fs.promises.readFile(rig.settingsFile, 'utf8')
    await fs.promises.writeFile(rig.settingsFile, settings.replaceAll('ou_owner_7f3a', 'ou_somebody_9c1d'))
    const again = rig.reopen()
    await again.remote.follow(xiaoming)
    await again.clock.settle()
    expect(await channel(again)).toMatchObject({ state: 'off', boundPerson: { idTail: '9c1d' } })
    expect(again.feishu.starts).toBe(0)
    take(await again.remote.service.setEnabled({ channel: 'feishu', enabled: true }))
    await again.remote.dispose()
    const confirmed = rig.reopen()
    await confirmed.remote.follow(xiaoming)
    await confirmed.clock.settle()
    expect((await channel(confirmed)).state).toBe('connected')
    await confirmed.remote.dispose()
  })

  it('stays off and overwrites nothing when the settings cannot be read', async () => {
    await pairFeishu(rig)
    await rig.remote.dispose()
    await fs.promises.writeFile(rig.stateFile, '{broken')
    const again = rig.reopen()
    await again.remote.follow(xiaoming)
    await again.clock.settle()
    const snapshot = take(await again.remote.service.getSnapshot())
    expect(snapshot.preferences).toBeNull()
    expect(again.feishu.starts).toBe(0)
    expect(await again.remote.service.setEnabled({ channel: 'feishu', enabled: true })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    expect(await again.remote.service.updatePreferences({ autoStart: true })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    expect(await fs.promises.readFile(rig.stateFile, 'utf8')).toBe('{broken')
    await again.remote.dispose()
  })
})

describe('the classic remote and this one', () => {
  it('lets only one of them hold the lock', () => {
    const lock = createRemoteSystemLock()
    expect(lock.acquire('classic')).toBe(true)
    expect(lock.acquire('current')).toBe(false)
    lock.release('current')
    expect(lock.holder()).toBe('classic')
    lock.release('classic')
    expect(lock.acquire('current')).toBe(true)
    expect(lock.acquire('current')).toBe(true)
    expect(lock.acquire('classic')).toBe(false)
  })

  it('does not open while the classic one is on', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: false }))
    expect(rig.lock.acquire('classic')).toBe(true)
    expect(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: true })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(take(await rig.remote.service.getSnapshot()).unavailableReason).toContain('经典界面')
    expect(rig.feishu.starts).toBe(1)
  })

  it('can be switched off from the tray through the lock', async () => {
    await pairFeishu(rig)
    let changes = 0
    rig.lock.subscribe(() => { changes += 1 })
    await say('做很久')
    await rig.lock.turnOff()
    await rig.clock.settle()
    expect(rig.feishu.isRunning()).toBe(false)
    expect(rig.feishu.said().at(-1)).toBe('遥控已在电脑上关闭。')
    expect(rig.chats.stops).toHaveLength(1)
    expect(rig.lock.holder()).toBeNull()
    expect(changes).toBe(1)
    await rig.lock.turnOff()
    expect((await channel()).state).toBe('off')
  })

  it('holds the lock while on and gives it back when off', async () => {
    await pairFeishu(rig)
    expect(rig.lock.acquire('classic')).toBe(false)
    await say('关闭遥控')
    expect(rig.lock.holder()).toBeNull()
  })
})

describe('where it may run', () => {
  it('cannot be switched on when the computer does not allow it', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: false }))
    rig.host.unavailable = '请先退出管理员模式'
    expect(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: true })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '请先退出管理员模式' } })
    expect(await rig.remote.service.startScan({ channel: 'weixin' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(take(await rig.remote.service.getSnapshot()).unavailableReason).toBe('请先退出管理员模式')
  })

  it('closes at once when it is switched off for everyone', async () => {
    await pairFeishu(rig)
    await say('做很久')
    rig.host.unavailable = '手机遥控暂时停用'
    await rig.remote.availabilityChanged()
    await rig.clock.settle()
    expect(rig.feishu.isRunning()).toBe(false)
    expect(rig.chats.stops).toHaveLength(1)
  })

  it('keeps the computer awake only while a phone can reach it', async () => {
    await pairFeishu(rig)
    expect(rig.awake.at(-1)).toBe(true)
    rig.feishu.status({ state: 'needs-login', message: '请重新登录' })
    expect(rig.awake.at(-1)).toBe(false)
    rig.feishu.status({ state: 'connected' })
    expect(rig.awake.at(-1)).toBe(true)
    take(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: false }))
    expect(rig.awake.at(-1)).toBe(false)
  })
})

describe('what the interface is told', () => {
  it('numbers every snapshot upwards and names the login it belongs to', async () => {
    const events: RemoteControlEvent[] = []
    rig.remote.service.subscribe((event) => events.push(event))
    await pairFeishu(rig)
    const revisions = events.flatMap((event) => (event.type === 'snapshot-changed' ? [event.snapshot.revision] : []))
    expect(revisions.length).toBeGreaterThan(2)
    expect([...revisions].sort((left, right) => left - right)).toEqual(revisions)
    expect(new Set(revisions).size).toBe(revisions.length)
    expect(events.every(({ sessionRevision }) => sessionRevision === xiaoming.sessionRevision)).toBe(true)
  })
})

describe('quitting', () => {
  it('says goodbye, stops the task and leaves nothing running', async () => {
    await pairFeishu(rig)
    await say('做很久')
    await rig.remote.dispose()
    expect(rig.feishu.said().at(-1)).toContain('已退出')
    expect(rig.chats.stops).toHaveLength(1)
    expect(rig.feishu.isRunning()).toBe(false)
    expect(rig.clock.pending()).toBe(0)
    expect(rig.chats.listenerCount()).toBe(0)
    expect(rig.awake.at(-1)).toBe(false)
    expect(rig.lock.holder()).toBeNull()
  })

  it('waits for the goodbye, but not longer than quitting may take', async () => {
    await pairFeishu(rig)
    await say('做很久')
    let delivered: () => void = () => undefined
    const { texts } = rig.feishu
    rig.feishu.beforeSending = () => new Promise<void>((resolve) => { delivered = resolve })
    let quit = false
    const quitting = rig.remote.quit().then(() => { quit = true })
    await rig.clock.settle()
    // 停对话和道别一起做，先后做就来不及。
    expect(rig.chats.stops).toHaveLength(1)
    expect(quit).toBe(false)
    delivered()
    await quitting
    expect(texts.at(-1)?.text).toContain('已退出')

    const stuck = rig.reopen()
    await stuck.remote.follow(xiaoming)
    take(await stuck.remote.service.setEnabled({ channel: 'feishu', enabled: true }))
    await stuck.clock.settle()
    stuck.feishu.beforeSending = () => new Promise<void>(() => undefined)
    let gone = false
    const leaving = stuck.remote.quit().then(() => { gone = true })
    await stuck.clock.pass(1499)
    expect(gone).toBe(false)
    await stuck.clock.pass(1)
    await leaving
    expect(gone).toBe(true)
  })

  it('says goodbye even while the task cannot be stopped', async () => {
    await pairFeishu(rig)
    await say('做很久')
    rig.chats.stopping = 'silent'
    const quitting = rig.remote.quit()
    await rig.clock.settle()
    expect(rig.feishu.said().at(-1)).toContain('已退出')
    expect(rig.feishu.isRunning()).toBe(false)
    await Promise.all([quitting, rig.clock.pass(30_000)])
  })

  it('does not wait forever for a channel that hangs', async () => {
    await pairFeishu(rig)
    const quitting = rig.remote.dispose()
    await rig.clock.pass(1500)
    await quitting
    expect(rig.feishu.isRunning()).toBe(false)
  })
})
