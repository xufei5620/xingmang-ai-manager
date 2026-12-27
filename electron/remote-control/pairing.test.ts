import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FeishuAuthError } from '../codex-remote-feishu'
import type { RemoteControlChannelSnapshot, RemoteControlEvent, RemoteControlScanSession } from '../ui-bridge/core/remote-control-contract'
import { createRig, pairFeishu, take, xiaoming, type Rig } from './remote-control.test-support'

let rig: Rig
beforeEach(() => { rig = createRig() })
afterEach(() => rig.cleanUp())

const credential = { appId: 'cli_sample1234', appSecret: 'SampleSecret123456' }

async function channelOf(id: 'feishu' | 'weixin' = 'feishu'): Promise<RemoteControlChannelSnapshot> {
  const { channels } = take(await rig.remote.service.getSnapshot())
  const channel = channels.find((entry) => entry.channel === id)
  if (!channel) throw new Error('没有这个渠道')
  return channel
}

async function connect(): Promise<string> {
  await rig.remote.follow(xiaoming)
  take(await rig.remote.service.connectFeishuManually(credential))
  await rig.clock.settle()
  const { pairing } = await channelOf()
  if (!pairing) throw new Error('没有配对码')
  return pairing.code
}

describe('what a newly paired phone is told', () => {
  // Windows 上连只读的命令也会来问，别的系统上不会：说少了客户会以为漏了，说多了等不到。
  it.each<[NodeJS.Platform, string]>([
    ['win32', 'AI 读文件、运行命令都会先问您'],
    ['darwin', 'AI 改文件、运行会改动文件的命令都会先问您'],
    ['linux', 'AI 改文件、运行会改动文件的命令都会先问您'],
  ])('is asked about what this computer really asks about: %s', async (platform, promise) => {
    await rig.cleanUp()
    rig = createRig(undefined, { platform, homeDirectory: platform === 'win32' ? 'C:\\Users\\sample' : '/home/sample' })
    rig.feishu.say(await connect())
    await rig.clock.settle()
    expect(rig.feishu.said().at(-1)).toContain(promise)
    expect(rig.feishu.said().at(-1)).toContain('每条都要单独回复')
    rig.feishu.say('帮助')
    await rig.clock.settle()
    expect(rig.feishu.said().at(-1)).toContain(promise)
    expect(rig.feishu.said().at(-1)).toContain('每条都要单独回复')
  })
})

describe('pairing a phone', () => {
  it('shows a six digit code after connecting and binds whoever sends it', async () => {
    const code = await connect()
    expect(code).toMatch(/^\d{6}$/)
    expect(await channelOf()).toMatchObject({ state: 'pairing', boundPerson: null })
    rig.feishu.say(code)
    await rig.clock.settle()
    expect(await channelOf()).toMatchObject({ state: 'connected', pairing: null, boundPerson: { displayName: '林晓', idTail: '7f3a' } })
    expect(rig.feishu.said().at(-1)).toContain('配对成功')
    expect(rig.chats.sends).toHaveLength(0)
  })

  it('stops accepting the code after ten minutes', async () => {
    const code = await connect()
    await rig.clock.pass(10 * 60_000)
    expect(await channelOf()).toMatchObject({ pairing: null })
    rig.feishu.say(code)
    await rig.clock.settle()
    expect((await channelOf()).boundPerson).toBeNull()
    expect(rig.feishu.texts).toHaveLength(0)
  })

  it('locks the code after twenty wrong tries, and a new one works', async () => {
    const code = await connect()
    for (let attempt = 0; attempt < 20; attempt += 1) rig.feishu.say(attempt.toString().padStart(6, '0'), { from: 'ou_stranger' })
    await rig.clock.settle()
    expect(await channelOf()).toMatchObject({ pairing: null, pairingLocked: true })
    rig.feishu.say(code)
    await rig.clock.settle()
    expect((await channelOf()).boundPerson).toBeNull()
    expect(rig.feishu.texts).toHaveLength(0)
    const next = take(await rig.remote.service.startPairing({ channel: 'feishu' })).channels[0].pairing
    expect(next?.code).not.toBe(code)
    rig.feishu.say(next?.code ?? '')
    await rig.clock.settle()
    expect((await channelOf()).boundPerson).not.toBeNull()
  })

  it('ignores a code sent to a group', async () => {
    const code = await connect()
    rig.feishu.say(code, { direct: false })
    await rig.clock.settle()
    expect(await channelOf()).toMatchObject({ boundPerson: null, pairing: { code } })
    expect(rig.feishu.texts).toHaveLength(0)
  })

  it('drops the old phone the moment a new one is paired', async () => {
    await pairFeishu(rig)
    const code = take(await rig.remote.service.startPairing({ channel: 'feishu' })).channels[0].pairing?.code ?? ''
    expect((await channelOf()).state).toBe('connected')
    rig.feishu.say(code, { from: 'ou_new_phone' })
    await rig.clock.settle()
    expect(rig.feishu.texts).toContainEqual({ to: rig.feishu.owner, text: expect.stringContaining('已换成另一部手机') })
    rig.feishu.say('帮我写周报')
    await rig.clock.settle()
    expect(rig.chats.sends).toHaveLength(0)
    rig.feishu.say('帮我写周报', { from: 'ou_new_phone' })
    await rig.clock.settle()
    expect(rig.chats.sends).toHaveLength(1)
  })

  it('takes back the code when the customer cancels', async () => {
    const code = await connect()
    expect(take(await rig.remote.service.cancelPairing({ channel: 'feishu' })).channels[0].pairing).toBeNull()
    rig.feishu.say(code)
    await rig.clock.settle()
    expect((await channelOf()).boundPerson).toBeNull()
  })
})

