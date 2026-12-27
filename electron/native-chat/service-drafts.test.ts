import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatDraftOwner } from '../ui-bridge/core/chat-contract'
import * as safeLocalData from '../safe-local-data'
import { createNativeChatDrafts } from './service-drafts'
import { account, cleanUpServices, fixture } from './service.test-support'
import { take } from './service-scope'

vi.mock('../safe-local-data', async (load) => {
  const real = await load<typeof safeLocalData>()
  return { ...real, writeAtomicSafeUtf8File: vi.fn(real.writeAtomicSafeUtf8File), readSafeUtf8File: vi.fn(real.readSafeUtf8File) }
})

const owner: ChatDraftOwner = { siteId: 'xm', userId: 314 }
const colleague: ChatDraftOwner = { siteId: 'xm', userId: 271 }
let root: string

function fileOf({ siteId, userId }: ChatDraftOwner, base = root): string {
  return path.join(base, 'native-chat', 'v1', siteId, `user-${userId}`, 'drafts.json')
}

function readSaved(who = owner, base = root): unknown {
  try {
    return JSON.parse(readFileSync(fileOf(who, base), 'utf8')).drafts
  } catch {
    return null
  }
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, milliseconds) })
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-chat-drafts-')))
  vi.mocked(safeLocalData.writeAtomicSafeUtf8File).mockClear()
})

afterEach(async () => {
  await cleanUpServices()
  rmSync(root, { recursive: true, force: true })
})

