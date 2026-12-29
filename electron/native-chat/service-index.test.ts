import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import * as safeData from '../safe-local-data'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createNativeChatIndexStore, nativeChatIndexLimits } from './service-index'
import { decodeNativeChatIndex, encodeNativeChatIndex } from './service-index-codec'
import { tidyNativeChatIndex } from './service-index-tidy'
import type { IndexedConversation, NativeChatIndex, ServicePreferences } from './service-model'
import { journal, submission } from './service-receipts'
import { newRoom } from './service-rooms'
import { createChatScope } from './service-scope'

const xm: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const api: UiAccountLease = { ...xm, siteId: 'api' }
const other: UiAccountLease = { ...xm, userId: 8 }
const preferences: ServicePreferences = {
  modelId: 'deepseek-v4-pro', reasoningEffort: 'high', permissionMode: 'ask',
  interactionMode: 'plan', fastMode: null, updatedAt: '2026-12-25T11:00:00.000Z',
}
const empty: NativeChatIndex = { defaultProviderId: null, defaults: {}, conversations: [] }
const roots: string[] = []

function conversation(): IndexedConversation {
  return {
    ...preferences, providerId: 'dsh', billingSourceKind: 'xingmang-account', conversationId: 'conversation-1',
    nativeSessionId: 'xm-dsh-12345678-1234-4234-8234-123456789abc', title: '新对话', projectLabel: null,
    projectFolder: { folderId: 'workspace-default', displayName: '项目', isDefaultWorkspace: true },
    projectPath: '/example/workspace', createdAt: preferences.updatedAt,
    activeTurnId: 'turn_1', lastStopReason: null, lastStopHasProgress: false,
    titleSource: 'default', pinned: false, preview: null, folderIdentity: null, lastStopRequestSent: false,
    retiredRequests: '', skillTurns: [],
    receipts: [{
      requestId: 'request-1', digest: 'a'.repeat(64), turnId: 'turn_1', userMessageId: 'message-1', status: 'pending',
    }],
  }
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-native-index-'))
  roots.push(root)
  const data = path.join(root, 'data')
  const open = () => createNativeChatIndexStore(data)
  const file = (owner: UiAccountLease) => path.join(data, 'native-chat', 'v1', owner.siteId, 'user-' + owner.userId, 'index.json')
  const current = file(xm)
  const backup = current + '.bak'
  const store = open()
  const save = (owner: UiAccountLease = xm) => store.update(owner, draft => { draft.defaultProviderId = 'codex' })
  return { root, data, open, file, current, backup, store, save }
}

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('file change proofs in the private chat index', () => {
  function proof(n: number): string {
    return n.toString(16).padStart(64, '0')
  }

  function file(version: number, index: NativeChatIndex, owner = xm): string {
    const payload = { version, siteId: owner.siteId, userId: owner.userId, index }
    return JSON.stringify({ ...payload, checksum: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }) + '\n'
  }

  it('adds only finished proofs to the right conversation and preserves the outcome of every send', async () => {
    const { store, open, current } = fixture()
    const item = conversation()
    item.activeTurnId = null
    item.receipts = []
    await store.update(xm, draft => {
      draft.conversations.push(item, { ...item, conversationId: 'other', nativeSessionId: null })
    })
    const scope = createChatScope(() => xm)
    const room = newRoom(structuredClone(item))
    const start = async (clientRequestId: string) => {
      const request = submission({ clientRequestId, conversationId: item.conversationId, text: '模拟请求' })
      const log = journal(store, scope, scope.getLease()!, room, request, preferences)
      expect(await log.reserve()).toBeNull()
      return log
    }
    for (const status of ['unused', 'unknown'] as const) {
      const log = await start(status)
      await log.write(status, { fileChangeProofs: [proof(7)] })
    }
    const first = await start('first')
    await first.write('opened', { nativeSessionId: item.nativeSessionId!, fileChangeProofs: [proof(8)] })
    await first.write('accepted', { fileChangeProofs: [proof(9)] })
    expect(fs.readFileSync(current, 'utf8')).not.toContain('fileChangeProofs')
    await first.write('finished', { fileChangeProofs: [proof(1), proof(2), proof(1)] })
    expect(room.record.fileChangeProofs).toEqual([proof(2), proof(1)])
    const second = await start('second')
    await second.write('accepted')
    await second.write('finished', { fileChangeProofs: [proof(3), proof(2), '/private/path', '模拟正文'] })
    const third = await start('third')
    await third.write('accepted')
    await third.write('finished', { fileChangeProofs: [] })
    const [saved, other] = (await open().read(xm)).conversations
    expect(saved.fileChangeProofs).toEqual([proof(1), proof(3), proof(2)])
    expect(other).not.toHaveProperty('fileChangeProofs')
    expect(saved.receipts.map(({ status }) => status)).toEqual(['interrupted', 'accepted', 'accepted', 'accepted'])
    expect(saved.activeTurnId).toBeNull()
    expect(fs.readFileSync(current, 'utf8')).not.toMatch(/private\/path|模拟正文/)
  })

  it.each([xm, api])('reads every receipt when no conversation has proofs in a version five index on $siteId', async owner => {
    const { save, file: location, open } = fixture()
    await save(owner)
    const first = conversation()
    const second = conversation()
    second.conversationId = 'other'
    second.nativeSessionId = null
    second.activeTurnId = null
    second.receipts[0].requestId = 'request-2'
    second.receipts[0].status = 'accepted'
    const index = { ...empty, conversations: [first, second] }
    const content = file(5, index, owner)
    fs.writeFileSync(location(owner), content)
    expect(await open().read(owner)).toStrictEqual(index)
    expect(fs.readFileSync(location(owner), 'utf8')).toBe(content)
    expect(() => decodeNativeChatIndex(owner, content.replace('request-2', 'request-3'))).toThrow()
    expect(() => decodeNativeChatIndex(owner === xm ? api : xm, content)).toThrow()
  })

  it('keeps version five receipt fields and confirmed stop reasons even without file proofs', () => {
    const item = conversation()
    const index = { ...empty, conversations: [item] }
    item.providerId = 'codex'
    item.receipts[0].status = 'accepted'
    item.receipts[0].nativeTurnDigest = proof(42)
    expect(encodeNativeChatIndex(xm, index)).toBe(file(5, index))
    expect(decodeNativeChatIndex(xm, file(5, index))).toStrictEqual(index)
    expect(() => decodeNativeChatIndex(xm, file(4, index))).toThrow()
    delete item.receipts[0].nativeTurnDigest
    for (const reason of ['insufficient-balance', 'tool-exited'] as const) {
      item.lastStopReason = reason
      expect(decodeNativeChatIndex(xm, encodeNativeChatIndex(xm, index))).toStrictEqual(index)
    }
  })

  it('accepts only bounded, read-only Codex endings on a fork and keeps older formats strict', () => {
    const item = conversation()
    item.providerId = 'codex'
    item.activeTurnId = null
    item.receipts = []
    const ending = {
      sourceId: 'original', turnId: 'old-turn', nativeTurnDigest: proof(42), hasProgress: false, requestSent: true,
      failure: { code: 'CHAT_ALLOWANCE_LIMIT' as const, keyTail: '9Ab2' },
    }
    const index = { ...empty, conversations: [{ ...item, inheritedStops: [ending] }] }
    const content = encodeNativeChatIndex(xm, index)
    expect(content).toBe(file(6, index))
    expect(decodeNativeChatIndex(xm, content)).toStrictEqual(index)
    expect(() => decodeNativeChatIndex(xm, file(4, index))).toThrow()
    expect(() => decodeNativeChatIndex(xm, file(5, index))).toThrow()
    expect(() => decodeNativeChatIndex(xm, file(7, index))).toThrow()
    expect(() => decodeNativeChatIndex(xm, file(6, { ...empty, conversations: [item] }))).toThrow()
    expect(() => decodeNativeChatIndex(api, content)).toThrow()
    for (const replacement of [
      { providerId: 'claude' }, { nativeSessionId: null }, { inheritedStops: [] },
      { inheritedStops: [ending, ending] }, { inheritedStops: Array.from({ length: 21 }, (_, i) => ({
        ...ending, turnId: 'old-' + i, nativeTurnDigest: proof(i),
      })) },
    ]) {
      const bad = { ...empty, conversations: [Object.assign({ ...index.conversations[0] }, replacement)] }
      expect(() => encodeNativeChatIndex(xm, bad)).toThrow()
      expect(() => decodeNativeChatIndex(xm, file(6, bad))).toThrow()
    }
    for (const extra of [
      { status: 'pending' }, { requestId: 'old-request' }, { reason: 'app-restarted' }, { requestSent: 1 },
      { nativeTurnDigest: 'raw-turn' }, { sourceId: item.conversationId }, { failure: { code: 'UNKNOWN' } },
      { failure: { ...ending.failure, customerMessage: 'private error' } },
    ]) {
      const bad = { ...item, inheritedStops: [Object.assign({ ...ending }, extra)] }
      expect(() => encodeNativeChatIndex(xm, { ...empty, conversations: [bad] })).toThrow()
      expect(() => decodeNativeChatIndex(xm, file(6, { ...empty, conversations: [bad] }))).toThrow()
    }
  })

  it('writes version four without proofs and accepts only canonical proofs in version five', () => {
    const item = conversation()
    const index = { ...empty, conversations: [item, { ...item, conversationId: 'other', nativeSessionId: null }] }
    expect(encodeNativeChatIndex(xm, index)).toBe(file(4, index))
    expect(decodeNativeChatIndex(xm, file(4, index))).toStrictEqual(index)
    expect(decodeNativeChatIndex(xm, file(5, index))).toStrictEqual(index)
    item.fileChangeProofs = [proof(1), proof(2)]
    expect(encodeNativeChatIndex(xm, index)).toBe(file(5, index))
    expect(decodeNativeChatIndex(xm, file(5, index))).toStrictEqual(index)
    for (const version of [1, 2, 3, 4, 6]) expect(() => decodeNativeChatIndex(xm, file(version, index))).toThrow()
    expect(() => decodeNativeChatIndex(api, file(5, index))).toThrow()
    for (const wrong of [null, [], [null], [1], [proof(1), proof(1)], [proof(1) + '0'], ['a'.repeat(63)], ['A'.repeat(64)],
      ['g'.repeat(64)], ['filename'], [{ path: 'secret' }], Array.from({ length: 513 }, (_, i) => proof(i))]) {
      Object.assign(item, { fileChangeProofs: wrong })
      expect(() => encodeNativeChatIndex(xm, index)).toThrow()
      expect(() => decodeNativeChatIndex(xm, file(5, index))).toThrow()
    }
  })

  it('rejects sparse arrays, accessors and arbitrary strings without persisting them', async () => {
    const { store, data } = fixture()
    const getter = vi.fn(() => [proof(1)])
    const reject = (item: IndexedConversation) => expect(store.update(xm, draft => { draft.conversations.push(item) })).rejects.toThrow()
    await reject({ ...conversation(), fileChangeProofs: new Array(1) })
    await reject(Object.defineProperty(conversation(), 'fileChangeProofs', { enumerable: true, get: getter }))
    await reject({ ...conversation(), fileChangeProofs: Object.assign([proof(1)], { path: 'secret' }) })
    expect(getter).not.toHaveBeenCalled()
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 63 }), async text => {
      await reject({ ...conversation(), fileChangeProofs: [proof(1), text] })
    }), { numRuns: 12 })
    expect(fs.existsSync(data)).toBe(false)
  })

  it('drops the oldest proofs per conversation and then in the least recently updated conversations', () => {
    const index: NativeChatIndex = { ...empty, conversations: Array.from({ length: 10 }, (_, i) => ({
      ...conversation(), conversationId: 'c' + i, nativeSessionId: null, updatedAt: new Date(i).toISOString(),
      fileChangeProofs: Array.from({ length: i === 9 ? 520 : i === 8 ? 510 : 512 }, (_, n) => proof(n)),
    })) }
    expect(() => encodeNativeChatIndex(xm, index)).toThrow()
    expect(() => decodeNativeChatIndex(xm, file(5, index))).toThrow()
    tidyNativeChatIndex(index)
    expect(index.conversations[0]).not.toHaveProperty('fileChangeProofs')
    expect(index.conversations[1].fileChangeProofs).toEqual([proof(510), proof(511)])
    expect(index.conversations[9].fileChangeProofs?.[0]).toBe(proof(8))
    expect(index.conversations.flatMap(item => item.fileChangeProofs ?? [])).toHaveLength(4096)
    expect(decodeNativeChatIndex(xm, encodeNativeChatIndex(xm, index))).toStrictEqual(index)
  })

  it('evicts only the oldest proofs at the UTF-8 limit, including the last proof if necessary', () => {
    const index: NativeChatIndex = { ...empty, conversations: Array.from({ length: 700 }, (_, i) => ({
      ...conversation(), conversationId: 'c' + i, nativeSessionId: null, updatedAt: new Date(i).toISOString(), projectPath: '/',
    })) }
    const room = Buffer.byteLength(',"fileChangeProofs":' + JSON.stringify([proof(3)]))
    let left = nativeChatIndexLimits.bytes - room - Buffer.byteLength(encodeNativeChatIndex(xm, index))
    for (const item of index.conversations) {
      const wide = Math.min(Math.floor(left / 3), nativeChatIndexLimits.projectPath - 1)
      const narrow = Math.min(left - 3 * wide, nativeChatIndexLimits.projectPath - 1 - wide)
      item.projectPath += '文'.repeat(wide) + 'a'.repeat(narrow)
      left -= 3 * wide + narrow
    }
    expect(left).toBe(0)
    index.conversations[0].fileChangeProofs = [proof(1)]
    index.conversations[1].fileChangeProofs = [proof(2), proof(3)]
    const content = encodeNativeChatIndex(xm, index)
    expect(Buffer.byteLength(content)).toBe(nativeChatIndexLimits.bytes)
    const loaded = decodeNativeChatIndex(xm, content)
    expect(loaded.conversations.flatMap(item => item.fileChangeProofs ?? [])).toEqual([proof(3)])
    expect(loaded.conversations.map(item => item.receipts)).toEqual(index.conversations.map(item => item.receipts))
    index.conversations.at(-1)!.projectPath += 'a'.repeat(room)
    const full = encodeNativeChatIndex(xm, index)
    expect(full.startsWith('{"version":4,')).toBe(true)
    expect(Buffer.byteLength(full)).toBe(nativeChatIndexLimits.bytes)
    index.conversations.at(-1)!.projectPath += 'a'
    expect(() => encodeNativeChatIndex(xm, index)).toThrow()
  })
})