describe('connecting Feishu by hand', () => {
  it('checks the secret with Feishu before saving anything', async () => {
    await rig.remote.follow(xiaoming)
    rig.host.verifyError = new FeishuAuthError()
    expect(await rig.remote.service.connectFeishuManually(credential)).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_INVALID' } })
    rig.host.verifyError = new Error('getaddrinfo ENOTFOUND')
    const offline = await rig.remote.service.connectFeishuManually(credential)
    expect(offline).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
    expect(JSON.stringify(offline)).not.toContain('ENOTFOUND')
    expect(await channelOf()).toMatchObject({ state: 'not-connected' })
    expect(rig.feishu.starts).toBe(0)
  })

  it('refuses malformed input without asking Feishu', async () => {
    await rig.remote.follow(xiaoming)
    expect(await rig.remote.service.connectFeishuManually({ appId: 'nope', appSecret: 'x' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(rig.verified).toHaveLength(0)
  })

  it('keeps the phone when the same app is connected again and drops it for another app', async () => {
    await pairFeishu(rig)
    take(await rig.remote.service.connectFeishuManually({ ...credential, appSecret: 'SampleSecret654321' }))
    await rig.clock.settle()
    expect((await channelOf()).boundPerson).not.toBeNull()
    take(await rig.remote.service.connectFeishuManually({ ...credential, appId: 'cli_another1234' }))
    await rig.clock.settle()
    expect(await channelOf()).toMatchObject({ state: 'pairing', boundPerson: null })
  })

  it('never stores the secret in readable form, logs it or returns it', async () => {
    await pairFeishu(rig)
    const snapshot = JSON.stringify(await rig.remote.service.getSnapshot())
    expect(snapshot).not.toContain(credential.appSecret)
    expect(snapshot).not.toContain(rig.feishu.owner)
    expect(JSON.stringify(rig.logs)).not.toContain(credential.appSecret)
    expect(await fs.promises.readFile(rig.stateFile, 'utf8')).not.toContain(credential.appSecret)
    expect(await fs.promises.readFile(rig.settingsFile, 'utf8')).not.toContain(credential.appSecret)
  })

  it('does not offer to scan for Feishu', async () => {
    await rig.remote.follow(xiaoming)
    expect(take(await rig.remote.service.getSnapshot()).feishuScanAvailable).toBe(false)
    expect(await rig.remote.service.startScan({ channel: 'feishu' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
  })
})

describe('scanning for WeChat', () => {
  const qr = { loginId: 'login-1', phase: 'waiting-scan' as const, qrImage: 'data:image/png;base64,AAAA', retryAfterMs: 1000 }

  async function scanUntil(kind: string, scans: RemoteControlScanSession[]): Promise<void> {
    for (let round = 0; round < 10 && scans.at(-1)?.step.kind !== kind; round += 1) await rig.clock.pass(1500)
    expect(scans.at(-1)?.step.kind).toBe(kind)
  }

  it('walks through the code on the phone and binds the person who scanned', async () => {
    await rig.remote.follow(xiaoming)
    rig.host.loginSteps = [
      { ...qr, expiresAt: rig.clock.now() + 60_000 },
      { loginId: 'login-1', phase: 'scanned', retryAfterMs: 1000 },
      { loginId: 'login-1', phase: 'need-verify-code', retryAfterMs: 1000 },
      { loginId: 'login-1', phase: 'verify-code-wrong', retryAfterMs: 1000 },
      { loginId: 'login-1', phase: 'confirmed', retryAfterMs: 0 },
    ]
    const scans: RemoteControlScanSession[] = []
    rig.remote.service.subscribe((event: RemoteControlEvent) => { if (event.type === 'scan-changed') scans.push(event.scan) })
    const started = take(await rig.remote.service.startScan({ channel: 'weixin' }))
    expect(started.step.kind).toBe('waiting')
    await scanUntil('needs-code', scans)
    const asked = rig.host.polledCodes.length
    await rig.clock.pass(20_000)
    expect(rig.host.polledCodes).toHaveLength(asked)
    expect(await rig.remote.service.submitScanCode({ scanId: started.scanId, code: 'abc' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    take(await rig.remote.service.submitScanCode({ scanId: started.scanId, code: '１２' }))
    await rig.clock.settle()
    expect(rig.host.polledCodes.at(-1)).toBe('12')
    expect(scans.at(-1)?.step).toEqual({ kind: 'needs-code', wrongCode: true })
    await rig.host.login?.saveCredential('{"token":"sample-weixin-token"}', 'wx_sample', 'wx_owner_1234')
    take(await rig.remote.service.submitScanCode({ scanId: started.scanId, code: '34' }))
    await rig.clock.settle()
    expect(scans.at(-1)?.step.kind).toBe('done')
    expect(await channelOf('weixin')).toMatchObject({ state: 'connected', boundPerson: { idTail: '1234' }, pairing: null })
  })

  it('asks for a pairing code when the phone was not verified by digits', async () => {
    await rig.remote.follow(xiaoming)
    await rig.host.login?.saveCredential('{"token":"sample-weixin-token"}', 'wx_sample', null)
    await rig.clock.settle()
    expect(await channelOf('weixin')).toMatchObject({ state: 'pairing', boundPerson: null, pairing: { code: expect.stringMatching(/^\d{6}$/) } })
  })

  it('stops asking once the customer closes the dialog', async () => {
    await rig.remote.follow(xiaoming)
    rig.host.loginSteps = [{ ...qr, expiresAt: rig.clock.now() + 60_000 }]
    const { scanId } = take(await rig.remote.service.startScan({ channel: 'weixin' }))
    expect(take(await rig.remote.service.cancelScan({ scanId }))).toEqual({ cancelled: true })
    await rig.clock.pass(60_000)
    expect(rig.host.polledCodes).toHaveLength(0)
    expect(await rig.remote.service.submitScanCode({ scanId, code: '12' })).toMatchObject({ ok: false, error: { code: 'LOGIN_EXPIRED' } })
  })

  it('drops a scan that finishes after the account changed', async () => {
    await rig.remote.follow(xiaoming)
    const { login } = rig.host
    await rig.remote.leave()
    await expect(login?.saveCredential('{"token":"sample-weixin-token"}', 'wx_sample', 'wx_owner_1234')).rejects.toThrow()
    await rig.remote.follow(xiaoming)
    expect((await channelOf('weixin')).state).toBe('not-connected')
  })
})

describe('turning off and disconnecting', () => {
  it('turning off keeps the binding and stops listening', async () => {
    await pairFeishu(rig)
    const off = take(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: false }))
    expect(off.channels[0]).toMatchObject({ state: 'off', boundPerson: { idTail: '7f3a' } })
    expect(rig.feishu.said().at(-1)).toContain('已在电脑上关闭')
    await rig.clock.settle()
    expect(rig.feishu.isRunning()).toBe(false)
    take(await rig.remote.service.setEnabled({ channel: 'feishu', enabled: true }))
    await rig.clock.settle()
    expect((await channelOf()).state).toBe('connected')
  })

  it('a phone can turn it off but not unbind', async () => {
    await pairFeishu(rig)
    rig.feishu.say('关闭遥控')
    await rig.clock.settle()
    expect(await channelOf()).toMatchObject({ state: 'off', boundPerson: { idTail: '7f3a' } })
    expect(rig.feishu.said().at(-1)).toContain('遥控已关闭')
    expect(rig.feishu.isRunning()).toBe(false)
  })

  it('disconnecting tells the phone, then forgets the person and the secret', async () => {
    await pairFeishu(rig)
    const after = take(await rig.remote.service.disconnect({ channel: 'feishu' }))
    expect(rig.feishu.said().at(-1)).toContain('已断开连接')
    expect(after.channels[0]).toMatchObject({ state: 'not-connected', boundPerson: null, customerMessage: null })
    const again = rig.reopen()
    await again.remote.follow(xiaoming)
    expect(take(await again.remote.service.getSnapshot()).channels[0]).toMatchObject({ state: 'not-connected', boundPerson: null })
    expect(JSON.parse(await fs.promises.readFile(rig.stateFile, 'utf8')).owners).toEqual({})
    await again.remote.dispose()
  })

  it('reconnecting starts the same phone again', async () => {
    await pairFeishu(rig)
    rig.feishu.status({ state: 'error', halted: true, message: '连接已断开' })
    expect(await channelOf()).toMatchObject({ state: 'failed', customerMessage: '连接已断开' })
    take(await rig.remote.service.reconnect({ channel: 'feishu' }))
    await rig.clock.settle()
    expect((await channelOf()).state).toBe('connected')
    expect(rig.feishu.starts).toBe(2)
  })
})