describe('the file with unsent words', () => {
  it('is written about once a second while somebody types, without waiting for a pause', async () => {
    const drafts = createNativeChatDrafts(root)
    let text = ''
    const started = Date.now()
    while (Date.now() - started < 1_600) {
      text += '字'
      void drafts.save(owner, { conversationId: null, text })
      await wait(20)
    }
    const writes = vi.mocked(safeLocalData.writeAtomicSafeUtf8File).mock.calls.length
    expect(writes).toBeGreaterThanOrEqual(1)
    expect(writes).toBeLessThanOrEqual(2)
    expect(text.length).toBeGreaterThan(10)
    // Killed right now, all but the last second is on the disk.
    expect(readSaved()).toEqual([{ conversationId: null, text: expect.stringMatching(/^字{5,}$/) }])
    await drafts.flush()
    expect(readSaved()).toEqual([{ conversationId: null, text }])
  })

  it('is removed soon after the words were sent or deleted', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: null, text: '一句话' })
    await drafts.flush()
    expect(readSaved()).toHaveLength(1)
    await drafts.save(owner, { conversationId: null, text: '' })
    await vi.waitFor(() => expect(() => readFileSync(fileOf(owner))).toThrow(), { timeout: 800, interval: 20 })
    expect(await createNativeChatDrafts(root).read(owner)).toEqual([])
  })

  it('counts as empty when it is damaged, and takes new words again', async () => {
    mkdirSync(path.dirname(fileOf(owner)), { recursive: true })
    const wrong = ['', '{', '[]', '{"version":2,"drafts":[]}', '{"version":1,"drafts":[{"conversationId":"../x","text":"a"},{"conversationId":null,"text":7},null]}']
    for (const content of wrong) {
      writeFileSync(fileOf(owner), content)
      expect(await createNativeChatDrafts(root).read(owner)).toEqual([])
    }
    writeFileSync(fileOf(owner), Buffer.alloc(9 * 1024 * 1024, 0x20))
    const drafts = createNativeChatDrafts(root)
    expect(await drafts.read(owner)).toEqual([])
    await drafts.save(owner, { conversationId: null, text: '重新写的' })
    await drafts.flush()
    expect(await createNativeChatDrafts(root).read(owner)).toEqual([{ conversationId: null, text: '重新写的' }])
  })

  describe('while something else holds it', () => {
    const inUse = () => Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' })

    /** Another program has the file open for the next so many attempts. */
    async function holdFile(times: number) {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: null, text: '上次写的' })
      const read = vi.mocked(safeLocalData.readSafeUtf8File)
      const real = read.getMockImplementation()!
      let left = times
      read.mockImplementation(async (...input) => {
        if (left === 0) return real(...input)
        left -= 1
        throw inUse()
      })
      return () => { read.mockImplementation(real) }
    }

    it('is read a moment later', async () => {
      const release = await holdFile(2)
      expect(await createNativeChatDrafts(root).read(owner)).toEqual([{ conversationId: null, text: '上次写的' }])
      release()
    })

    it('is neither taken for empty nor written over, and is read as soon as it is free', async () => {
      const release = await holdFile(Number.POSITIVE_INFINITY)
      const drafts = createNativeChatDrafts(root)
      await expect(drafts.read(owner)).rejects.toThrow()
      await expect(drafts.save(owner, { conversationId: 'talk-1', text: '新写的' })).rejects.toThrow()
      // Neither removing a conversation nor closing the app may fail over it.
      await drafts.forget(owner, ['talk-1'])
      await drafts.flush()
      expect(readSaved()).toEqual([{ conversationId: null, text: '上次写的' }])
      release()
      expect(await drafts.read(owner)).toEqual([{ conversationId: null, text: '上次写的' }])
      await drafts.save(owner, { conversationId: 'talk-1', text: '新写的' })
      expect(readSaved()).toEqual([{ conversationId: null, text: '上次写的' }, { conversationId: 'talk-1', text: '新写的' }])
    })
  })

  it('says when there is no room and never keeps half of a text', async () => {
    const drafts = createNativeChatDrafts(root)
    const long = '长'.repeat(200_000)
    const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => drafts.save(owner, { conversationId: `talk-${index}`, text: long })))
    const taken = answers.filter(({ kept }) => kept).length
    expect(taken).toBeGreaterThan(5)
    expect(taken).toBeLessThan(20)
    expect(answers).toEqual(answers.map((_, index) => index < taken ? { kept: true } : { kept: false, problem: 'no-room' }))
    expect(await drafts.save(owner, { conversationId: null, text: '短的' })).toEqual({ kept: true })
    await drafts.flush()
    const saved = await createNativeChatDrafts(root).read(owner)
    expect(saved).toHaveLength(taken + 1)
    expect(saved.every(({ text }) => text === long || text === '短的')).toBe(true)
  })

  describe('while the disk takes nothing', () => {
    function fillDisk() {
      const write = vi.mocked(safeLocalData.writeAtomicSafeUtf8File)
      const real = write.getMockImplementation()!
      write.mockImplementation(async () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) })
      return () => { write.mockImplementation(real) }
    }

    it('answers that the words are not kept, and that they are as soon as it works again', async () => {
      const drafts = createNativeChatDrafts(root)
      expect(await drafts.save(owner, { conversationId: null, text: '一' })).toEqual({ kept: true })
      expect(readSaved()).toEqual([{ conversationId: null, text: '一' }])
      const makeRoom = fillDisk()
      expect(await drafts.save(owner, { conversationId: null, text: '一二' })).toEqual({ kept: false, problem: 'not-written' })
      // Nothing was sent or deleted: the older half is better than nothing.
      expect(readSaved()).toEqual([{ conversationId: null, text: '一' }])
      makeRoom()
      expect(await drafts.save(owner, { conversationId: null, text: '一二三' })).toEqual({ kept: true })
      expect(readSaved()).toEqual([{ conversationId: null, text: '一二三' }])
    })

    it('gives up the file rather than bring back words that were sent', async () => {
      const drafts = createNativeChatDrafts(root)
      await Promise.all([drafts.save(owner, { conversationId: null, text: '发出去的一句' }), drafts.save(owner, { conversationId: 'talk-1', text: '还没写完' })])
      expect(readSaved()).toHaveLength(2)
      const makeRoom = fillDisk()
      await drafts.save(owner, { conversationId: null, text: '' })
      expect(await createNativeChatDrafts(root).read(owner)).toEqual([])
      makeRoom()
      await drafts.flush()
      expect(readSaved()).toEqual([{ conversationId: 'talk-1', text: '还没写完' }])
    })
  })

  it('does not follow a folder that leads to somebody else', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(colleague, { conversationId: null, text: '同事写的' })
    await drafts.flush()
    const link = path.dirname(fileOf(owner))
    symlinkSync(path.dirname(fileOf(colleague)), link, 'junction')
    const again = createNativeChatDrafts(root)
    expect(await again.read(owner)).toEqual([])
    expect(await again.save(owner, { conversationId: null, text: '自己写的' })).toEqual({ kept: false, problem: 'not-written' })
    expect(readSaved(colleague)).toEqual([{ conversationId: null, text: '同事写的' }])
    unlinkSync(link)
    await again.flush()
    expect(readSaved()).toEqual([{ conversationId: null, text: '自己写的' }])
  })
})

