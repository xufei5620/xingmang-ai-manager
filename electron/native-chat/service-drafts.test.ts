import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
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

function folderOf({ siteId, userId }: ChatDraftOwner, base = root): string {
  return path.join(base, 'native-chat', 'v1', siteId, `user-${userId}`, 'drafts')
}

/** What a restart would find, the home page first. Null without a single file. */
function readSaved(who = owner, base = root): unknown[] | null {
  const folder = folderOf(who, base)
  try {
    const names = readdirSync(folder).filter((name) => name.endsWith('.json')).sort()
    return names.length === 0 ? null : names.map((name) => JSON.parse(readFileSync(path.join(folder, name), 'utf8')).draft)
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

describe('the files with unsent words', () => {
  it('are written about once a second while somebody types, without waiting for a pause', async () => {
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

  it('are removed soon after the words were sent or deleted', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: null, text: '一句话' })
    await drafts.flush()
    expect(readSaved()).toHaveLength(1)
    await drafts.save(owner, { conversationId: null, text: '' })
    expect(readSaved()).toBeNull()
    expect(await createNativeChatDrafts(root).read(owner)).toEqual([])
  })

  it('count as empty when they are damaged, one by one, and take new words again', async () => {
    const good = { conversationId: 'talk-1', text: '好的一段' }
    await createNativeChatDrafts(root).save(owner, good)
    const home = path.join(folderOf(owner), 'home.json')
    const wrong = [
      '', '{', '[]', '{"version":2,"draft":{"conversationId":null,"text":"a"}}', '{"version":1,"draft":{"conversationId":null,"text":7}}',
      '{"version":1,"draft":{"conversationId":"talk-1","text":"另一处的"}}', '{"version":1,"draft":null}', Buffer.alloc(9 * 1024 * 1024, 0x20),
    ]
    for (const content of wrong) {
      writeFileSync(home, content)
      const drafts = createNativeChatDrafts(root)
      expect(await drafts.read(owner)).toEqual([good])
      // Leaving is no reason to throw away what somebody might still be able to read.
      await drafts.flush()
      expect(statSync(home).size).toBe(Buffer.byteLength(content))
    }
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: null, text: '重新写的' })
    expect(await createNativeChatDrafts(root).read(owner)).toEqual([{ conversationId: null, text: '重新写的' }, good])
  })

  it('are only the ones that were named by this app', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: 'talk-1', text: '写了一半' })
    for (const name of ['talk-..json', 'talk-.json', 'talk-a..b.json', 'desktop.ini', 'home.json.tmp', 'other.json']) writeFileSync(path.join(folderOf(owner), name), '{"version":1,"draft":{"conversationId":"talk-9","text":"x"}}')
    mkdirSync(path.join(folderOf(owner), 'talk-folder.json'))
    expect(await createNativeChatDrafts(root).read(owner)).toEqual([{ conversationId: 'talk-1', text: '写了一半' }])
  })

  describe('while something else holds one', () => {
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

    it('are read a moment later', async () => {
      const release = await holdFile(2)
      expect(await createNativeChatDrafts(root).read(owner)).toEqual([{ conversationId: null, text: '上次写的' }])
      release()
    })

    it('are neither taken for empty nor written over, and are read as soon as it is free', async () => {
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

  it('are said not to be kept when there is no room, and never keep half of a text', async () => {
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

    it('lets go of what was sent, and of nothing the customer has yet to send', async () => {
      const drafts = createNativeChatDrafts(root)
      const home = { conversationId: null, text: '首页写了很久的一大段'.repeat(320) }
      const other = { conversationId: 'talk-2', text: '另一段对话里的' }
      await Promise.all([home, other, { conversationId: 'talk-3', text: '发出去的一句' }].map((draft) => drafts.save(owner, draft)))
      const makeRoom = fillDisk()
      // On its way, which cannot be written down any more; what is on the disk still says it was never sent.
      expect(await drafts.save(owner, { conversationId: 'talk-3', text: '', unconfirmedText: '发出去的一句' })).toEqual({ kept: false, problem: 'not-written' })
      expect(await createNativeChatDrafts(root).read(owner)).toEqual([home, other])
      // It arrived. Letting go of words needs no room.
      expect(await drafts.save(owner, { conversationId: 'talk-3', text: '' })).toEqual({ kept: true })
      expect(await drafts.save(owner, { ...other, text: '' })).toEqual({ kept: true })
      expect(await createNativeChatDrafts(root).read(owner)).toEqual([home])
      makeRoom()
      await drafts.flush()
      expect(readSaved()).toEqual([home])
    })

    it('uses the room that the old words leave at once', async () => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: 'talk-1', text: '发出去的一句' })
      const write = vi.mocked(safeLocalData.writeAtomicSafeUtf8File)
      const real = write.getMockImplementation()!
      write.mockImplementation(async (...input) => {
        if (readSaved()) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        return real(...input)
      })
      const sent = { conversationId: 'talk-1', text: '', unconfirmedText: '发出去的一句' }
      expect(await drafts.save(owner, sent)).toEqual({ kept: true })
      write.mockImplementation(real)
      expect(readSaved()).toEqual([sent])
    })
  })

  it('are not looked for in a folder that leads to somebody else', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(colleague, { conversationId: null, text: '同事写的' })
    await drafts.flush()
    const link = path.dirname(folderOf(owner))
    symlinkSync(path.dirname(folderOf(colleague)), link, 'junction')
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
    const { chat, root: base } = fixture()
    const draft = { conversationId: null, text: '上次写的' }
    await createNativeChatDrafts(base).save(owner, draft)
    const read = vi.mocked(safeLocalData.readSafeUtf8File)
    const real = read.getMockImplementation()!
    read.mockImplementation(async (...input) => {
      if (input[0].endsWith('home.json')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return real(...input)
    })
    expect(await chat.listDrafts()).toMatchObject({ ok: false, error: { code: 'CONVERSATION_READ_FAILED', retryable: true } })
    read.mockImplementation(real)
    expect(take(await chat.listDrafts()).drafts).toEqual([draft])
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
