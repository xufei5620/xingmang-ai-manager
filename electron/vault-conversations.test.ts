import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatHistoryDirectoryName, MAX_CHAT_HISTORY_FILE_BYTES } from './ai-chat-history-store'
import { accountRealms, type AccountRealmId } from './realm-account'
import * as safe from './safe-local-data'
import { MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES, videoStudioProjectsDirectoryName } from './video-studio-project-store'
import type { VaultContext } from './vault-context'
import { inspectVaultConversations, inspectVaultStudio, readVaultConversation, readVaultStudio } from './vault-conversations'

let root: string
const scope = 'xm-account:7'
const image = { assetId: 'A'.repeat(43) }
const clip = { assetId: 'B'.repeat(43) }
const music = { assetId: 'C'.repeat(43) }

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-vault-history-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

function context(realmId: AccountRealmId = 'xm-account', userId = '7'): VaultContext {
  const { siteId, origin } = accountRealms[realmId]
  return {
    userData: root, legacyOutputRoot: path.join(root, 'output'),
    identity: { realmId, userId, siteId, accountOrigin: origin, sessionRevision: 1 },
    assertCurrent() {},
  }
}

function write(directory: string, name: string, data: unknown): string {
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, name)
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
  return file
}

function chatDirectory(owner = scope): string {
  return path.join(root, 'chat-history', chatHistoryDirectoryName(owner))
}

function videoDirectory(owner = scope): string {
  return path.join(root, 'video-projects', videoStudioProjectsDirectoryName(owner))
}

function snapshot() {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const file = path.join(root, name)
    const stats = fs.lstatSync(file)
    return [name, stats.mtimeMs, stats.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null]
  })
}

function index(keys: string[], owner = scope): string {
  return write(chatDirectory(owner), 'index.json', {
    version: 3, owner, conversations: keys.map((key) => ({ id: 'id:' + key, key })),
    draftConversation: { id: 'draft', draft: '未发送', messages: [] },
  })
}

function conversation(key: string, owner = scope, title = '老对话') {
  return {
    version: 3, owner,
    conversation: {
      id: 'id:' + key, title, draftImages: [image],
      messages: [
        { id: 'a', role: 'user', content: '一起去看海', assets: [image] },
        { id: 'b', role: 'assistant', content: '海边见', video: { clip } },
      ],
    },
  }
}

function studio(name = '旅行', updatedAt = 1) {
  return {
    version: 1, name, updatedAt, canvasProjectId: 'missing-project',
    project: {
      version: 1, title: '游记', settings: { idea: '去看海' }, music,
      shots: [{ id: 'shot', caption: '第一天', prompt: '日落', image, clip }],
      exported: clip,
    },
  }
}

