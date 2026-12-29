import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ChatDraft, ChatDraftOwner } from '../ui-bridge/core/chat-contract'
import * as safeLocalData from '../safe-local-data'
import { until } from '../until.test-support'
import { createNativeChatDrafts as createDrafts, type NativeChatDrafts } from './service-drafts'
import { account, cleanUpServices, fixture } from './service.test-support'
import { take } from './service-scope'

vi.mock('../safe-local-data', async (load) => {
  const real = await load<typeof safeLocalData>()
  return {
    ...real, writeAtomicSafeUtf8File: vi.fn(real.writeAtomicSafeUtf8File), readSafeUtf8File: vi.fn(real.readSafeUtf8File), removeSafeDataFile: vi.fn(real.removeSafeDataFile),
  }
})

const owner: ChatDraftOwner = { siteId: 'xm', userId: 314 }
const colleague: ChatDraftOwner = { siteId: 'xm', userId: 271 }
const started: NativeChatDrafts[] = []
let root: string

function createNativeChatDrafts(base: string): NativeChatDrafts {
  const drafts = createDrafts(base)
  started.push(drafts)
  return drafts
}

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

/** What the app finds when it is started again. It looks at a copy, as the first one goes on in the same test and there are never two. */
async function restart(who = owner, base = root): Promise<readonly ChatDraft[]> {
  const copy = mkdtempSync(path.join(root, 'restart-'))
  const saved = path.join(base, 'native-chat')
  if (existsSync(saved)) cpSync(saved, path.join(copy, 'native-chat'), { recursive: true, preserveTimestamps: true })
  return (await createNativeChatDrafts(copy).read(who)).drafts
}

/** The app of an earlier test may still be tidying up in its own folder. That is none of what this one counts. */
function isOfThisTest(file: string): boolean {
  return file.startsWith(root + path.sep)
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
  // One that could not write something down would try again during a later case, and put its own folder back.
  for (const drafts of started.splice(0)) await drafts.flush()
  rmSync(root, { recursive: true, force: true })
})