describe('unsent words in the chat service', () => {
  it('keeps those of one person when the next one comes in, and refuses what arrives late', async () => {
    const { chat, switchTo, root: base } = fixture()
    await chat.saveDraft({ owner, conversationId: null, text: '自己写的' })
    const switching = switchTo({ ...colleague, sessionRevision: 7 })
    // Still typing while the switch is on its way: theirs, and kept as theirs.
    expect(await chat.saveDraft({ owner, conversationId: null, text: '自己写的，写完了' })).toEqual({ ok: true, data: { kept: true } })
    await switching
    expect(await chat.saveDraft({ owner, conversationId: null, text: '晚到的' })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await chat.listDrafts())).toEqual({ owner: colleague, maxTextLength: 200_000, drafts: [] })
    await chat.dispose()
    expect(readSaved(owner, base)).toEqual([{ conversationId: null, text: '自己写的，写完了' }])
    expect(readSaved(colleague, base)).toBeNull()
  })

  it('asks to come back later when they cannot be read at the moment', async () => {
    const { chat } = fixture()
    const read = vi.mocked(safeLocalData.readSafeUtf8File)
    const real = read.getMockImplementation()!
    read.mockImplementation(async (...input) => {
      if (input[0].endsWith('drafts.json')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return real(...input)
    })
    expect(await chat.listDrafts()).toMatchObject({ ok: false, error: { code: 'CONVERSATION_READ_FAILED', retryable: true } })
    read.mockImplementation(real)
    expect(take(await chat.listDrafts()).drafts).toEqual([])
  })

  it('has them on the disk before the next person is let in and before the app goes away', async () => {
    const { chat, switchTo, root: base } = fixture()
    await chat.saveDraft({ owner, conversationId: null, text: '第一句' })
    await chat.quiesce()
    expect(readSaved(owner, base)).toEqual([{ conversationId: null, text: '第一句' }])
    // A login that has run out: the page is still there and so is its owner.
    expect(await chat.listDrafts()).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await chat.saveDraft({ owner, conversationId: null, text: '第二句' })).toMatchObject({ ok: true })
    await switchTo({ ...account, sessionRevision: 9 })
    expect(readSaved(owner, base)).toEqual([{ conversationId: null, text: '第二句' }])
    await chat.saveDraft({ owner, conversationId: null, text: '第三句' })
    await chat.dispose()
    expect(readSaved(owner, base)).toEqual([{ conversationId: null, text: '第三句' }])
    expect(await chat.saveDraft({ owner, conversationId: null, text: '关了以后' })).toMatchObject({ ok: false })
  })

  it('lets go of the words of a conversation that was removed and of nothing else', async () => {
    const { chat, create } = fixture()
    const [first, second] = [await create(), await create()]
    for (const conversationId of [null, first, second]) await chat.saveDraft({ owner, conversationId, text: `写给 ${conversationId ?? '首页'}` })
    take(await chat.removeConversation({ conversationId: first }))
    expect(take(await chat.listDrafts()).drafts.map(({ conversationId }) => conversationId)).toEqual([null, second])
  })

  it('keeps what else was chosen by kind and name, and never where it is', async () => {
    const { chat, root: base } = fixture()
    const extras = [
      { kind: 'attachment', name: 'D:\\客户\\王先生\\报价\n单.xlsx' }, { kind: 'skill', name: 'PDF 处理' }, { kind: 'folder', name: '/home/wang/网店' }, { kind: 'folder', name: 'D:\\' },
    ] as const
    await chat.saveDraft({ owner, conversationId: null, text: '整理', extras, unconfirmedText: '上一句', unconfirmedExtras: [extras[1]], unconfirmedRepeats: 3 })
    await chat.saveDraft({ owner, conversationId: 'talk-1', text: '', extras })
    await chat.quiesce()
    const kept = [{
      conversationId: null, text: '整理', unconfirmedText: '上一句', unconfirmedExtras: [extras[1]], unconfirmedRepeats: 3,
      extras: [{ kind: 'attachment', name: '报价 单.xlsx' }, { kind: 'skill', name: 'PDF 处理' }, { kind: 'folder', name: '网店' }, { kind: 'folder', name: '' }],
    }]
    expect(readSaved(owner, base)).toEqual(kept)
    expect(await createNativeChatDrafts(base).read(owner)).toEqual(kept)
  })

  it('takes nothing but words, a conversation and a person', async () => {
    const { chat } = fixture()
    const good = { owner, conversationId: null, text: '好' }
    const wrong: unknown[] = [
      null, {}, { ...good, owner: null }, { ...good, owner: { ...owner, sessionRevision: 6 } }, { ...good, conversationId: '../x' }, { ...good, conversationId: undefined },
      { ...good, text: 7 }, { ...good, text: '长'.repeat(200_001) }, { ...good, unconfirmedText: 7 }, { ...good, path: 'C:\\' },
      { ...good, extras: 'skill' }, { ...good, extras: [{ kind: 'path', name: 'a' }] }, { ...good, extras: [{ kind: 'skill' }] }, { ...good, extras: Array(65).fill({ kind: 'skill', name: 'a' }) },
      { ...good, unconfirmedRepeats: -1 }, { ...good, unconfirmedRepeats: 1.5 }, { ...good, unconfirmedRepeats: '2' },
    ]
    for (const input of wrong) expect(await chat.saveDraft(input as typeof good)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await chat.saveDraft({ ...good, owner: colleague })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await chat.listDrafts()).drafts).toEqual([])
  })
})