describe('native chat index', () => {
  it('does not create files for a read, a no-op, an invalid owner or a failed change', async () => {
    const { store, data, save } = fixture()
    expect(await store.read(xm)).toStrictEqual(empty)
    expect(await store.update(xm, draft => draft.conversations.length)).toBe(0)
    const invalidOwners: UiAccountLease[] = [
      { ...xm, userId: 0 }, { ...xm, userId: Number.MAX_SAFE_INTEGER + 1 }, { ...xm, sessionRevision: -1 },
      // @ts-expect-error Never coerce an untrusted site into an account path.
      { ...xm, siteId: '../api' },
    ]
    for (const lease of invalidOwners) {
      await expect(save(lease)).rejects.toMatchObject({ code: 'invalid' })
    }
    const failure = new Error('caller')
    await expect(store.update(xm, draft => {
      draft.defaultProviderId = 'dsh'
      throw failure
    })).rejects.toBe(failure)
    await expect(store.update(xm, async draft => {
      draft.defaultProviderId = 'dsh'
      await Promise.resolve()
      throw failure
    })).rejects.toBe(failure)
    expect(fs.existsSync(data)).toBe(false)
  })

  it('round-trips a private DeepSeek payer fingerprint only for account conversations with a valid binding', async () => {
    const { store, open, current } = fixture()
    await store.update(xm, draft => { draft.conversations.push(conversation()) })
    // Without the binding an older build can still read this record.
    expect(JSON.parse(fs.readFileSync(current, 'utf8')).version).toBe(4)
    const binding = { deepSeekGroupHash: 'a'.repeat(64) }
    await open().update(xm, draft => { Object.assign(draft.conversations[0], binding) })
    expect((await open().read(xm)).conversations[0]).toMatchObject(binding)
    expect(JSON.parse(fs.readFileSync(current, 'utf8')).version).toBe(5)
    for (const invalid of [
      { deepSeekGroupHash: 'not-a-fingerprint' }, { deepSeekGroupHash: undefined },
      { providerId: 'codex' }, { billingSourceKind: 'customer-own-credential' }, { modelId: null },
    ]) {
      await expect(store.update(xm, draft => { Object.assign(draft.conversations[0], invalid) }))
        .rejects.toMatchObject({ code: 'invalid' })
    }
    expect((await open().read(xm)).conversations[0]).toMatchObject(binding)
  })

  it('persists only the account index and retains pending turns across sign-in revisions and restarts', async () => {
    const { store, current, open } = fixture()
    const item = conversation()
    const owner = { ...xm }
    const saved = store.update(owner, draft => {
      draft.defaultProviderId = 'dsh'
      draft.defaults.dsh = preferences
      draft.conversations.push(item)
      return item.conversationId
    })
    owner.siteId = 'api'
    owner.userId = 8
    expect(await saved).toBe(item.conversationId)
    const expected = { defaultProviderId: 'dsh', defaults: { dsh: preferences }, conversations: [item] }
    const copy = await open().read({ ...xm, sessionRevision: 99 })
    expect(copy).toStrictEqual(expected)
    copy.conversations[0].receipts[0].status = 'interrupted'
    expect(await store.read(xm)).toStrictEqual(expected)
    expect(await store.read(api)).toStrictEqual(empty)
    expect(await store.read(other)).toStrictEqual(empty)
    expect(fs.readFileSync(current, 'utf8')).not.toContain('sessionRevision')
  })

  it('serializes read-modify-write across instances in call order even after a rejection', async () => {
    const { store, open, save } = fixture()
    const writer = open()
    const first = save()
    const aborted = writer.update(xm, draft => {
      draft.defaultProviderId = 'claude'
      throw new Error('aborted')
    })
    const second = writer.update(xm, draft => {
      draft.defaults.dsh = preferences
      return draft.defaultProviderId
    })
    const last = store.read(xm)
    await Promise.all([first, expect(aborted).rejects.toThrow('aborted')])
    expect(await second).toBe('codex')
    expect(await last).toStrictEqual({ ...empty, defaultProviderId: 'codex', defaults: { dsh: preferences } })
  })

  it('supports the three native session formats and scopes identical request IDs to each conversation', async () => {
    const { store, open } = fixture()
    const codex: IndexedConversation = {
      ...conversation(), providerId: 'codex', nativeSessionId: 'thr_existing_99', conversationId: 'c2',
      projectPath: 'D:\\example project\\测试', modelId: 'vendor/model-v1', activeTurnId: null, fastMode: false,
    }
    const claude: IndexedConversation = {
      ...conversation(), providerId: 'claude', nativeSessionId: '12345678-1234-4234-8234-123456789abc', conversationId: 'c3',
      activeTurnId: null, modelId: 'claude-example[1m]', lastStopReason: 'app-restarted', lastStopHasProgress: true,
    }
    codex.receipts[0].status = 'accepted'
    claude.receipts[0].status = 'interrupted'
    const items = [conversation(), codex, claude]
    await store.update(xm, draft => { draft.conversations = items })
    expect((await open().read(xm)).conversations).toStrictEqual(items)
    await expect(store.update(xm, draft => { draft.conversations.push({ ...codex, conversationId: 'c4' }) }))
      .rejects.toMatchObject({ code: 'invalid' })
    expect((await open().read(xm)).conversations).toStrictEqual(items)
  })

  it('keeps bounded request IDs and lowercase digests in each account without sharing the receipt table', async () => {
    const { store, open } = fixture()
    for (const [index, lease] of [xm, api, other].entries()) {
      const item = conversation()
      const first = item.receipts[0]
      first.requestId = '7'
      first.digest = String(index).repeat(64)
      item.receipts.push({
        requestId: 'A-b9'.repeat(16), digest: '0123456789abcdef'.repeat(4),
        turnId: 'turn_2', userMessageId: 'message-2', status: 'accepted',
      })
      await store.update(lease, draft => { draft.conversations.push(item) })
    }
    for (const [index, lease] of [xm, api, other].entries()) {
      const receipts = (await open().read(lease)).conversations[0].receipts
      expect(receipts.map(row => [row.requestId, row.digest])).toEqual([
        ['7', String(index).repeat(64)], ['A-b9'.repeat(16), '0123456789abcdef'.repeat(4)],
      ])
    }
  })

  it('rejects malformed receipts, ambiguous message or turn identities, and orphaned active turns', async () => {
    const { store, data } = fixture()
    const reject = (mutate: (item: IndexedConversation) => void) => expect(store.update(xm, draft => {
      const item = conversation()
      mutate(item)
      draft.conversations.push(item)
    })).rejects.toThrow()
    for (const requestId of ['', 'x'.repeat(65), 'a_b', 'a.b', 'a:1', '请求', 'a b', 'a' + '\n']) {
      await reject(item => { item.receipts[0].requestId = requestId })
    }
    for (const digest of ['', 'a'.repeat(63), 'b'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)]) {
      await reject(item => { item.receipts[0].digest = digest })
    }
    await reject(item => { Reflect.deleteProperty(item.receipts[0], 'digest') })
    await reject(item => { item.activeTurnId = 'not-in-receipts' })
    await reject(item => { item.receipts = [] })
    for (const field of ['requestId', 'turnId', 'userMessageId'] as const) {
      await reject(item => {
        const first = item.receipts[0]
        item.receipts.push({
          requestId: 'another', digest: '2'.repeat(64), turnId: 'another', userMessageId: 'another',
          status: 'accepted', [field]: first[field],
        })
      })
    }
    expect(fs.existsSync(data)).toBe(false)
  })

  it('rejects unknown keys, unsafe references and out-of-range values before any write', async () => {
    const { store, data } = fixture()
    const invalid: Array<(item: IndexedConversation) => void> = [
      item => Object.assign(item, { messages: ['mock body'] }),
      item => Object.assign(item.projectFolder, { absolutePath: '/other' }),
      item => Object.assign(item.receipts[0], { prompt: 'mock body' }),
      item => Object.defineProperty(item, 'toJSON', { value: () => ({ body: 'mock body' }) }),
      item => Object.defineProperty(item, 'title', { get: () => 'getter' }),
      item => { item.nativeSessionId = '../transcript' },
      item => { item.nativeSessionId = 'NUL' },
      item => { item.receipts[0].requestId = 'C:\\system' },
      item => { item.title = 'sk-example123456' },
      item => { item.projectPath = '/safe/../other' },
      item => { item.projectPath = 'C:\\work\\.. \\elsewhere' },
      item => { item.projectPath = '\\\\server\\share' },
      item => { item.projectFolder = { ...item.projectFolder, displayName: '/private/dir' } },
      item => { item.createdAt = '2026-02-31T00:00:00.000Z' },
      item => { item.receipts.push({ ...item.receipts[0] }) },
      item => { item.receipts.length = nativeChatIndexLimits.receipts + 1 },
      item => { item.modelId = 'x'.repeat(nativeChatIndexLimits.model + 1) },
      item => Object.assign(item, { permissionMode: 'bypass' }),
      item => Object.assign(item, { lastStopReason: 'secret' }),
    ]
    for (const mutate of invalid) {
      await expect(store.update(xm, draft => {
        const item = conversation()
        mutate(item)
        draft.conversations.push(item)
      })).rejects.toThrow()
    }
    await expect(store.update(xm, draft => { draft.conversations.length = nativeChatIndexLimits.conversations + 1 }))
      .rejects.toMatchObject({ code: 'limit' })
    await expect(store.update(xm, draft => { draft.conversations.push(conversation(), conversation()) }))
      .rejects.toMatchObject({ code: 'invalid' })
    await expect(store.update(xm, draft => { Object.assign(draft.defaults, { unknown: preferences }) }))
      .rejects.toMatchObject({ code: 'invalid' })
    expect(fs.existsSync(data)).toBe(false)
  })

  it('applies the UTF-8 byte budget before creating files even below the row and character limits', async () => {
    const { store, data } = fixture()
    const projectPath = '/' + '文'.repeat(nativeChatIndexLimits.projectPath - 1)
    await expect(store.update(xm, draft => {
      draft.conversations = Array.from({ length: 700 }, (_, index) => ({
        ...conversation(), conversationId: 'c' + index, projectPath, nativeSessionId: null,
      }))
    })).rejects.toMatchObject({ code: 'limit' })
    expect(fs.existsSync(data)).toBe(false)
  })

  it('rejects arbitrary extra default fields without copying their values to an error or to disk', async () => {
    const { store, data } = fixture()
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 18 }), async field => {
      const secret = 'sk-testExampleOnly3456789'
      await expect(store.update(xm, draft => {
        draft.defaults.dsh = { ...preferences, ['extra-' + field]: secret }
      })).rejects.toMatchObject({ code: 'invalid', message: expect.not.stringContaining(secret) })
    }), { numRuns: 12 })
    expect(fs.existsSync(data)).toBe(false)
  })

  it('refuses misplaced, corrupt, missing and oversized records without rolling back to stale receipts', async () => {
    const { store, file, current, backup, save } = fixture()
    await save()
    const original = fs.readFileSync(current, 'utf8')
    await store.update(xm, draft => { draft.defaultProviderId = 'claude' })
    expect(fs.readFileSync(backup, 'utf8')).toBe(original)
    for (const otherOwner of [api, other]) {
      await save(otherOwner)
      fs.copyFileSync(current, file(otherOwner))
      await expect(store.read(otherOwner)).rejects.toMatchObject({ code: 'invalid' })
      await expect(save(otherOwner)).rejects.toMatchObject({ code: 'invalid' })
      expect(fs.readFileSync(file(otherOwner))).toEqual(fs.readFileSync(current))
    }
    for (const value of ['{"secret":"sk-broken', original.replace('codex', 'claude'), ' '.repeat(nativeChatIndexLimits.bytes + 1)]) {
      fs.writeFileSync(current, value)
      const code = value.length > nativeChatIndexLimits.bytes ? 'limit' : 'invalid'
      await expect(store.read(xm)).rejects.toMatchObject({ code, message: expect.not.stringContaining('sk-broken') })
      await expect(save()).rejects.toMatchObject({ code })
      expect(fs.readFileSync(current, 'utf8') === value).toBe(true)
      expect(fs.readFileSync(backup, 'utf8')).toBe(original)
    }
    fs.unlinkSync(current)
    await expect(store.read(xm)).rejects.toMatchObject({ code: 'invalid' })
    await expect(save()).rejects.toMatchObject({ code: 'invalid' })
    expect(fs.existsSync(current)).toBe(false)
  })

  it('does not follow hard links to either copy or a junction beneath a relocated home', async () => {
    const { store, root, file, current, backup, save } = fixture()
    await save()
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    const linked = path.join(outside, 'linked')
    fs.linkSync(current, linked)
    await expect(store.read(xm)).rejects.toMatchObject({ code: 'storage' })
    await expect(save()).rejects.toMatchObject({ code: 'storage' })
    fs.unlinkSync(linked)
    fs.writeFileSync(linked, 'untouched')
    fs.linkSync(linked, backup)
    await expect(store.update(xm, draft => { draft.defaultProviderId = 'claude' })).rejects.toMatchObject({ code: 'storage' })
    expect(fs.readFileSync(linked, 'utf8')).toBe('untouched')
    fs.symlinkSync(outside, path.dirname(path.dirname(file(api))), 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    await expect(store.read(api)).rejects.toThrow()
    await expect(save(api)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual(['linked'])
  })

  it('never overwrites an external change made between reading and replacing the index', async () => {
    const { current, save, store } = fixture()
    await save()
    await expect(store.update(xm, draft => {
      draft.defaultProviderId = 'dsh'
      fs.writeFileSync(current, 'external')
    })).rejects.toMatchObject({ code: 'changed' })
    expect(fs.readFileSync(current, 'utf8')).toBe('external')
  })

  it('keeps damaged backup bytes aside and backs up the verified primary before saving a rename', async () => {
    const { current, backup, store, open } = fixture()
    const item = conversation()
    await store.update(xm, draft => { draft.conversations.push(item) })
    const original = fs.readFileSync(current)
    const damaged = Buffer.from([0x7b, 0x22, 0xff, 0x00])
    fs.writeFileSync(backup, damaged)
    expect(await open().reset(xm)).toBe(false)
    expect(fs.readFileSync(backup)).toEqual(damaged)

    await open().update(xm, draft => { draft.conversations[0].title = '改名后' })
    expect(fs.readFileSync(backup)).toEqual(original)
    const folder = path.dirname(current)
    const kept = fs.readdirSync(folder).filter(name => name.startsWith('index.json.bak.unreadable-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(folder, kept[0]))).toEqual(damaged)
    expect((await open().read(xm)).conversations).toStrictEqual([{ ...item, title: '改名后' }])
  })

  it.each([api, other])('does not treat a backup for $siteId user $userId as damage', async owner => {
    const { current, backup, save, store } = fixture()
    await save()
    const original = fs.readFileSync(current)
    const misplaced = encodeNativeChatIndex(owner, empty)
    fs.writeFileSync(backup, misplaced)
    await expect(store.update(xm, draft => { draft.defaultProviderId = 'dsh' })).rejects.toMatchObject({ code: 'invalid' })
    expect(await store.reset(xm)).toBe(false)
    expect(fs.readFileSync(current)).toEqual(original)
    expect(fs.readFileSync(backup, 'utf8')).toBe(misplaced)
    expect(fs.readdirSync(path.dirname(current)).sort()).toEqual(['index.json', 'index.json.bak'])
  })

  it('keeps the last good primary and a damaged backup intact if the move fails', async () => {
    const { current, backup, save, store } = fixture()
    await save()
    const original = fs.readFileSync(current)
    fs.writeFileSync(backup, '{broken')
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('busy'))
    await expect(store.update(xm, draft => { draft.defaultProviderId = 'dsh' })).rejects.toMatchObject({ code: 'storage' })
    expect(fs.readFileSync(current)).toEqual(original)
    expect(fs.readFileSync(backup, 'utf8')).toBe('{broken')
    expect((await store.read(xm)).defaultProviderId).toBe('codex')
  })

  it.each(['primary', 'backup'])('rechecks the %s before retrying a locked backup move', async changed => {
    const { current, backup, save, store } = fixture()
    await save()
    const original = fs.readFileSync(current, 'utf8')
    fs.writeFileSync(backup, '{broken')
    const external = encodeNativeChatIndex(xm, { ...empty, defaultProviderId: 'claude' })
    vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
      fs.writeFileSync(changed === 'primary' ? current : backup, external)
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })
    await expect(store.update(xm, draft => { draft.defaultProviderId = 'dsh' })).rejects.toMatchObject({ code: 'changed' })
    expect(fs.readFileSync(current, 'utf8')).toBe(changed === 'primary' ? external : original)
    expect(fs.readFileSync(backup, 'utf8')).toBe(changed === 'backup' ? external : '{broken')
    expect(fs.readdirSync(path.dirname(current)).sort()).toEqual(['index.json', 'index.json.bak'])
  })

  it.each(['backup', 'primary'])('can retry after a failed %s write following a damaged backup move', async step => {
    const { current, backup, save, store, open } = fixture()
    await save()
    const original = fs.readFileSync(current, 'utf8')
    const broken = original.replace('codex', 'claude')
    fs.writeFileSync(backup, broken)
    const rename = fs.promises.rename
    const write = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (target === (step === 'backup' ? backup : current)) throw new Error('write failed')
      await rename(source, target)
    })
    await expect(store.update(xm, draft => { draft.defaultProviderId = 'dsh' })).rejects.toMatchObject({ code: 'storage' })
    write.mockRestore()
    expect(fs.readFileSync(current, 'utf8')).toBe(original)
    if (step === 'primary') expect(fs.readFileSync(backup, 'utf8')).toBe(original)
    await open().update(xm, draft => { draft.defaultProviderId = 'dsh' })
    expect((await open().read(xm)).defaultProviderId).toBe('dsh')
    expect(fs.readFileSync(backup, 'utf8')).toBe(original)
    const folder = path.dirname(current)
    const kept = fs.readdirSync(folder).filter(name => name.startsWith('index.json.bak.unreadable-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(folder, kept[0]), 'utf8')).toBe(broken)
  })

  it.each(['backup', 'index', 'verification'])('rolls back a failed %s step and keeps the queue usable', async step => {
    const { store, current, backup, save } = fixture()
    await save()
    await store.update(xm, draft => { draft.defaultProviderId = 'claude' })
    const old = fs.readFileSync(current, 'utf8')
    const older = fs.readFileSync(backup, 'utf8')
    let verify = false
    let failed = false
    const rename = fs.promises.rename
    const read = safeData.readSafeUtf8FileSync
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (!failed && ((step === 'index' && target === current) || (step === 'backup' && target === backup))) {
        failed = true
        throw new Error('fixture failure')
      }
      await rename(source, target)
      if (step === 'verification' && target === current) verify = true
    })
    vi.spyOn(safeData, 'readSafeUtf8FileSync').mockImplementation((file, ...args) => {
      if (verify && !failed && file === current) {
        failed = true
        throw new Error('fixture failure')
      }
      return read(file, ...args)
    })
    await expect(store.update(xm, draft => { draft.defaultProviderId = 'dsh' })).rejects.toMatchObject({ code: 'storage' })
    expect(failed).toBe(true)
    expect(fs.readFileSync(current, 'utf8')).toBe(old)
    expect(fs.readFileSync(backup, 'utf8')).toBe(older)
    expect(fs.readdirSync(path.dirname(current)).filter(name => name.endsWith('.tmp'))).toEqual([])
    await save()
    expect((await store.read(xm)).defaultProviderId).toBe('codex')
  })
})
