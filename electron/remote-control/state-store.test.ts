import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRemoteControlStateStore, maximumSends, parseRemoteControlState, RemoteStateError } from './state-store'

let directory = ''
let file = ''

beforeEach(async () => {
  directory = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-remote-state-')))
  file = path.join(directory, 'remote-control', 'state.json')
})

afterEach(async () => {
  await fs.promises.rm(directory, { recursive: true, force: true })
})

const open = () => createRemoteControlStateStore(path.join(directory, 'remote-control'))

describe('remote control settings on disk', () => {
  it('starts empty and keeps what was written', async () => {
    expect(await open().read()).toEqual({ version: 1, owners: {}, accounts: {} })
    await open().update((state) => {
      state.owners.feishu = { account: 'xm:7', person: 'ou_owner' }
      state.accounts['xm:7'].preferences = { notifyOnRequest: false, notifyOnComplete: true, viewOnly: true, autoStart: true }
    }, 'xm:7')
    const read = await open().read()
    expect(read.owners).toEqual({ feishu: { account: 'xm:7', person: 'ou_owner' } })
    expect(read.accounts['xm:7'].preferences).toMatchObject({ viewOnly: true, autoStart: true, notifyOnRequest: false })
  })

  it.each(['{', '{"version":2}', '{"version":1,"owners":{"feishu":"x"},"accounts":{}}', '{"version":1,"owners":{"feishu":{"account":"xm:7"}},"accounts":{}}', '{"version":1,"owners":{},"accounts":{"xm:7":{}}}'])(
    'does not read or overwrite %s', async (content) => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.writeFile(file, content)
      const store = open()
      await expect(store.read()).rejects.toBeInstanceOf(RemoteStateError)
      await expect(store.update(() => undefined, 'xm:7')).rejects.toBeInstanceOf(RemoteStateError)
      expect(await fs.promises.readFile(file, 'utf8')).toBe(content)
    })

  it('changes nothing when the change is given up halfway', async () => {
    const store = open()
    await store.update((state) => { state.owners.weixin = { account: 'xm:7', person: null } }, 'xm:7')
    await expect(store.update((state) => {
      delete state.owners.weixin
      throw new Error('换了账号')
    }, 'xm:7')).rejects.toThrow('换了账号')
    expect((await store.read()).owners).toEqual({ weixin: { account: 'xm:7', person: null } })
  })

  it('keeps only the latest request numbers', async () => {
    const store = open()
    const next = await store.update((state) => {
      state.accounts['xm:7'].sends = Array.from({ length: maximumSends + 5 }, (_, at) => ({ number: `n${at}`, conversationId: 'c', outcome: 'accepted' as const, at }))
    }, 'xm:7')
    expect(next.accounts['xm:7'].sends).toHaveLength(maximumSends)
    expect(next.accounts['xm:7'].sends.at(-1)?.number).toBe(`n${maximumSends + 4}`)
  })

  it('refuses a relative project folder', () => {
    const conversation = { id: 'c', providerId: 'codex', title: 't', projectPath: '..\\x', updatedAt: 1 }
    const preferences = { notifyOnRequest: true, notifyOnComplete: true, viewOnly: false, autoStart: false }
    expect(parseRemoteControlState({ version: 1, owners: {}, accounts: { 'xm:7': { preferences, conversations: [conversation], currentConversationId: null, sends: [] } } })).toBeNull()
  })
})