describe('legacy chat and video history vault', () => {
  it('never creates a directory for a new account', async () => {
    await expect(inspectVaultConversations(context())).resolves.toEqual([])
    await expect(inspectVaultStudio(context())).resolves.toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('uses the committed chat index even when cleared and orphaned files remain', async () => {
    index([])
    write(chatDirectory(), 'c-orphan.json', conversation('orphan'))
    const opens = vi.spyOn(fs.promises, 'open')
    const mkdir = vi.spyOn(fs, 'mkdirSync')
    for (let i = 0; i < 2; i++) await expect(inspectVaultConversations(context())).resolves.toEqual([])
    expect(opens.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(['index.json', 'index.json'])
    expect(mkdir).not.toHaveBeenCalled()
    expect(fs.readdirSync(chatDirectory()).sort()).toEqual(['c-orphan.json', 'index.json'])
  })

  it('validates each member against both the indexed id and owner and retains broken placeholders', async () => {
    index(['ok', 'absent', 'other', 'mismatch', 'bad', 'wrong-type'])
    const good = conversation('ok')
    write(chatDirectory(), 'c-ok.json', good)
    write(chatDirectory(), 'c-other.json', conversation('other', 'api-account:7', '不可见'))
    write(chatDirectory(), 'c-mismatch.json', conversation('wrong'))
    write(chatDirectory(), 'c-bad.json', '{')
    write(chatDirectory(), 'c-wrong-type.json', { ...good, conversation: { id: 'id:wrong-type', messages: [1] } })
    const entries = await inspectVaultConversations(context())
    expect(entries.map((item) => item.state)).toEqual(['ready', 'missing', 'damaged', 'damaged', 'damaged', 'damaged'])
    expect(entries[0]).toMatchObject({ kind: 'conversation', title: '老对话' })
    expect(entries[0].preview).toMatch(/一起去看海|海边见/)
    expect(JSON.stringify(entries)).not.toMatch(/不可见|missing-project|id:ok|AAAAA/)
    const opens = vi.spyOn(fs.promises, 'open')
    await expect(readVaultConversation(context(), entries[0].id)).resolves.toMatchObject({
      content: JSON.stringify(good),
      assets: [{ kind: 'image', ...image }, { kind: 'video', ...clip }],
    })
    expect(opens.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(['index.json', 'c-ok.json'])
    await expect(readVaultConversation(context(), entries[2].id)).resolves.toBeNull()
    index([])
    await expect(readVaultConversation(context(), entries[0].id)).resolves.toBeNull()
  })

  it('isolates same-number accounts by realm and different users by scope', async () => {
    for (const owner of [scope, 'xm-account:8', 'api-account:7']) {
      index(['a'], owner)
      write(chatDirectory(owner), 'c-a.json', conversation('a', owner, owner))
      write(videoDirectory(owner), 'p-a.json', studio(owner))
    }
    const xmChat = await inspectVaultConversations(context())
    const xmVideo = await inspectVaultStudio(context())
    expect(xmChat.map((item) => item.title)).toEqual([scope])
    expect(xmVideo.map((item) => item.title)).toEqual([scope])
    for (const other of [context('xm-account', '8'), context('api-account')]) {
      const otherScope = other.identity.realmId + ':' + other.identity.userId
      expect((await inspectVaultConversations(other)).map((item) => item.title)).toEqual([otherScope])
      expect((await inspectVaultStudio(other)).map((item) => item.title)).toEqual([otherScope])
      await expect(readVaultConversation(other, xmChat[0].id)).resolves.toBeNull()
      await expect(readVaultStudio(other, xmVideo[0].id)).resolves.toBeNull()
    }
  })

  it('rejects invalid identities before touching either store', async () => {
    const ctx = context()
    const opens = vi.spyOn(fs.promises, 'open')
    const list = vi.spyOn(fs.promises, 'opendir')
    for (const patch of [{ siteId: 'solov-api' }, { userId: '07' }, { userId: '9007199254740992' }]) {
      const invalid = { ...ctx, identity: { ...ctx.identity, ...patch } }
      await expect(inspectVaultConversations(invalid)).rejects.toThrow()
      await expect(inspectVaultStudio(invalid)).rejects.toThrow()
    }
    expect(opens).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
  })

  it('rejects nonlocal or ambiguous roots and inconsistent optional ownership metadata', async () => {
    const check = vi.spyOn(safe, 'findReparseComponent').mockReturnValue({ component: 'invalid', target: null })
    for (const userData of ['//invalid/root', root + '/../other', 'relative']) {
      await expect(inspectVaultConversations({ ...context(), userData })).rejects.toThrow()
      await expect(inspectVaultStudio({ ...context(), userData })).rejects.toThrow()
    }
    expect(check).not.toHaveBeenCalled()
    check.mockRestore()
    index(['a'])
    write(chatDirectory(), 'c-a.json', { ...conversation('a'), siteId: 'solov-api' })
    const video = studio()
    write(videoDirectory(), 'p-a.json', { ...video, project: { ...video.project, userId: 8 } })
    expect(await inspectVaultConversations(context())).toMatchObject([{ state: 'damaged' }])
    expect(await inspectVaultStudio(context())).toMatchObject([{ state: 'damaged' }])
  })

  it('refuses an invalid, ambiguous or foreign chat index without opening data files', async () => {
    const opens = vi.spyOn(fs.promises, 'open')
    for (const entry of [
      { version: 3, owner: 'api-account:7', conversations: [] },
      { version: 3, owner: scope, conversations: [{ key: '../outside', id: 'one' }] },
      { version: 3, owner: scope, conversations: [{ key: 'a', id: 'one' }, { key: 'a', id: 'two' }] },
      { version: 3, owner: scope, conversations: [{ key: 'a', id: 'one' }, { key: 'b', id: 'one' }] },
      { version: 3, owner: scope, conversations: Array.from({ length: 201 }, (_, i) => ({ key: String(i), id: String(i) })) },
      'broken',
    ]) {
      write(chatDirectory(), 'index.json', entry)
      expect(await inspectVaultConversations(context())).toMatchObject([{ state: 'damaged' }])
    }
    expect(opens.mock.calls.every(([file]) => path.basename(String(file)) === 'index.json')).toBe(true)
  })

  it('lists project files without a migration marker or an associated canvas, without any write attempt', async () => {
    const first = studio('较新', 3)
    write(videoDirectory(), 'p-b.json', studio('较早', 1))
    write(videoDirectory(), 'p-a.json', first)
    write(videoDirectory(), 'p-damaged.json', '{')
    write(videoDirectory(), 'p-foreign.json', { ...studio('其他站点'), owner: 'api-account:7' })
    write(videoDirectory(), 'unknown.txt', '不读取')
    const mkdir = vi.spyOn(fs, 'mkdirSync')
    const opens = vi.spyOn(fs.promises, 'open')
    const entries = await inspectVaultStudio(context())
    expect(entries.map((item) => item.state)).toEqual(['ready', 'ready', 'damaged', 'damaged'])
    expect(entries.slice(0, 2).map((item) => item.title)).toEqual(['较新', '较早'])
    expect(entries[0].preview).toContain('去看海')
    expect(await inspectVaultStudio(context())).toEqual(entries)
    expect(mkdir).not.toHaveBeenCalled()
    expect(opens.mock.calls.every(([file, mode]) => mode === 'r' && String(file).includes('video-projects'))).toBe(true)
    expect(fs.readdirSync(root)).toEqual(['video-projects'])
    expect(fs.readdirSync(videoDirectory()).sort()).toEqual(['p-a.json', 'p-b.json', 'p-damaged.json', 'p-foreign.json', 'unknown.txt'])
    expect(JSON.stringify(entries)).not.toMatch(/missing-project|其他站点|片段合成/)
    opens.mockClear()
    const result = await readVaultStudio(context(), entries[0].id)
    expect(result?.content).toBe(JSON.stringify(first))
    expect(result?.assets).toEqual(expect.arrayContaining([{ kind: 'image', ...image }, { kind: 'video', ...clip }, { kind: 'audio', ...music }]))
    expect(result?.assetIds).toHaveLength(3)
    expect(opens.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(['p-a.json'])
    write(videoDirectory(), 'p-a.json', 'broken')
    await expect(readVaultStudio(context(), entries[0].id)).resolves.toBeNull()
  })

  it('treats the video index as a migration marker and never interprets it as a list of projects', async () => {
    write(videoDirectory(), 'index.json', { version: 1, migrated: true })
    write(videoDirectory(), 'p-a.json', studio())
    expect(await inspectVaultStudio(context())).toMatchObject([{ title: '旅行', state: 'ready' }])
  })

  it.each([false, true])('preserves hashes, timestamps and the entire tree across repeated inspections (read-only: %s)', async (readOnly) => {
    const files = [
      index(['a', 'b', 'c']),
      write(chatDirectory(), 'c-a.json', conversation('a')),
      write(chatDirectory(), 'c-b.json', 'broken'),
      write(videoDirectory(), 'p-a.json', studio()),
      write(videoDirectory(), 'p-b.json', 'broken'),
    ]
    if (readOnly) for (const file of files) fs.chmodSync(file, 0o444)
    const before = snapshot()
    const mutations = [
      vi.spyOn(fs, 'mkdirSync'), vi.spyOn(fs.promises, 'mkdir'),
      vi.spyOn(fs, 'renameSync'), vi.spyOn(fs.promises, 'rename'),
      vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs.promises, 'writeFile'),
      vi.spyOn(fs, 'unlinkSync'), vi.spyOn(fs.promises, 'unlink'),
    ]
    const opens = vi.spyOn(fs.promises, 'open')
    try {
      const first = [...await inspectVaultConversations(context()), ...await inspectVaultStudio(context())]
      expect(first.map((entry) => entry.state)).toEqual(['ready', 'damaged', 'missing', 'ready', 'damaged'])
      expect([...await inspectVaultConversations(context()), ...await inspectVaultStudio(context())]).toEqual(first)
      expect(snapshot()).toEqual(before)
      expect(opens.mock.calls.every(([, mode]) => mode === 'r')).toBe(true)
      for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled()
    } finally {
      if (readOnly) for (const file of files) fs.chmodSync(file, 0o600)
    }
  })

  it('bounds aggregate reads before opening the next member even for malformed JSON', async () => {
    for (let i = 0; i < 65; i++) write(videoDirectory(), 'p-' + i + '.json', '')
    const data = 'x'.repeat(MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES)
    const read = vi.spyOn(safe, 'readSafeUtf8File').mockResolvedValue(data)
    const entries = await inspectVaultStudio(context())
    expect(entries).toHaveLength(65)
    expect(entries.every((entry) => entry.state === 'damaged')).toBe(true)
    expect(read).toHaveBeenCalledTimes(64)
  })

  it('never treats random path-like export selections as filenames or as list requests', async () => {
    index(['a'])
    write(videoDirectory(), 'p-a.json', studio())
    const read = vi.spyOn(safe, 'readSafeUtf8File')
    const list = vi.spyOn(fs.promises, 'opendir')
    await fc.assert(fc.asyncProperty(fc.string(), async (value) => {
      expect(await readVaultConversation(context(), '../' + value)).toBeNull()
      expect(await readVaultStudio(context(), value + '/a')).toBeNull()
    }))
    expect(read).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
  })

  it('refuses malformed or contradictory references before exporting any raw content', async () => {
    index(['bad'])
    const bad = conversation('bad')
    bad.conversation.draftImages = [{ assetId: '../file' }]
    write(chatDirectory(), 'c-bad.json', bad)
    const badStudio = studio()
    badStudio.project.music = clip
    write(videoDirectory(), 'p-bad.json', badStudio)
    const chats = await inspectVaultConversations(context())
    const videos = await inspectVaultStudio(context())
    expect(chats).toMatchObject([{ state: 'damaged' }])
    expect(videos).toMatchObject([{ state: 'damaged' }])
    await expect(readVaultConversation(context(), chats[0].id)).resolves.toBeNull()
    await expect(readVaultStudio(context(), videos[0].id)).resolves.toBeNull()
  })

  it('does not expose HTML, absolute paths, credentials, raw IDs or unknown fields in display text', async () => {
    const key = 'sk-veryprivate123'
    const item = conversation(key, scope, '<img src=x onerror=leak()>')
    item.conversation.messages[0].content = 'token=hello123 C:\\Users\\private\\file'
    item.conversation.messages[1].content = '密码 /home/private/file'
    index([key])
    write(chatDirectory(), 'c-' + key + '.json', { ...item, extra: 'hidden-field' })
    const project = studio('Bearer abcdefghij')
    project.project.settings.idea = 'file:///Users/private/data <script>leak()</script>'
    write(videoDirectory(), 'p-' + key + '.json', project)
    const entries = [...await inspectVaultConversations(context()), ...await inspectVaultStudio(context())]
    expect(entries.map((entry) => entry.state)).toEqual(['ready', 'ready'])
    expect(JSON.stringify(entries)).not.toMatch(/[<>]|sk-|leak|private|hello123|abcdefghij|hidden-field|file:/)
  })

  it('keeps ordinary slashes and brackets in a title so an old chat can be found by its own name', async () => {
    const titles = ['甲新年/春节安排', '图/文/视频三类资料', '3/4 进度 <重要>', '周报（1）/ 二月', 'A/B 测试']
    const hidden = ['/Users/private/a', '看 ~/private/a', 'C:\\\\private\\\\a', '放在/Users/private/a', '\\\\\\\\server\\\\private', '../private/a']
    for (const [i, title] of [...titles, ...hidden].entries()) write(chatDirectory(), 'c-c' + i + '.json', conversation('c' + i, scope, title))
    index([...titles, ...hidden].map((_, i) => 'c' + i))
    const listed = (await inspectVaultConversations(context())).map((entry) => entry.title)
    expect(listed).toHaveLength(titles.length + hidden.length)
    for (const title of titles) expect(listed).toContain(title)
    expect(listed.filter((title) => title === '历史对话')).toHaveLength(hidden.length)
  })

  it('rejects hard links, oversized files and non-files without changing originals', async () => {
    index(['link', 'large', 'dir'])
    const target = write(root, 'outside.json', conversation('link', scope, '外部数据'))
    fs.linkSync(target, path.join(chatDirectory(), 'c-link.json'))
    const big = write(chatDirectory(), 'c-large.json', '')
    fs.truncateSync(big, MAX_CHAT_HISTORY_FILE_BYTES + 1)
    fs.mkdirSync(path.join(chatDirectory(), 'c-dir.json'))
    const bigVideo = write(videoDirectory(), 'p-large.json', '')
    fs.truncateSync(bigVideo, MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES + 1)
    fs.linkSync(target, path.join(videoDirectory(), 'p-link.json'))
    expect((await inspectVaultConversations(context())).map((item) => item.state)).toEqual(['damaged', 'damaged', 'damaged'])
    expect((await inspectVaultStudio(context())).map((item) => item.state)).toEqual(['damaged', 'damaged'])
    expect(fs.lstatSync(target).nlink).toBe(3)
    expect(fs.lstatSync(big).size).toBe(MAX_CHAT_HISTORY_FILE_BYTES + 1)
  })

  it('does not follow an account directory junction to another owner', async () => {
    const destination = path.join(root, 'elsewhere')
    write(destination, 'p-secret.json', studio('外部数据'))
    fs.mkdirSync(path.dirname(videoDirectory()))
    fs.symlinkSync(destination, videoDirectory(), 'junction')
    const list = vi.spyOn(fs.promises, 'opendir')
    const entries = await inspectVaultStudio(context())
    expect(entries).toMatchObject([{ state: 'damaged' }])
    expect(list).not.toHaveBeenCalled()
    expect(JSON.stringify(entries)).not.toContain('外部数据')
  })

  it('rejects a stale lease after an asynchronous read instead of swallowing it as a damaged item', async () => {
    index(['a', 'b'])
    write(chatDirectory(), 'c-a.json', conversation('a'))
    write(videoDirectory(), 'p-a.json', studio())
    const opens = vi.spyOn(fs.promises, 'open')
    const ctx = { ...context(), assertCurrent() { if (opens.mock.calls.length) throw new Error('会话已失效') } }
    await expect(inspectVaultConversations(ctx)).rejects.toThrow('会话已失效')
    expect(opens).toHaveBeenCalledTimes(1)
    opens.mockClear()
    await expect(inspectVaultStudio(ctx)).rejects.toThrow('会话已失效')
    expect(opens).toHaveBeenCalledTimes(1)
  })

  it('checks the lease on a failed read before opening the next item', async () => {
    index(['a', 'b'])
    let stale = false
    const ctx = { ...context(), assertCurrent() { if (stale) throw new Error('会话已失效') } }
    const original = safe.readSafeUtf8File
    const read = vi.spyOn(safe, 'readSafeUtf8File')
      .mockImplementationOnce(original)
      .mockImplementationOnce(async () => { stale = true; throw new Error('读取失败') })
    await expect(inspectVaultConversations(ctx)).rejects.toThrow('会话已失效')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not absorb a lease exception between listing the studio folder and opening its first member', async () => {
    write(videoDirectory(), 'p-a.json', studio())
    const listing = vi.spyOn(fs.promises, 'opendir')
    const read = vi.spyOn(safe, 'readSafeUtf8File')
    let rejected = false
    const ctx = {
      ...context(),
      assertCurrent() {
        if (listing.mock.calls.length && !rejected) {
          rejected = true
          throw new Error('账号已切换')
        }
      },
    }
    await expect(inspectVaultStudio(ctx)).rejects.toThrow('账号已切换')
    expect(read).not.toHaveBeenCalled()
  })
})