describe('the files with unsent words', () => {
  it('recovers each sentence once on both sides of a folder move, including before the old file is cleared', async () => {
    const drafts = createNativeChatDrafts(root)
    const attachment = { kind: 'attachment', name: '表.csv' } as const
    const first = { conversationId: 'old', text: '第一句\n第二句', extras: [attachment] }
    const left = { conversationId: 'old', text: '第二句', extras: [attachment] }
    const next = { conversationId: 'new', text: '第一句' }
    const separate = { conversationId: 'other', text: '第一句' }
    const sending = { ...first, folderMove: { to: 'new', text: left.text, extras: left.extras } }
    const receiving = { ...next, folderMove: { from: 'old' } }
    await drafts.save(owner, separate)
    await drafts.save(owner, sending)
    expect(await restart()).toEqual([first, separate])
    const prepared = readFileSync(path.join(folderOf(owner), 'talk-old.json'))
    await drafts.save(owner, receiving)
    expect(await restart()).toEqual([next, left, separate])
    // Replay the exact state between the two atomic writes, before the original was retired.
    writeFileSync(path.join(folderOf(owner), 'talk-old.json'), prepared)
    expect(await restart()).toEqual([next, left, separate])
    expect(await restart(colleague)).toEqual([])
    await drafts.save(owner, left)
    expect(await restart()).toEqual([next, left, separate])
    await drafts.save(owner, first)
    expect(await restart()).toEqual([next, first, separate])
  })

  it('does not drop a pending folder move on a matching sentence or a receipt for another conversation', async () => {
    const drafts = createNativeChatDrafts(root)
    const first = { conversationId: 'old', text: '相同的字' }
    const next = { ...first, conversationId: 'new' }
    const sending = { ...first, folderMove: { to: 'new', text: '' } }
    await drafts.save(owner, sending)
    await drafts.save(owner, { ...next, folderMove: { from: 'other' } })
    expect(await restart()).toEqual([next, first])
    await drafts.save(owner, { ...next, folderMove: { from: 'old' } })
    expect(await restart()).toEqual([next])
  })

  it('does not bring back the old words when the new draft is cleared immediately after a folder move', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: 'old', text: '带走', folderMove: { to: 'new', text: '' } })
    await drafts.save(owner, { conversationId: 'new', text: '带走', folderMove: { from: 'old' } })
    await drafts.save(owner, { conversationId: 'new', text: '' })
    expect(await restart()).toEqual([])
  })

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
    expect(await restart(owner)).toEqual([])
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
      expect(await drafts.read(owner)).toEqual({ drafts: [good] })
      // Leaving is no reason to throw away what somebody might still be able to read.
      await drafts.flush()
      expect(statSync(home).size).toBe(Buffer.byteLength(content))
    }
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: null, text: '重新写的' })
    expect(await restart(owner)).toEqual([{ conversationId: null, text: '重新写的' }, good])
  })

  it('are only the ones that were named by this app', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(owner, { conversationId: 'talk-1', text: '写了一半' })
    for (const name of ['talk-..json', 'talk-.json', 'talk-a..b.json', 'desktop.ini', 'home.json.tmp', 'other.json']) writeFileSync(path.join(folderOf(owner), name), '{"version":1,"draft":{"conversationId":"talk-9","text":"x"}}')
    mkdirSync(path.join(folderOf(owner), 'talk-folder.json'))
    expect(await restart(owner)).toEqual([{ conversationId: 'talk-1', text: '写了一半' }])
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
      expect(await restart(owner)).toEqual([{ conversationId: null, text: '上次写的' }])
      release()
    })

    it('are neither taken for empty nor written over, and are read as soon as it is free', async () => {
      const release = await holdFile(Number.POSITIVE_INFINITY)
      const drafts = createNativeChatDrafts(root)
      expect(await drafts.read(owner)).toEqual({ drafts: [], unread: [null] })
      await expect(drafts.save(owner, { conversationId: null, text: '新写的' })).rejects.toThrow()
      // The rest goes on, and so does leaving.
      expect(await drafts.save(owner, { conversationId: 'talk-1', text: '新写的' })).toEqual({ kept: true })
      await drafts.flush()
      expect(readSaved()).toEqual([{ conversationId: null, text: '上次写的' }, { conversationId: 'talk-1', text: '新写的' }])
      release()
      expect(await drafts.read(owner)).toEqual({ drafts: [{ conversationId: null, text: '上次写的' }, { conversationId: 'talk-1', text: '新写的' }] })
      expect(await drafts.save(owner, { conversationId: null, text: '上次写的，写完了' })).toEqual({ kept: true })
    })

    it('hold back none of the others', async () => {
      const drafts = createNativeChatDrafts(root)
      await Promise.all(['talk-1', 'talk-2', 'talk-3'].map((conversationId) => drafts.save(owner, { conversationId, text: conversationId })))
      const read = vi.mocked(safeLocalData.readSafeUtf8File)
      const real = read.getMockImplementation()!
      read.mockImplementation(async (...input) => {
        if (input[0].endsWith('talk-2.json')) throw inUse()
        return real(...input)
      })
      const again = createNativeChatDrafts(root)
      const [first, , third] = ['talk-1', 'talk-2', 'talk-3'].map((conversationId) => ({ conversationId, text: conversationId }))
      expect(await again.read(owner)).toEqual({ drafts: [first, third], unread: ['talk-2'] })
      // Its conversation is removed meanwhile: the words go as well, seen or not.
      await again.forget(owner, ['talk-2'])
      await again.flush()
      read.mockImplementation(real)
      expect(readSaved()).toEqual([first, third])
    })
  })

  describe('that are still being typed while something else holds their file', () => {
    const inUse = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    const [older, newer, newest] = ['旧的一半', '改成一整段新的', '改成一整段新的，再添一句']

    /** Neither changes nor goes, with what the system answers. */
    function hold(names: readonly string[], refusal: () => Error = inUse) {
      const files = names.map((name) => path.join(folderOf(owner), name))
      const [write, remove] = [vi.mocked(safeLocalData.writeAtomicSafeUtf8File), vi.mocked(safeLocalData.removeSafeDataFile)]
      const [realWrite, realRemove] = [write.getMockImplementation()!, remove.getMockImplementation()!]
      write.mockImplementation(async (...input) => {
        if (files.includes(input[0])) throw refusal()
        return realWrite(...input)
      })
      remove.mockImplementation(async (...input) => {
        if (files.includes(input[0])) throw inUse()
        return realRemove(...input)
      })
      function release() {
        write.mockImplementation(realWrite)
        remove.mockImplementation(realRemove)
      }
      onTestFinished(release)
      return release
    }

    it('keeps the original through a refused folder move and never retries the refused copy', async () => {
      const drafts = createNativeChatDrafts(root)
      const first = { conversationId: 'old', text: older }
      await drafts.save(owner, { ...first, folderMove: { to: 'new', text: '' } })
      const release = hold(['talk-new.json', 'after-talk-new.json'])
      const result = await drafts.save(owner, { conversationId: 'new', text: older, folderMove: { from: 'old' } })
      expect(result).toEqual({ kept: false, problem: 'not-written', cause: 'in-use' })
      expect(await restart()).toEqual([first])
      release()
      await drafts.flush()
      expect(await restart()).toEqual([first])
    })

    it('keeps the later sentence if the disk fills after the folder move receipt is written', async () => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: 'old', text: older + '\n' + newer, folderMove: { to: 'new', text: newer } })
      // Deleting still works on a full disk. Neither replacement could be written afterwards.
      const write = vi.mocked(safeLocalData.writeAtomicSafeUtf8File)
      const real = write.getMockImplementation()!
      write.mockImplementation(async (...args) => {
        if (isOfThisTest(args[0]) && args[0].endsWith('talk-old.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return real(...args)
      })
      try {
        expect(await drafts.save(owner, { conversationId: 'new', text: older, folderMove: { from: 'old' } })).toEqual({ kept: true })
      } finally {
        write.mockImplementation(real)
      }
      expect(await restart()).toEqual([{ conversationId: 'new', text: older }, { conversationId: 'old', text: newer }])
    })

    it('recovers the two sides of a folder move when the source could not be updated', async () => {
      const drafts = createNativeChatDrafts(root)
      const extra = { kind: 'attachment', name: '同名.csv' } as const
      await drafts.save(owner, { conversationId: 'old', text: older + '\n' + newer, extras: [extra], folderMove: { to: 'new', text: newer, extras: [extra] } })
      const release = hold(['talk-old.json', 'after-talk-old.json'])
      expect(await drafts.save(owner, { conversationId: 'new', text: older, extras: [extra], folderMove: { from: 'old' } })).toEqual({ kept: true })
      expect(readSaved()).toHaveLength(2)
      release()
      expect(await restart()).toEqual([
        { conversationId: 'new', text: older, extras: [extra] },
        { conversationId: 'old', text: newer, extras: [extra] },
      ])
    })

    it.each([['the home page', null, 'home.json'], ['a conversation', 'talk-1', 'talk-talk-1.json']])('are there after a restart, and in one file again once it lets go: %s', async (_, conversationId, name) => {
      const drafts = createNativeChatDrafts(root)
      const say = (text: string) => ({ conversationId, text })
      await drafts.save(owner, say(older))
      const release = hold([name])
      expect(await drafts.save(owner, say(newer))).toEqual({ kept: true })
      expect(await drafts.read(owner)).toEqual({ drafts: [say(newer)] })
      expect(await restart()).toEqual([say(newer)])
      // The app is opened again while it is still held, and the customer goes on.
      const again = createNativeChatDrafts(root)
      expect(await again.read(owner)).toEqual({ drafts: [say(newer)] })
      expect(await again.save(owner, say(newest))).toEqual({ kept: true })
      expect(await restart()).toEqual([say(newest)])
      release()
      await again.flush()
      expect(readdirSync(folderOf(owner))).toEqual([name])
      expect(readSaved()).toEqual([say(newest)])
    })

    it('keeps both home parts in the second file and when moving back to the first', async () => {
      const drafts = createNativeChatDrafts(root)
      const saved = { conversationId: null, text: '原'.repeat(199_998) }
      await drafts.save(owner, saved)
      const release = hold(['home.json'])
      const merged = { ...saved, homeOverflow: '新字' }
      expect(await drafts.save(owner, merged)).toEqual({ kept: true })
      expect((await restart())[0]?.homeOverflow).toBe('新字')
      release()
      await drafts.flush()
      expect(readSaved()).toEqual([merged])
    })

    it('are on the disk when the customer closes the app right away', async () => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: null, text: older })
      hold(['home.json'])
      void drafts.save(owner, { conversationId: null, text: newer })
      await wait(0)
      await drafts.flush()
      expect(await restart()).toEqual([{ conversationId: null, text: newer }])
    })

    it('are the older ones once more when the customer goes back to those, and gone when deleted', async () => {
      const drafts = createNativeChatDrafts(root)
      const say = (text: string) => ({ conversationId: null, text })
      await drafts.save(owner, say(older))
      hold(['home.json'])
      await drafts.save(owner, say(newer))
      expect(await drafts.save(owner, say(older))).toEqual({ kept: true })
      expect(await restart()).toEqual([say(older)])
      await drafts.save(owner, say(newer))
      expect(await drafts.save(owner, say(''))).toEqual({ kept: true })
      expect(await restart()).toEqual([])
    })

    it('are said not to be kept when the second file is held as well, and the older half stays', async () => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: null, text: older })
      const release = hold(['home.json', 'after-home.json'], () => new Error('写入被系统占用', { cause: Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }) }))
      expect(await drafts.save(owner, { conversationId: null, text: newer })).toEqual({ kept: false, problem: 'not-written', cause: 'in-use' })
      expect(await restart()).toEqual([{ conversationId: null, text: older }])
      release()
      expect(await drafts.save(owner, { conversationId: null, text: newest })).toEqual({ kept: true })
      expect(await restart()).toEqual([{ conversationId: null, text: newest }])
    })

    it('are said not to be kept for want of room when that is what the second file needs', async () => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: null, text: older })
      hold(['home.json'])
      expect(await drafts.save(owner, { conversationId: null, text: newer })).toEqual({ kept: true })
      hold(['after-home.json'], () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
      expect(await drafts.save(owner, { conversationId: null, text: newest })).toEqual({ kept: false, problem: 'not-written', cause: 'disk-full' })
      // Not the newest, and not the oldest either.
      expect(await restart()).toEqual([{ conversationId: null, text: newer }])
    })

    it.each([false, true])('count the entire second file in the UTF-8 read budget and keep the last readable copy (another draft: %s)', async (another) => {
      const drafts = createNativeChatDrafts(root)
      const other = { conversationId: null, text: '首页' }
      const name = 'talk-talk-1.json'
      if (another) await drafts.save(owner, other)
      await drafts.save(owner, { conversationId: 'talk-1', text: older })
      const release = hold([name])
      const item = { modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, retryText: '字'.repeat(199_000) }
      const last = { ...item, retryText: '' }
      const draft = { conversationId: 'talk-1', text: '', heldQuestions: [...Array(14).fill(item), last] }
      const room = 8 * 1024 * 1024 - (another ? statSync(path.join(folderOf(owner), 'home.json')).size : 0)
      const left = room - Buffer.byteLength(JSON.stringify({ version: 1, draft, instead: '0'.repeat(64) })) - 1
      last.retryText = 'x'.repeat(left)
      expect(await drafts.save(owner, draft)).toEqual({ kept: true })
      const aside = path.join(folderOf(owner), 'after-' + name)
      expect(statSync(aside).size).toBe(room)
      const recoveredLength = async () => (await restart()).find(row => row.conversationId === draft.conversationId)?.heldQuestions?.at(-1)?.retryText.length
      expect(await recoveredLength()).toBe(left)

      last.retryText += 'x'
      expect(await drafts.save(owner, draft)).toEqual({ kept: false, problem: 'not-written', cause: 'in-use' })
      expect(statSync(aside).size).toBe(room)
      expect(await recoveredLength()).toBe(left)
      if (!another) expect(await drafts.save(owner, other)).toEqual({ kept: false, problem: 'no-room' })
      release()
      await drafts.flush()
      if (!another) expect(await drafts.save(owner, other)).toEqual({ kept: true })
      expect(await recoveredLength()).toBe(left + 1)
    })

    /** The last of fifteen questions fills every remaining byte. */
    function fillRemainingBytes(bytes: number) {
      const item = { modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, retryText: '字'.repeat(199_000) }
      const last = { ...item, retryText: '' }
      const second = { conversationId: 'talk-2', text: '', heldQuestions: [...Array.from({ length: 14 }, () => item), last] }
      last.retryText = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ version: 1, draft: second })) - 1)
      return second
    }

    /** The first conversation needs a second file. */
    async function fillWithTwoDrafts() {
      const drafts = createNativeChatDrafts(root)
      const first = { conversationId: 'talk-1', text: '甲' }
      await drafts.save(owner, { ...first, text: '旧' })
      const release = hold(['talk-talk-1.json'])
      expect(await drafts.save(owner, first)).toEqual({ kept: true })
      const aside = path.join(folderOf(owner), 'after-talk-talk-1.json')
      expect(statSync(aside).size).toBe(140)

      const second = fillRemainingBytes(8 * 1024 * 1024 - 140)
      const last = second.heldQuestions.at(-1)!
      const more = { ...second, heldQuestions: [...second.heldQuestions.slice(0, -1), { ...last, retryText: last.retryText + 'x' }] }
      const file = path.join(folderOf(owner), 'talk-talk-2.json')
      return { drafts, first, second, more, file, aside, release }
    }

    /** Directory order is not guaranteed, including where the second file comes relative to the first. */
    async function readInOrder(drafts: NativeChatDrafts, reverse: boolean) {
      const readdir = fs.promises.readdir
      const list = vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(async (...args) => {
        const names = (await readdir(...args)).sort()
        return reverse ? names.reverse() : names
      })
      try {
        return await drafts.read(owner)
      } finally {
        list.mockRestore()
      }
    }

    it('reads the short replacement in either order even when the obsolete original no longer fits', async () => {
      const drafts = createNativeChatDrafts(root)
      const name = 'talk-talk-1.json'
      const file = path.join(folderOf(owner), name)
      const first = { conversationId: 'talk-1', text: '改短的稿' }
      const second = fillRemainingBytes(8 * 1024 * 1024 - 149)
      await drafts.save(owner, { ...first, text: '旧'.repeat(800) })
      expect(statSync(file).size).toBe(2_460)
      const release = hold([name])
      expect(await drafts.save(owner, first)).toEqual({ kept: true })
      expect(statSync(path.join(folderOf(owner), 'after-' + name)).size).toBe(149)
      expect(await drafts.save(owner, second)).toEqual({ kept: true })
      const again = createNativeChatDrafts(root)
      const found = await readInOrder(again, true)
      expect(found.unread).toBeUndefined()
      expect(found.drafts).toEqual([second, first])
      expect(await again.save(owner, { conversationId: null, text: '新稿' })).toEqual({ kept: false, problem: 'no-room' })
      expect(await readInOrder(createNativeChatDrafts(root), false)).toEqual({ drafts: [first, second] })
      release()
      const reopened = createNativeChatDrafts(root)
      expect(await readInOrder(reopened, true)).toEqual({ drafts: [second, first] })
      await reopened.flush()
      expect(readSaved()).toEqual([first, second])
    })

    it('checks every chunk of a legacy original before accepting its short replacement', async () => {
      const folder = folderOf(owner)
      mkdirSync(folder, { recursive: true })
      const file = path.join(folder, 'talk-talk-1.json')
      const first = { conversationId: 'talk-1', text: '改短的稿' }
      const second = fillRemainingBytes(8 * 1024 * 1024 - 149)
      const old = { ...first, heldQuestions: second.heldQuestions.slice(0, 2), unconfirmedText: '旧' }
      const original = JSON.stringify({ version: 1, draft: old }) + '\n'
      expect(Buffer.byteLength(original)).toBeGreaterThan(1024 * 1024)
      const instead = createHash('sha256').update(original).digest('hex')
      writeFileSync(path.join(folder, 'after-talk-talk-1.json'), JSON.stringify({ version: 1, draft: first, instead }) + '\n')
      writeFileSync(path.join(folder, 'talk-talk-2.json'), JSON.stringify({ version: 1, draft: second }) + '\n')
      const changed = original.replace('旧', '新')
      writeFileSync(file, changed)
      const again = createNativeChatDrafts(root)
      expect(await readInOrder(again, true)).toEqual({ drafts: [second], unread: [first.conversationId] })
      await expect(again.save(owner, first)).rejects.toThrow('unread')
      await again.flush()
      expect(readFileSync(file, 'utf8')).toBe(changed)
      writeFileSync(file, original)
      expect(await again.read(owner)).toEqual({ drafts: [second, first] })
    })

    it('does not treat a malformed pending send as a deletion of the old v1 draft', async () => {
      const folder = folderOf(owner)
      mkdirSync(folder, { recursive: true })
      const first = { conversationId: 'talk-1', text: '', unconfirmedText: '旧版已发送的稿', unconfirmedRepeats: 3 }
      const original = JSON.stringify({ version: 1, draft: first }) + '\n'
      const instead = createHash('sha256').update(original).digest('hex')
      writeFileSync(path.join(folder, 'talk-talk-1.json'), original)
      const invalid = [first.conversationId, '错误的备用稿', Number.MAX_SAFE_INTEGER + 1, {}]
      writeFileSync(path.join(folder, 'after-talk-talk-1.json'), JSON.stringify({ version: 1, draft: invalid, instead }) + '\n')
      const again = createNativeChatDrafts(root)
      expect(await again.read(owner)).toEqual({ drafts: [first] })
      await again.flush()
      expect(readSaved()).toEqual([first])
    })

    it('never accepts an unchecked replacement of a primary beyond the absolute file limit', async () => {
      const folder = folderOf(owner)
      mkdirSync(folder, { recursive: true })
      const file = path.join(folder, 'talk-talk-1.json')
      const replacement = { conversationId: 'talk-1', text: '无法核对的备用稿' }
      writeFileSync(file, Buffer.alloc(8 * 1024 * 1024 + 1, 0x20))
      writeFileSync(path.join(folder, 'after-talk-talk-1.json'), JSON.stringify({ version: 1, draft: replacement, instead: '0'.repeat(64) }) + '\n')
      const again = createNativeChatDrafts(root)
      expect(await again.read(owner)).toEqual({ drafts: [], unread: [replacement.conversationId] })
      await again.flush()
      expect(statSync(file).size).toBe(8 * 1024 * 1024 + 1)
    })

    it.each([0, 18])('marks the same words as awaiting confirmation with just %i bytes to spare', async spare => {
      const drafts = createNativeChatDrafts(root)
      const first = { conversationId: 'talk-1', text: '送出但没有确认' }
      const sent = { conversationId: first.conversationId, text: '', unconfirmedText: first.text }
      const file = path.join(folderOf(owner), 'talk-talk-1.json')
      await drafts.save(owner, first)
      const available = statSync(file).size + spare
      const second = fillRemainingBytes(8 * 1024 * 1024 - available)
      expect(await drafts.save(owner, second)).toEqual({ kept: true })
      expect(await drafts.save(owner, sent)).toEqual({ kept: true })
      expect(statSync(file).size).toBeLessThanOrEqual(available)
      const again = createNativeChatDrafts(root)
      expect(await readInOrder(again, true)).toEqual({ drafts: [second, sent] })
      const retry = { modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, retryText: first.text }
      expect(await again.save(owner, { ...sent, unconfirmedText: undefined, continuation: retry })).toEqual({ kept: false, problem: 'no-room' })
      expect(await again.save(owner, { conversationId: null, text: '新稿' })).toEqual({ kept: false, problem: 'no-room' })
      await again.flush()
      expect(await restart()).toEqual([sent, second])
    })

    it.each([false, true])('keeps the held questions, attachment names and repeat count with an unconfirmed send on a full shelf (earlier send unconfirmed: %s)', async unconfirmed => {
      const drafts = createNativeChatDrafts(root)
      const extras = [{ kind: 'attachment', name: '文档.pdf' }, { kind: 'skill', name: '审阅' }] as const
      const heldQuestions = [{ modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, retryText: '前一句', retryExtras: extras, ...(unconfirmed && { unconfirmed }) }]
      const first = { conversationId: 'talk-1', text: '这句没确认', extras, heldQuestions }
      const sent = { conversationId: first.conversationId, text: '', unconfirmedText: first.text, unconfirmedExtras: extras, heldQuestions, unconfirmedRepeats: Number.MAX_SAFE_INTEGER }
      await drafts.save(owner, first)
      const available = statSync(path.join(folderOf(owner), 'talk-talk-1.json')).size
      const second = fillRemainingBytes(8 * 1024 * 1024 - available)
      expect(await drafts.save(owner, second)).toEqual({ kept: true })
      expect(await drafts.save(owner, sent)).toEqual({ kept: true })
      if (unconfirmed) {
        const stored = JSON.parse(readFileSync(path.join(folderOf(owner), 'talk-talk-1.json'), 'utf8'))
        expect(stored.draft[3].heldQuestions[0]).toEqual({ ...heldQuestions[0], unconfirmed: undefined, dismissed: true })
      }
      expect(await restart()).toEqual([sent, second])
    })

    it('keeps the last complete draft when one extra byte would exceed the combined limit', async () => {
      const { drafts, first, second, more, file, release } = await fillWithTwoDrafts()
      expect(await drafts.save(owner, second)).toEqual({ kept: true })
      expect(statSync(file).size).toBe(8_388_468)
      const again = createNativeChatDrafts(root)
      expect(await readInOrder(again, false)).toEqual({ drafts: [first, second] })
      expect(await again.save(owner, more)).toEqual({ kept: false, problem: 'no-room' })
      await again.flush()
      expect(existsSync(file)).toBe(true)
      expect(await again.read(owner)).toEqual({ drafts: [first, second] })
      release()
      await again.flush()
      for (const reverse of [true, false]) {
        const reopened = createNativeChatDrafts(root)
        expect(await readInOrder(reopened, reverse)).toEqual({ drafts: reverse ? [second, first] : [first, second] })
        await reopened.flush()
      }
    })

    it.each([false, true])('reports an older draft beyond the remaining budget and refuses to overwrite it (reverse: %s)', async reverse => {
      const { drafts, first, more, file, aside, release } = await fillWithTwoDrafts()
      // A previous version counted only the draft inside the second file, without its replacement marker.
      const previous = JSON.stringify({ version: 1, draft: more }) + '\n'
      writeFileSync(file, previous)
      expect(statSync(file).size).toBe(8_388_469)
      const again = createNativeChatDrafts(root)
      const found = await readInOrder(again, reverse)
      const unread = reverse ? first.conversationId : more.conversationId
      expect(found.unread).toEqual([unread])
      expect(found.drafts).toEqual([reverse ? more : first])
      await expect(again.save(owner, { conversationId: unread, text: '新的一行' })).rejects.toThrow('unread')
      await again.flush()
      expect(readFileSync(file, 'utf8') === previous).toBe(true)
      expect(statSync(aside).size).toBe(140)
      release()
      await drafts.flush()
      // Once the first file can replace its fallback, both fit again in either order.
      expect(await readInOrder(createNativeChatDrafts(root), reverse)).toEqual({ drafts: reverse ? [more, first] : [first, more] })
    })

    it('keeps only the chosen names alongside a held question across a restart while its file is in use', async () => {
      const drafts = createNativeChatDrafts(root)
      const held = { modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, retryText: '原问题' }
      const talk = { conversationId: 'talk-1', text: '', heldQuestions: [held] }
      await drafts.save(owner, talk)
      const release = hold(['talk-talk-1.json'])
      const extras = [{ kind: 'attachment', name: '合同.pdf' }, { kind: 'skill', name: '整理合同' }] as const
      expect(await drafts.save(owner, { ...talk, extras: [{ ...extras[0], name: 'D:\\临时\\合同.pdf' }, extras[1]] })).toEqual({ kept: true })
      expect(await restart()).toEqual([{ ...talk, extras }])
      release()
      await drafts.flush()
      expect(await restart()).toEqual([{ ...talk, extras }])
    })

    it('are said not to be kept without a reason when nothing at all may be put into the folder', async () => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: null, text: older })
      hold(['home.json', 'after-home.json'], () => Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' }))
      expect(await drafts.save(owner, { conversationId: null, text: newer })).toEqual({ kept: false, problem: 'not-written' })
    })

    it('stay on the home page when the same words were sent before that, and nobody could confirm it', async () => {
      const drafts = createNativeChatDrafts(root)
      const unconfirmed = { conversationId: 'talk-1', text: '', unconfirmedText: newer }
      await drafts.save(owner, { conversationId: null, text: older })
      await wait(20)
      await drafts.save(owner, unconfirmed)
      await wait(20)
      hold(['home.json'])
      expect(await drafts.save(owner, { conversationId: null, text: newer })).toEqual({ kept: true })
      expect(await restart()).toEqual([{ conversationId: null, text: newer }, unconfirmed])
    })

    // The real thing, as the answers above are only what this test says the system would give.
    it.runIf(process.platform === 'win32').each([['reading it only', 'Read'], ['nothing at all', 'None']])('are there after a restart when another program allows %s', async (_, share) => {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: null, text: older })
      const script = "$held = [IO.File]::Open($env:XM_TEST_HELD, 'Open', 'Read', $env:XM_TEST_SHARE); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $held.Close()"
      const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const other = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, XM_TEST_HELD: path.join(folderOf(owner), 'home.json'), XM_TEST_SHARE: share }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      })
      onTestFinished(() => { other.kill() })
      const gone = once(other, 'exit')
      await Promise.race([once(other.stdout, 'data'), gone.then(() => { throw new Error('it never held the file') })])
      const answers = [await drafts.save(owner, { conversationId: null, text: newer }), await drafts.save(owner, { conversationId: null, text: newest })]
      other.stdin.end('\n')
      await gone
      expect(await restart()).toEqual([{ conversationId: null, text: newest }])
      expect(answers).toEqual([{ kept: true }, { kept: true }])
      await drafts.flush()
      expect(readdirSync(folderOf(owner))).toEqual(['home.json'])
      expect(readSaved()).toEqual([{ conversationId: null, text: newest }])
    })
  })

  describe('while something else will not let them change or go', () => {
    const sent = { conversationId: 'talk-1', text: '', unconfirmedText: '发出去的一句' }

    /** Another program holds the file, for so many attempts to take it away. */
    async function holdFile(times = Number.POSITIVE_INFINITY) {
      const drafts = createNativeChatDrafts(root)
      await drafts.save(owner, { conversationId: 'talk-1', text: '发出去的一句' })
      const held = path.join(folderOf(owner), 'talk-talk-1.json')
      const inUse = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      const [write, remove] = [vi.mocked(safeLocalData.writeAtomicSafeUtf8File), vi.mocked(safeLocalData.removeSafeDataFile)]
      const [realWrite, realRemove] = [write.getMockImplementation()!, remove.getMockImplementation()!]
      let left = times
      write.mockImplementation(async (...input) => {
        if (input[0] === held && left > 0) throw inUse()
        return realWrite(...input)
      })
      remove.mockImplementation(async (...input) => {
        if (input[0] === held && left > 0) {
          left -= 1
          throw inUse()
        }
        return realRemove(...input)
      })
      const release = () => {
        write.mockImplementation(realWrite)
        remove.mockImplementation(realRemove)
      }
      return { drafts, held, release }
    }

    /** The one beside it is held this time. */
    function holdSecondFile(held: string) {
      const [write, remove] = [vi.mocked(safeLocalData.writeAtomicSafeUtf8File), vi.mocked(safeLocalData.removeSafeDataFile)]
      const [realWrite, realRemove] = [write.getMockImplementation()!, remove.getMockImplementation()!]
      const inUse = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      write.mockImplementation(async (...input) => {
        if (input[0] !== held) throw inUse()
        return realWrite(...input)
      })
      remove.mockImplementation(async (...input) => {
        if (input[0] !== held) throw inUse()
        return realRemove(...input)
      })
      return { restore() { write.mockImplementation(realWrite); remove.mockImplementation(realRemove) } }
    }

    it('are taken away as soon as it lets go', async () => {
      const { drafts, release } = await holdFile(3)
      expect(await drafts.save(owner, { conversationId: 'talk-1', text: '' })).toEqual({ kept: true })
      release()
      expect(readdirSync(folderOf(owner))).toEqual([])
    })

    it('are not offered again after a restart, however often, and leave nothing behind in the end', async () => {
      const { drafts, release } = await holdFile()
      expect(await drafts.save(owner, sent)).toEqual({ kept: true })
      expect(readdirSync(folderOf(owner))).toHaveLength(2)
      expect(await restart()).toEqual([sent])
      const again = createNativeChatDrafts(root)
      await again.read(owner)
      expect(await again.save(owner, { conversationId: 'talk-1', text: '' })).toEqual({ kept: true })
      expect(await restart()).toEqual([])
      const next = { conversationId: 'talk-1', text: '下一句' }
      expect(await again.save(owner, next)).toEqual({ kept: true })
      await again.flush()
      expect(await restart()).toEqual([next])
      release()
      await again.flush()
      expect(readdirSync(folderOf(owner))).toEqual(['talk-talk-1.json'])
      expect(readSaved()).toEqual([next])
    })

    const besideOf = (held: string) => path.join(path.dirname(held), `after-${path.basename(held)}`)

    it('are never put down as gone while they are still there, however often it is tried', async () => {
      const { drafts, held, release } = await holdFile()
      await drafts.save(owner, sent)
      const write = vi.mocked(safeLocalData.writeAtomicSafeUtf8File)
      write.mockClear()
      await drafts.flush()
      release()
      expect(write.mock.calls.filter(([file]) => file === besideOf(held))).toEqual([])
    })

    describe('and the app was killed before it had tidied up', () => {
      const second = { conversationId: 'talk-1', text: '第二句' }
      const none = { conversationId: 'talk-1', text: '' }

      it('are not offered again when the next ones have been sent as well', async () => {
        const { drafts, held, release } = await holdFile()
        await drafts.save(owner, none)
        await drafts.save(owner, second)
        const beside = readFileSync(besideOf(held))
        release()
        await drafts.flush()
        writeFileSync(besideOf(held), beside)
        const again = createNativeChatDrafts(root)
        expect(await again.read(owner)).toEqual({ drafts: [second] })
        await again.save(owner, none)
        await again.flush()
        expect(await restart()).toEqual([])
        expect(readdirSync(folderOf(owner))).toEqual([])
      })

      it('are kept when the customer writes the very same words again', async () => {
        const { drafts, held, release } = await holdFile()
        await drafts.save(owner, none)
        const beside = readFileSync(besideOf(held))
        release()
        await drafts.save(owner, second)
        await drafts.flush()
        writeFileSync(besideOf(held), beside)
        const again = createNativeChatDrafts(root)
        expect(await again.read(owner)).toEqual({ drafts: [second] })
        await again.save(owner, none)
        const same = { conversationId: 'talk-1', text: '发出去的一句' }
        await again.save(owner, same)
        await again.flush()
        expect(await restart()).toEqual([same])
      })

      it('are not offered again when only the second file is left', async () => {
        const { drafts, held, release } = await holdFile()
        await drafts.save(owner, none)
        await drafts.save(owner, second)
        release()
        const remove = vi.mocked(safeLocalData.removeSafeDataFile)
        const real = remove.getMockImplementation()!
        remove.mockImplementation(async (...input) => {
          if (input[0] === besideOf(held)) throw new Error('killed')
          return real(...input)
        })
        await drafts.save(owner, none)
        remove.mockImplementation(real)
        expect(readdirSync(folderOf(owner))).toEqual([path.basename(besideOf(held))])
        expect(await restart()).toEqual([])
      })
    })

    describe('or the second one either', () => {
      const [first, second, none] = ['发出去的一句', '第二句', ''].map((text) => ({ conversationId: 'talk-1', text }))

      /** Other programs hold what is named in here: the file, the second one, or the file for a write only. With 'briefly' they all let go once the second one has refused. */
      function holdSome() {
        const main = path.join(folderOf(owner), 'talk-talk-1.json')
        const names = new Map([[main, 'file'], [path.join(folderOf(owner), 'after-talk-talk-1.json'), 'second']])
        const held = new Set<string>()
        const seen: (readonly ChatDraft[])[] = []
        const [write, remove] = [vi.mocked(safeLocalData.writeAtomicSafeUtf8File), vi.mocked(safeLocalData.removeSafeDataFile)]
        const [realWrite, realRemove] = [write.getMockImplementation()!, remove.getMockImplementation()!]
        const step = async (file: string, isWrite: boolean, take: () => Promise<void>) => {
          const name = names.get(file)
          // What a restart does to its own copy.
          if (!name) return take()
          if (held.has(name) || (isWrite && name === 'file' && held.has('writing'))) {
            if (name === 'second' && held.has('briefly')) held.clear()
            throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
          }
          await take()
          seen.push(await restart())
        }
        write.mockImplementation((...input) => step(input[0], true, () => realWrite(...input)))
        remove.mockImplementation((...input) => step(input[0], false, () => realRemove(...input)))
        onTestFinished(() => {
          write.mockImplementation(realWrite)
          remove.mockImplementation(realRemove)
        })
        return { held, seen }
      }

      it('show an unconfirmed send within two seconds after both files are released', async () => {
        const drafts = createNativeChatDrafts(root)
        const { held, seen } = holdSome()
        await drafts.save(owner, first)
        held.add('file')
        held.add('second')
        expect(await drafts.save(owner, sent)).toEqual({ kept: false, problem: 'not-written', cause: 'in-use' })
        expect(await restart()).toEqual([first])
        held.clear()
        // No new keystroke or flush. Each successful write in holdSome records what a restart sees.
        await vi.waitFor(() => expect(seen).toContainEqual([sent]), { timeout: 2_000 })
        expect(await restart()).toEqual([sent])
      })

      it('are not said to be settled while a restart would offer them again', async () => {
        const drafts = createNativeChatDrafts(root)
        const { held } = holdSome()
        await drafts.save(owner, first)
        held.add('file')
        expect(await drafts.save(owner, none)).toEqual({ kept: true })
        held.delete('file')
        held.add('second')
        await drafts.save(owner, second)
        held.add('file')
        // These went as well, and neither file can say so.
        expect(await drafts.save(owner, none)).toEqual({ kept: false, problem: 'not-written', cause: 'in-use' })
        expect(await restart()).toEqual([second])
        held.delete('second')
        expect(await drafts.save(owner, none)).toEqual({ kept: true })
        expect(await restart()).toEqual([])
        held.clear()
        await drafts.flush()
        expect(readdirSync(folderOf(owner))).toEqual([])
      })

      it('are never replaced by nothing, or by older ones, at any moment', async () => {
        const drafts = createNativeChatDrafts(root)
        const { held, seen } = holdSome()
        await drafts.save(owner, first)
        // The file is let go of after a write was refused and before it is taken away.
        held.add('writing')
        expect(await drafts.save(owner, sent)).toEqual({ kept: true })
        const more = { ...sent, text: '接着写' }
        expect(await drafts.save(owner, more)).toEqual({ kept: true })
        expect(await drafts.save(owner, second)).toEqual({ kept: true })
        held.clear()
        await drafts.flush()
        const steps = [first, sent, more, second].map((draft) => JSON.stringify([draft]))
        const order = seen.map((found) => steps.indexOf(JSON.stringify(found)))
        expect(order).not.toContain(-1)
        expect(order).toEqual([...order].sort())
        expect(readdirSync(folderOf(owner))).toEqual(['talk-talk-1.json'])
      })

      it('are not cleared to make room when there is room and both have just been let go of', async () => {
        const drafts = createNativeChatDrafts(root)
        const { held, seen } = holdSome()
        await drafts.save(owner, first)
        for (const name of ['file', 'second', 'briefly']) held.add(name)
        await drafts.save(owner, sent)
        await drafts.flush()
        expect(seen).toEqual([[first], [sent]])
      })

      it('are not taken for the ones of back then when they are the same once more', async () => {
        const drafts = createNativeChatDrafts(root)
        const { held, seen } = holdSome()
        await drafts.save(owner, first)
        held.add('file')
        await drafts.save(owner, none)
        held.delete('file')
        held.add('second')
        await drafts.save(owner, second)
        held.clear()
        seen.length = 0
        expect(await drafts.save(owner, first)).toEqual({ kept: true })
        expect(seen).not.toContainEqual([])
        expect(await restart()).toEqual([first])
      })
    })

    it('count again once the file has something else in it', async () => {
      const { drafts, held, release } = await holdFile()
      await drafts.save(owner, { conversationId: 'talk-1', text: '' })
      release()
      writeFileSync(held, '{"version":1,"draft":{"conversationId":"talk-1","text":"后来写的"}}')
      expect(await restart()).toEqual([{ conversationId: 'talk-1', text: '后来写的' }])
    })

    it('are the ones typed last, although they are the same as those that were sent before', async () => {
      const { drafts, held, release } = await holdFile()
      const again = { conversationId: 'talk-1', text: '发出去的一句' }
      await drafts.save(owner, { ...again, text: '' })
      release()
      writeFileSync(held, '{"version":1,"draft":{"conversationId":"talk-1","text":"后来写的"}}')
      const next = createNativeChatDrafts(root)
      await next.read(owner)
      await next.flush()
      expect(readdirSync(folderOf(owner))).toEqual(['talk-talk-1.json'])
      expect(await next.save(owner, again)).toEqual({ kept: true })
      expect(await restart()).toEqual([again])
    })

    /** What a restart would find, had the app been killed at any of the moments when it was about to take a file away. */
    async function killedWhileRemoving(work: () => Promise<unknown>): Promise<(readonly ChatDraft[])[]> {
      const remove = vi.mocked(safeLocalData.removeSafeDataFile)
      const real = remove.getMockImplementation()!
      const copies: string[] = []
      remove.mockImplementation(async (...input) => {
        if (isOfThisTest(input[0])) {
          const copy = path.join(root, `killed-${copies.length}`)
          fs.cpSync(path.join(root, 'native-chat'), path.join(copy, 'native-chat'), { recursive: true })
          copies.push(copy)
        }
        return real(...input)
      })
      await work()
      remove.mockImplementation(real)
      expect(copies.length).toBeGreaterThan(0)
      return Promise.all(copies.map((copy) => restart(owner, copy)))
    }

    it('are nowhere to be found again, wherever the app is killed on the way', async () => {
      const { drafts } = await holdFile()
      await drafts.save(owner, sent)
      const found = await killedWhileRemoving(() => drafts.save(owner, { conversationId: 'talk-1', text: '' }))
      expect(found).toEqual(found.map(() => []))
    })

    it('do not take what is typed next with them, wherever the app is killed on the way', async () => {
      const { drafts } = await holdFile()
      await drafts.save(owner, { conversationId: 'talk-1', text: '' })
      await drafts.save(owner, { conversationId: 'talk-1', text: '下一句' })
      const next = { conversationId: 'talk-1', text: '下一句写长一点' }
      const found = await killedWhileRemoving(() => drafts.save(owner, next))
      expect(found.flat().map(({ text }) => text).filter((text) => !text.startsWith('下一句'))).toEqual([])
      expect(found.map((list) => list.length)).toEqual(found.map(() => 1))
      expect(await restart()).toEqual([next])
    })

    it('do not come back from a second file that cannot be taken away, however often the app is opened', async () => {
      const { drafts, held, release } = await holdFile()
      await drafts.save(owner, sent)
      release()
      // Cleared in the first file, and killed before the second one was gone.
      writeFileSync(held, '{"version":1,"draft":null}\n')
      const { restore } = holdSecondFile(held)
      for (let opened = 0; opened < 2; opened += 1) {
        const next = createNativeChatDrafts(root)
        expect(await next.read(owner)).toEqual({ drafts: [] })
        await next.flush()
      }
      restore()
      const last = createNativeChatDrafts(root)
      expect(await last.read(owner)).toEqual({ drafts: [] })
      await last.flush()
      expect(readdirSync(folderOf(owner))).toEqual([])
    })

    it('do not come back from the second file once the first one is gone', async () => {
      const { drafts, held, release } = await holdFile()
      await drafts.save(owner, sent)
      release()
      const { restore } = holdSecondFile(held)
      await drafts.save(owner, { conversationId: 'talk-1', text: '' })
      expect(await restart()).toEqual([])
      restore()
      const next = createNativeChatDrafts(root)
      await next.read(owner)
      await next.flush()
      expect(readdirSync(folderOf(owner))).toEqual([])
    })
  })

  it('never reports a held question draft as kept when its file would exceed the read limit', async () => {
    const drafts = createNativeChatDrafts(root)
    const item = { modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, retryText: 'x'.repeat(200_000) }
    const last = { ...item, retryText: '' }
    const draft = { conversationId: 'talk-1', text: '', heldQuestions: [...Array(41).fill(item), last] }
    const bytesLeft = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify({ version: 1, draft })) - 1
    last.retryText = 'x'.repeat(bytesLeft + 1)
    expect(await drafts.save(owner, draft)).toEqual({ kept: false, problem: 'no-room' })
    last.retryText = 'x'.repeat(bytesLeft)
    expect(await drafts.save(owner, draft)).toEqual({ kept: true })
    expect((await restart())[0]?.heldQuestions?.at(-1)?.retryText.length).toBe(bytesLeft)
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
    const saved = await restart(owner)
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
      expect(await drafts.save(owner, { conversationId: null, text: '一二' })).toEqual({ kept: false, problem: 'not-written', cause: 'disk-full' })
      expect(await drafts.read(owner)).toEqual({ drafts: [{ conversationId: null, text: '一二' }], notWritten: true })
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
      expect(await drafts.save(owner, { conversationId: 'talk-3', text: '', unconfirmedText: '发出去的一句' })).toEqual({ kept: false, problem: 'not-written', cause: 'disk-full' })
      expect(await restart(owner)).toEqual([home, other])
      // It arrived. Letting go of words needs no room.
      expect(await drafts.save(owner, { conversationId: 'talk-3', text: '' })).toEqual({ kept: true })
      expect(await drafts.save(owner, { ...other, text: '' })).toEqual({ kept: true })
      expect(await restart(owner)).toEqual([home])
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

  it('do not stay behind in half a write that was killed', async () => {
    await createNativeChatDrafts(root).save(owner, { conversationId: null, text: '写完了的' })
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const own = [`.home.json.${id}.tmp`, `.talk-1.json.${id}.tmp`, `.after-talk-1.json.${id}.tmp`]
    const foreign = [`.notes.json.${id}.tmp`, `home.json.${id}.tmp`, '.home.json.1.tmp', '.home.json.tmp', `.home.json.${id}.tmp.bak`]
    for (const name of [...own, ...foreign]) writeFileSync(path.join(folderOf(owner), name), '没发的原文')
    expect(await createNativeChatDrafts(root).read(owner)).toEqual({ drafts: [{ conversationId: null, text: '写完了的' }] })
    expect(readdirSync(folderOf(owner)).sort()).toEqual(['home.json', ...foreign].sort())
  })

  it('keeps the merged home draft if only the original part arrived in a newer conversation', async () => {
    const drafts = createNativeChatDrafts(root)
    const saved = { conversationId: null, text: '原'.repeat(199_998), homeOverflow: '新字' }
    await drafts.save(owner, saved)
    await drafts.save(owner, { conversationId: 'talk-1', text: '', unconfirmedText: saved.text })
    utimesSync(path.join(folderOf(owner), 'home.json'), new Date(), new Date(Date.now() - 60_000))
    const reopened = await restart()
    expect(reopened).toHaveLength(2)
    expect(reopened.find(item => item.conversationId === null)).toEqual(saved)
  })

  it('are in the conversation before they leave the home page, and in one place only after a crash in between', async () => {
    const drafts = createNativeChatDrafts(root)
    const typed = { conversationId: null, text: '发出去的一句' }
    const moved = { conversationId: 'talk-1', text: '', unconfirmedText: '发出去的一句' }
    await drafts.save(owner, typed)
    const seen: unknown[] = []
    const remove = vi.mocked(safeLocalData.removeSafeDataFile)
    const real = remove.getMockImplementation()!
    remove.mockImplementation(async (...input) => {
      if (isOfThisTest(input[0])) seen.push(readSaved())
      return real(...input)
    })
    await Promise.all([drafts.save(owner, { conversationId: null, text: '' }), drafts.save(owner, moved)])
    remove.mockImplementation(real)
    expect(seen).toEqual([[typed, moved]])
    expect(readSaved()).toEqual([moved])

    const home = path.join(folderOf(owner), 'home.json')
    writeFileSync(home, `{"version":1,"draft":${JSON.stringify(typed)}}`)
    utimesSync(home, new Date(), new Date(Date.now() - 60_000))
    const again = createNativeChatDrafts(root)
    expect(await again.read(owner)).toEqual({ drafts: [moved] })
    await again.flush()
    expect(readSaved()).toEqual([moved])
    // The same words once more, typed after that.
    await again.save(owner, typed)
    expect(await again.read(owner)).toEqual({ drafts: [typed, moved] })
  })

  it('do not leave the home page before they are in the conversation, however long that takes', async () => {
    const drafts = createNativeChatDrafts(root)
    const typed = { conversationId: null, text: '发出去的一句' }
    const moved = { conversationId: 'talk-1', text: '', unconfirmedText: '发出去的一句' }
    await drafts.save(owner, typed)
    const write = vi.mocked(safeLocalData.writeAtomicSafeUtf8File)
    const real = write.getMockImplementation()!
    onTestFinished(() => { write.mockImplementation(real) })
    write.mockImplementation(async (...input) => {
      if (path.basename(input[0]).endsWith('talk-talk-1.json')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return real(...input)
    })
    const answers = await Promise.all([drafts.save(owner, { conversationId: null, text: '' }), drafts.save(owner, moved)])
    // Killed now, they are still on the home page.
    expect(await restart()).toEqual([typed])
    expect(answers).toEqual([{ kept: false, problem: 'not-written' }, { kept: false, problem: 'not-written', cause: 'in-use' }])
    await drafts.flush()
    expect(await restart()).toEqual([typed])
    // They arrived: nothing is left to be waited for.
    expect(await drafts.save(owner, { conversationId: 'talk-1', text: '' })).toEqual({ kept: true })
    await until(async () => expect(await restart()).toEqual([]))
    // The next ones go through as soon as the file can be written again.
    await drafts.save(owner, typed)
    await Promise.all([drafts.save(owner, { conversationId: null, text: '' }), drafts.save(owner, moved)])
    write.mockImplementation(real)
    await drafts.save(owner, { ...moved, text: '接着写' })
    await until(async () => expect(await restart()).toEqual([{ ...moved, text: '接着写' }]))
  })

  it('leave the home page for the second file of the conversation when only the first one cannot be written', async () => {
    const drafts = createNativeChatDrafts(root)
    const typed = { conversationId: null, text: '发出去的一句' }
    const moved = { conversationId: 'talk-1', text: '', unconfirmedText: '发出去的一句' }
    await drafts.save(owner, typed)
    const write = vi.mocked(safeLocalData.writeAtomicSafeUtf8File)
    const real = write.getMockImplementation()!
    onTestFinished(() => { write.mockImplementation(real) })
    write.mockImplementation(async (...input) => {
      if (path.basename(input[0]) === 'talk-talk-1.json') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return real(...input)
    })
    const answers = await Promise.all([drafts.save(owner, { conversationId: null, text: '' }), drafts.save(owner, moved)])
    expect(answers).toEqual([{ kept: true }, { kept: true }])
    // They come back in the conversation, and as words that may have been sent.
    expect(await restart()).toEqual([moved])
    write.mockImplementation(real)
    await drafts.flush()
    expect(readdirSync(folderOf(owner))).toEqual(['talk-talk-1.json'])
    expect(readSaved()).toEqual([moved])
  })

  it('stay on the home page when the same words there have something else to go along', async () => {
    const drafts = createNativeChatDrafts(root)
    const doubtful = { conversationId: 'talk-1', text: '', unconfirmedText: '看看这份', unconfirmedExtras: [{ kind: 'attachment' as const, name: '报价.xlsx' }] }
    const typed = { conversationId: null, text: '看看这份', extras: [{ kind: 'attachment' as const, name: '合同.docx' }] }
    await drafts.save(owner, typed)
    await wait(20)
    await drafts.save(owner, doubtful)
    expect(await restart()).toEqual([typed, doubtful])

    // The very same files, and a folder only the home page knows about: these did arrive.
    await drafts.save(owner, { ...typed, extras: [{ kind: 'folder', name: '进销存' }, ...doubtful.unconfirmedExtras] })
    await wait(20)
    await drafts.save(owner, { ...doubtful, unconfirmedRepeats: 1 })
    expect(await restart()).toEqual([{ ...doubtful, unconfirmedRepeats: 1 }])
  })

  it('stay on the home page when the customer has typed them again after a send that nobody could confirm', async () => {
    const drafts = createNativeChatDrafts(root)
    const extras = [{ kind: 'attachment' as const, name: '订单.xlsx' }]
    const unconfirmed = { conversationId: 'talk-1', text: '', unconfirmedText: '整理这个月的订单', unconfirmedExtras: extras }
    const again: ChatDraft = { conversationId: null, text: '整理这个月的订单', extras }
    await drafts.save(owner, unconfirmed)
    await wait(20)
    await drafts.save(owner, again)
    expect(await restart()).toEqual([again, unconfirmed])
    // Then something in that conversation, which makes its file the newer one.
    await wait(20)
    const more = { ...unconfirmed, text: '另外要横着排' }
    await drafts.save(owner, more)
    await drafts.flush()
    expect(await restart()).toEqual([again, more])
  })

  it('are read once each, and a second file is only looked for where there is one', async () => {
    const drafts = createNativeChatDrafts(root)
    await Promise.all(['talk-1', 'talk-2', 'talk-3'].map((conversationId) => drafts.save(owner, { conversationId, text: conversationId })))
    const read = vi.mocked(safeLocalData.readSafeUtf8File)
    read.mockClear()
    expect(await restart()).toHaveLength(3)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('are not looked for in a folder that leads to somebody else', async () => {
    const drafts = createNativeChatDrafts(root)
    await drafts.save(colleague, { conversationId: null, text: '同事写的' })
    await drafts.flush()
    const link = path.dirname(folderOf(owner))
    symlinkSync(path.dirname(folderOf(colleague)), link, 'junction')
    const again = createNativeChatDrafts(root)
    expect(await again.read(owner)).toEqual({ drafts: [] })
    expect(await again.save(owner, { conversationId: null, text: '自己写的' })).toEqual({ kept: false, problem: 'not-written' })
    expect(readSaved(colleague)).toEqual([{ conversationId: null, text: '同事写的' }])
    unlinkSync(link)
    await again.flush()
    expect(readSaved()).toEqual([{ conversationId: null, text: '自己写的' }])
  })
})

describe('unsent words in the chat service', () => {
  it('validates both home parts before touching the original draft and scopes them to the owner', async () => {
    const { chat, root: base } = fixture()
    const draft = { conversationId: null, text: '原'.repeat(200_000), homeOverflow: '新'.repeat(200_000) }
    expect(await chat.saveDraft({ owner, ...draft })).toEqual({ ok: true, data: { kept: true } })
    for (const change of [
      { conversationId: 'talk-1' }, { text: '' }, { homeOverflow: 1 }, { homeOverflow: ' ' },
      { text: '短', homeOverflow: '稿' }, { unconfirmedExtras: [] }, { unconfirmedRepeats: 1 },
      { text: draft.text + '字' }, { homeOverflow: draft.homeOverflow + '字' }, { unconfirmedText: '发送中' },
    ]) {
      const input = { owner, ...draft, ...change }
      expect(await chat.saveDraft(input as ChatDraft & { owner: ChatDraftOwner })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(await chat.saveDraft({ owner: colleague, ...draft })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await restart(owner, base)).toEqual([draft])
    expect(await restart(colleague, base)).toEqual([])
  })

  it('keeps those of one person when the next one comes in, and refuses what arrives late', async () => {
    const { chat, switchTo, root: base } = fixture()
    await chat.saveDraft({ owner, conversationId: null, text: '自己写的' })
    const switching = switchTo({ ...colleague, sessionRevision: 7 })
    // Still typing while the switch is on its way: theirs, and kept as theirs.
    expect(await chat.saveDraft({ owner, conversationId: null, text: '自己写的，写完了' })).toEqual({ ok: true, data: { kept: true } })
    await switching
    expect(await chat.saveDraft({ owner, conversationId: null, text: '晚到的' })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await chat.listDrafts())).toEqual({ owner: colleague, maxTextLength: 200_000, supportsHomeOverflow: true, drafts: [] })
    await chat.dispose()
    expect(readSaved(owner, base)).toEqual([{ conversationId: null, text: '自己写的，写完了' }])
    expect(readSaved(colleague, base)).toBeNull()
  })

  it('asks to come back later when they cannot be read at the moment', async () => {
    const { chat, root: base } = fixture()
    const draft = { conversationId: null, text: '上次写的' }
    await createNativeChatDrafts(base).save(owner, draft)
    const inUse = Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    const list = vi.spyOn(fs.promises, 'readdir').mockRejectedValue(inUse)
    expect(await chat.listDrafts()).toMatchObject({ ok: false, error: { code: 'CONVERSATION_READ_FAILED', retryable: true } })
    list.mockRestore()
    const read = vi.mocked(safeLocalData.readSafeUtf8File)
    const real = read.getMockImplementation()!
    read.mockImplementation(async (...input) => {
      if (input[0].endsWith('home.json')) throw inUse
      return real(...input)
    })
    expect(take(await chat.listDrafts())).toEqual({ owner, maxTextLength: 200_000, supportsHomeOverflow: true, drafts: [], unread: [null] })
    read.mockImplementation(real)
    expect(take(await chat.listDrafts())).toEqual({ owner, maxTextLength: 200_000, supportsHomeOverflow: true, drafts: [draft] })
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

  it('keeps the old drafts and attachment names across a fresh start, a site switch and a restart', async () => {
    const { chat, build, root: base, switchTo } = fixture()
    const extras = [{ kind: 'attachment', name: '订单.pdf' }] as const
    const saved = [
      { conversationId: null, text: '首页的' },
      { conversationId: 'old-1', text: '还没写完', extras, unconfirmedText: '没收到回执', unconfirmedExtras: extras },
      { conversationId: 'old-2', text: '', extras },
    ]
    await Promise.all(saved.map(async draft => expect(take(await chat.saveDraft({ owner, ...draft }))).toEqual({ kept: true })))
    writeFileSync(path.join(path.dirname(folderOf(owner, base)), 'index.json'), '坏了')
    expect(take(await chat.resetConversationRecords())).toEqual({ reset: true })
    expect(take(await chat.listConversations()).items).toEqual([])
    expect(take(await chat.listDrafts()).drafts).toEqual(expect.arrayContaining(saved))

    expect(await chat.getConversation({ conversationId: 'old-1' })).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } })
    await switchTo({ ...account, siteId: 'api', sessionRevision: 7 })
    expect(take(await chat.listDrafts()).drafts).toEqual([])
    await switchTo({ ...account, sessionRevision: 8 })
    await chat.dispose()
    const again = build()
    const drafts = take(await again.listDrafts()).drafts
    expect(drafts).toHaveLength(saved.length)
    expect(drafts).toEqual(expect.arrayContaining(saved))
    await again.dispose()
    expect(readSaved(owner, base)).toEqual(expect.arrayContaining(saved))
    expect(readSaved(owner, base)).toHaveLength(saved.length)
  })

  it('keeps the old drafts without reviving later deletions, even after interrupted cleanup', async () => {
    const { chat, create, build, root: base } = fixture()
    const saved = { conversationId: 'old-1', text: '', unconfirmedText: '没收到回执' }
    expect(take(await chat.saveDraft({ owner, ...saved }))).toEqual({ kept: true })
    writeFileSync(path.join(path.dirname(folderOf(owner, base)), 'index.json'), '坏了')
    expect(take(await chat.resetConversationRecords())).toEqual({ reset: true })
    const conversationId = await create()
    expect(take(await chat.saveDraft({ owner, conversationId, text: '', unconfirmedText: '后来删的' }))).toEqual({ kept: true })
    const file = path.join(folderOf(owner, base), 'talk-' + conversationId + '.json')
    const beforeRemoval = readFileSync(file)
    take(await chat.removeConversation({ conversationId }))
    await chat.dispose()
    expect(existsSync(file)).toBe(false)
    // A crash between updating the index and erasing the draft leaves exactly this file.
    writeFileSync(file, beforeRemoval)
    const again = build()
    expect(take(await again.listDrafts()).drafts).toEqual([saved])
    await again.dispose()
    expect(readSaved(owner, base)).toEqual([saved])
  })

  it('leaves the broken index in place if the list of old drafts cannot be saved, and retries before reading them', async () => {
    const { chat, create, build, root: base } = fixture()
    const draft = { conversationId: await create(), text: '未发送的消息' }
    expect(take(await chat.saveDraft({ owner, ...draft }))).toEqual({ kept: true })
    await chat.dispose()
    const index = path.join(path.dirname(folderOf(owner, base)), 'index.json')
    writeFileSync(index, '坏了')
    const again = build()
    vi.mocked(safeLocalData.writeAtomicSafeUtf8File).mockRejectedValueOnce(new Error('disk full'))
    expect(await again.resetConversationRecords()).toMatchObject({ ok: false })
    expect(readFileSync(index, 'utf8')).toBe('坏了')
    expect(take(await again.resetConversationRecords())).toEqual({ reset: true })
    await again.dispose()
    expect(take(await build().listDrafts()).drafts).toEqual([draft])
  })

  it('does not discard old words or block home drafts while their reset list is unreadable', async () => {
    const { chat, root: base } = fixture()
    const home = { conversationId: null, text: '首页的内容' }
    const saved = { conversationId: 'old-1', text: '上次的内容' }
    await Promise.all([home, saved].map(draft => chat.saveDraft({ owner, ...draft })))
    const folder = folderOf(owner, base)
    writeFileSync(path.join(path.dirname(folder), 'index.json'), '坏了')
    take(await chat.resetConversationRecords())
    const list = path.join(folder, 'before-reset')
    const content = readFileSync(list, 'utf8')
    expect(JSON.parse(content)).toEqual([saved.conversationId])
    writeFileSync(list, '{')
    expect(take(await chat.listDrafts())).toMatchObject({ drafts: [home], unread: [saved.conversationId] })
    writeFileSync(list, content)
    expect(take(await chat.listDrafts()).drafts).toEqual([home, saved])
  })

  it('throws away words of a conversation that is no longer in the records, and nothing while those cannot be read', async () => {
    const { create, build, root: base } = fixture()
    const known = await create()
    const drafts = [{ conversationId: null, text: '首页的' }, { conversationId: 'gone-1', text: '对话已经没有了' }, { conversationId: known, text: '还在的' }]
    const files = createNativeChatDrafts(base)
    for (const draft of drafts) await files.save(owner, draft)
    const index = path.join(path.dirname(folderOf(owner, base)), 'index.json')
    const records = readFileSync(index)
    writeFileSync(index, '坏了')
    const broken = build()
    expect(take(await broken.listDrafts()).drafts).toHaveLength(3)
    await broken.dispose()
    writeFileSync(index, records)
    const again = build()
    expect(take(await again.listDrafts()).drafts.map(({ conversationId }) => conversationId)).toEqual([null, known])
    await again.dispose()
    expect(readSaved(owner, base)).toEqual([drafts[0], drafts[2]])
  })

  it('keeps only the display names without words until the last choice is removed', async () => {
    const drafts = createNativeChatDrafts(root)
    const file = { kind: 'attachment' as const, name: '合同.pdf' }
    const skill = { kind: 'skill' as const, name: '整理合同' }
    const home = { conversationId: null, text: '', extras: [file] }
    const talk = { conversationId: 'talk-1', text: '', extras: [skill] }
    expect(await drafts.save(owner, { ...home, extras: [{ ...file, name: 'D:\\临时\\合同.pdf' }] })).toEqual({ kept: true })
    expect(await drafts.save(owner, talk)).toEqual({ kept: true })
    expect(await restart()).toEqual([home, talk])
    await drafts.save(owner, { conversationId: null, text: '', extras: [] })
    await drafts.save(owner, { conversationId: 'talk-1', text: '' })
    expect(await restart()).toEqual([])
  })

  it('keeps what else was chosen by kind and name, and never where it is', async () => {
    const { chat, root: base } = fixture()
    const extras = [
      { kind: 'attachment', name: 'D:\\客户\\王先生\\报价\n单.xlsx' }, { kind: 'skill', name: 'PDF 处理' }, { kind: 'folder', name: '/home/wang/网店' }, { kind: 'folder', name: 'D:\\' },
    ] as const
    await chat.saveDraft({ owner, conversationId: null, text: '整理', extras, unconfirmedText: '上一句', unconfirmedExtras: [extras[1]], unconfirmedRepeats: 3 })
    await chat.saveDraft({ owner, conversationId: 'talk-1', text: '', extras })
    await chat.quiesce()
    const names = [{ kind: 'attachment', name: '报价 单.xlsx' }, { kind: 'skill', name: 'PDF 处理' }, { kind: 'folder', name: '网店' }, { kind: 'folder', name: '' }]
    const kept = [{
      conversationId: null, text: '整理', unconfirmedText: '上一句', unconfirmedExtras: [extras[1]], unconfirmedRepeats: 3,
      extras: names,
    }, { conversationId: 'talk-1', text: '', extras: names }]
    expect(readSaved(owner, base)).toEqual(kept)
    expect(await restart(owner, base)).toEqual(kept)
  })

  it('keeps a blocked question separate from new words and remembers a pending model selection on disk', async () => {
    const { chat, root: base } = fixture()
    const choice = { modelId: null, reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'default', fastMode: false } as const
    const retryExtras = [{ kind: 'attachment', name: 'D:\\folder\\订单.pdf' }] as const
    const original = { conversationId: 'talk-1', text: '下一句', continuation: { ...choice, retryText: '接着写', retryExtras } }
    const copy = { conversationId: 'talk-2', text: '改写', continuation: choice }
    for (const draft of [original, copy]) expect(await chat.saveDraft({ owner, ...draft })).toMatchObject({ ok: true, data: { kept: true } })
    await chat.quiesce()
    expect(await restart(owner, base)).toEqual(expect.arrayContaining([
      { ...original, continuation: { ...original.continuation, retryExtras: [{ kind: 'attachment', name: '订单.pdf' }] } }, copy,
    ]))
    expect(await restart(colleague, base)).toEqual([])
  })

  it('restores the fork draft choice separately from both a pending send and a blocked retry', async () => {
    const { chat, create, build, root: base } = fixture()
    const conversationId = await create()
    const forkDraftChoice = { modelId: null, reasoningEffort: 'high', permissionMode: 'ask', interactionMode: 'plan', fastMode: false } as const
    const draft = { conversationId, text: '  编辑中\n', forkDraftChoice }
    const continuation = { ...forkDraftChoice, modelId: 'codex-large', fastMode: true }
    const sending = { ...draft, continuation, unconfirmedText: '等待确认' }
    expect(take(await chat.saveDraft({ owner, ...sending }))).toEqual({ kept: true })
    expect(await restart(owner, base)).toEqual([sending])
    const retry = { ...draft, continuation: { ...continuation, retryText: '等待重试' } }
    expect(take(await chat.saveDraft({ owner, ...retry }))).toEqual({ kept: true })
    await chat.dispose()
    expect(readSaved(owner, base)).toEqual([retry])
    const again = build()
    expect(take(await again.listDrafts()).drafts).toEqual([retry])
    await again.dispose()
  })

  it('rejects malformed fork choices and conflicting held statuses on save and on disk', async () => {
    const { chat, root: base } = fixture()
    const choice = { modelId: null, reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'plan', fastMode: false } as const
    const draft = { conversationId: 'talk-1', text: '原草稿' }
    const held = { ...choice, retryText: '不知道是否送达', unconfirmed: true }
    expect(take(await chat.saveDraft({ owner, ...draft }))).toEqual({ kept: true })
    mkdirSync(folderOf(owner), { recursive: true })
    for (const change of [
      { conversationId: null, forkDraftChoice: choice }, { text: ' \n', forkDraftChoice: choice }, { forkDraftChoice: {} }, { forkDraftChoice: null },
      ...[{ modelId: '../other' }, { reasoningEffort: 3 }, { permissionMode: 'admin' }, { interactionMode: 1 }, { fastMode: 'yes' },
        { path: 'x' }, { retryText: '夹带' }, { retryExtras: [] },
      ].map(invalid => ({ forkDraftChoice: { ...choice, ...invalid } })),
      { heldQuestions: [{ ...held, unconfirmed: 1 }] }, { heldQuestions: [{ ...held, dismissed: true }] }, { continuation: held },
    ]) {
      const invalid = { ...draft, ...change }
      expect(await chat.saveDraft({ owner, ...invalid } as ChatDraft & { owner: ChatDraftOwner })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      const file = invalid.conversationId === null ? 'home.json' : 'talk-talk-1.json'
      writeFileSync(path.join(folderOf(owner), file), JSON.stringify({ version: 1, draft: invalid }))
      expect(await restart()).toEqual([])
    }
    expect(await restart(owner, base)).toEqual([draft])
  })

  it('keeps every held question with its own choices and names even when nothing else is left', async () => {
    const { chat, root: base } = fixture()
    const choice = { modelId: null, reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'plan', fastMode: false } as const
    const first = { ...choice, retryText: '  接着写\n', retryExtras: [{ kind: 'attachment', name: 'D:\\客户\\订单.pdf' }] } as const
    const second = { ...choice, modelId: 'codex-large', fastMode: true, retryText: first.retryText, retryExtras: [{ kind: 'skill', name: '周报整理' }] } as const
    const held = { conversationId: 'talk-1', text: '', heldQuestions: [first, second] }
    const clean = { ...first, retryExtras: [{ kind: 'attachment', name: '订单.pdf' }] }
    expect(take(await chat.saveDraft({ owner, ...held }))).toEqual({ kept: true })
    expect(readSaved(owner, base)).toEqual([{ ...held, heldQuestions: [clean, second] }])
    expect(await restart(owner, base)).toEqual([{ ...held, heldQuestions: [clean, second] }])

    const waiting = { ...held, heldQuestions: [{ ...first, unconfirmed: true }, second] }
    expect(take(await chat.saveDraft({ owner, ...waiting }))).toEqual({ kept: true })
    const expected = { ...held, heldQuestions: [{ ...clean, unconfirmed: true }, second] }
    // The previous reader rejects unknown fields inside a held question. It must
    // still show the text for copying, without ever offering a retry.
    expect(readSaved(owner, base)).toEqual([{ ...held, heldQuestions: [{ ...clean, dismissed: true }, second] }])
    expect(await restart(owner, base)).toEqual([expected])

    const another = { ...held, text: '新草稿', continuation: { ...choice, retryText: '正在处理' }, heldQuestions: [{ ...first, dismissed: true }, second] }
    expect(take(await chat.saveDraft({ owner, ...another }))).toEqual({ kept: true })
    expect(await restart(owner, base)).toEqual([{ ...another, heldQuestions: [{ ...clean, dismissed: true }, second] }])
    const sent = { ...held, continuation: choice, unconfirmedText: '请确认', unconfirmedRepeats: 2, heldQuestions: [{ ...second, dismissed: true }] }
    expect(take(await chat.saveDraft({ owner, ...sent }))).toEqual({ kept: true })
    expect(await restart(owner, base)).toEqual([sent])
    expect(await restart(colleague, base)).toEqual([])
    expect(take(await chat.saveDraft({ owner, ...held, heldQuestions: [] }))).toEqual({ kept: true })
    expect(await restart(owner, base)).toEqual([])
  })

  it('rejects malformed or excessive held questions without replacing the last good draft', async () => {
    const { chat, root: base } = fixture()
    const item = { modelId: null, reasoningEffort: null, permissionMode: 'ask', interactionMode: 'default', fastMode: false, retryText: '原话' } as const
    const held = { conversationId: 'talk-1', text: '', heldQuestions: [item] }
    expect(take(await chat.saveDraft({ owner, ...held }))).toEqual({ kept: true })
    for (const change of [
      { conversationId: null }, { heldQuestions: {} }, { heldQuestions: new Array(1) }, { heldQuestions: Array(201).fill(item) },
      { heldQuestions: Array(15).fill({ ...item, retryText: '长'.repeat(200_000) }) },
      ...[{ retryText: undefined }, { retryText: ' ' }, { retryText: '长'.repeat(200_001) }, { dismissed: 1 }, { path: 'x' },
        { retryExtras: [{ kind: 'skill', name: '周报', path: 'x' }] }, { retryExtras: new Array(1) }, { permissionMode: 'admin' },
      ].map(invalid => ({ heldQuestions: [item, { ...item, ...invalid }] })),
    ]) {
      const input = { owner, ...held, ...change }
      expect(await chat.saveDraft(input as ChatDraft & { owner: ChatDraftOwner })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(await restart(owner, base)).toEqual([held])
  })

  it('rejects invalid continuation options before saving them', async () => {
    const { chat } = fixture()
    const choice = { modelId: null, reasoningEffort: 'high', permissionMode: 'ask', interactionMode: 'default', fastMode: false }
    for (const invalid of [{ modelId: '../other' }, { reasoningEffort: 3 }, { permissionMode: 'admin' }, { fastMode: 'yes' }, { path: 'x' }, { retryExtras: [] }]) {
      const input = { owner, conversationId: 'talk-1', text: '草稿', continuation: { ...choice, ...invalid } }
      expect(await chat.saveDraft(input as ChatDraft & { owner: ChatDraftOwner })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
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
