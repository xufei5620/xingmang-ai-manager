import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { chatHistoryDirectoryName, createAiChatHistoryStore } from '../../ai-chat-history-store'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { collectTransferText, parseTransferText, TransferTextError } from './device-transfer-text'
import type { UiDomainEnvironment } from './types'

describe('parseTransferText', () => {
  it('exports only the visible title and body without secrets, paths or attachment details', () => {
    const result = parseTransferText({
      title: '我的文件 C:\\Users\\private\\chat.txt',
      owner: 'ignored',
      settings: { systemPrompt: 'private instructions' },
      messages: [
        { role: 'user', content: '列出 /home/private/docs/report.txt', files: [{ name: 'private', text: 'private' }] },
        { role: 'assistant', content: '请保管好 Bearer sample-private-value', reasoning: 'private' },
      ],
    })
    expect(result.title).toContain('我的文件')
    expect(result.messages[0].content).toContain('列出')
    expect(result.messages[1].content).toContain('请保管好')
    expect(JSON.stringify(result)).not.toMatch(/private|ignored|owner|reasoning|files|settings|systemPrompt/i)
  })

  it.each(['', '  \n'])('takes a reply the old version left unfinished while the AI was thinking (%j)', (content) => {
    const result = parseTransferText({ title: '旧对话', messages: [
      { role: 'user', content: '春天种什么花？' },
      { role: 'assistant', status: 'streaming', content, reasoning: '只想到一半' },
    ] })
    expect(result.messages).toEqual([{ role: 'user', content: '春天种什么花？' }, { role: 'assistant', content: '（没有可迁移的回复文字）' }])
    expect(() => parseTransferText({ title: '旧对话', messages: [{ role: 'assistant', status: 'complete', content }] })).toThrow(TransferTextError)
  })

  it('masks local paths and runtime payloads without losing ordinary links or code indentation', () => {
    const messages = [
      '见 C:\\Users\\private\\report.txt 或 https://example.org/docs/report.txt',
      '打开 "/Users/private name/docs/plan.txt"、file:///tmp/private.txt 或 \\\\private\\share\\docs\\a.doc',
      '  hello\n    world\n  // keep this comment\n  /srv/private/source',
      'data:image/png;base64,cHJpdmF0ZQ== blob:private/secret',
      'api_key=private-value 以及 sk-private-thing.hiddentail 和 sub-private0thing1private2',
    ].map(content => ({ role: 'user', content }))
    const result = parseTransferText({ title: '  ', messages })
    expect(result.title).toBe('未命名对话')
    expect(result.messages[0].content).toContain('或 https://example.org/docs/report.txt')
    expect(result.messages[2].content).toContain('  hello\n    world\n  // keep this comment\n  ')
    expect(JSON.stringify(result)).not.toMatch(/private|hiddentail|file:|blob:|data:image|cHJpdmF0ZQ/i)
    expect(parseTransferText(result)).toEqual(result)
  })

  it('keeps ordinary words that only look like a path or a key', () => {
    const texts = [
      '主题支持红色/绿色/蓝色三种，默认红色。',
      '每月 100 元/人/月，运费另算',
      '<ul><li>一</li></ul></p></div>',
      '调用 /v1/chat/completions、/api/user/self，图片在 /img/logo.png',
      "router.push('/home') 和 GET /users，再看 /tmp",
      '<script src="//cdn.example.org/a/b.js"></script>',
      String.raw`正则 "\\d+\\w/\\s" 和换行 \\ 下一行`,
      '交给 sub-agents 按 sub-category 分开做',
      'src/pages/home/index.tsx 里 import ../home/a/b',
    ]
    const messages = texts.map(content => ({ role: 'user', content }))
    expect(parseTransferText({ title: '红/绿/蓝', messages })).toEqual({ title: '红/绿/蓝', messages })
  })

  it('stops a path where the sentence goes on', () => {
    const read = (content: string) => parseTransferText({ messages: [{ role: 'user', content }] }).messages[0].content
    expect(read('把 D:\\work\\private.txt 和 b/c 都改了')).toBe('把 [本机路径] 和 b/c 都改了')
    expect(read('Compare /Users/private/a.txt with b/c please')).toBe('Compare [本机路径] with b/c please')
    expect(read('/home/private name/docs/plan.txt')).toBe('[本机路径]')
    expect(read('{"at":"C:\\\\Users\\\\private\\\\a.txt","on":"\\\\\\\\private\\\\share\\\\a.txt"}')).toBe('{"at":"[本机路径]","on":"[本机路径]"}')
  })

  it('hides the whole path when a computer or a folder has a Chinese name', () => {
    const read = (content: string) => parseTransferText({ messages: [{ role: 'user', content }] }).messages[0].content
    for (const path of [
      String.raw`\\文件服务器\共享\private.txt`, String.raw`\\\\文件服务器\\共享\\private.txt`, String.raw`C:\Users\张三\我的 文档\private.txt`,
      String.raw`D:\资料\我的 个人 文档\private.txt`, '/Users/alice/My 文档/秘密/private.txt', '/home/张三/我的 文档/private.txt',
      String.raw`\/Users\/alice\/private.txt`, String.raw`\/home\/张三\/我的 文档\/private.txt`,
      '/Users/alice/v1.2 beta/secret/private.txt', String.raw`D:\a.b c\secret\private.txt`, '/data/alice/private.txt', '/run/media/alice/private.txt',
    ]) {
      expect(read(`打开 ${path}，再看`)).toBe('打开 [本机路径]，再看')
      expect(read(`{"at":"${path}"}`)).toBe('{"at":"[本机路径]"}')
    }
    // Still the customer's own words, not a folder.
    expect(read(String.raw`把 D:\work\a.txt 和 b\c 都改了`)).toBe(String.raw`把 [本机路径] 和 b\c 都改了`)
    expect(read('把 /Users/alice/a.ts 和 src/b.ts 都改了')).toBe('把 [本机路径] 和 src/b.ts 都改了')
    expect(read('把 /Users/alice/work 和 b/c 都改了')).toBe('把 [本机路径] 和 b/c 都改了')
    expect(read(String.raw`把 D:\work 和 E:\home 都改了`)).toBe('把 [本机路径] 和 [本机路径] 都改了')
    for (const kept of [String.raw`{"url":"https:\/\/example.org\/home\/page"}`, String.raw`"\\\\d+\\\\w" 和 "\\(a\\)"`]) expect(read(kept)).toBe(kept)
  })

  it('hides a private folder name wherever the space is, with random inputs', () => {
    const name = fc.stringMatching(/^[一-龥a-z]{1,5}$/)
    fc.assert(fc.property(fc.array(name, { minLength: 1, maxLength: 3 }), fc.constantFrom('/', '\\'), (words, slash) => {
      const root = slash === '/' ? '/Users/' : 'C:\\Users\\'
      const content = `${root}${words.join(' ')}${slash}secret.txt`
      const read = parseTransferText({ messages: [{ role: 'user', content }] }).messages[0].content
      if (slash === '\\' || words.length < 3) expect(read).toBe('[本机路径]')
    }))
  })

  it('never changes slashes between ordinary words with random inputs', () => {
    const word = fc.stringMatching(/^[一-龥]{1,6}$|^[1-9]{1,3} 元$|^v[1-9]$|^li$|^div$/)
    fc.assert(fc.property(fc.array(word, { minLength: 1, maxLength: 6 }), fc.constantFrom('/', ' / ', '</', '/ '), (words, slash) => {
      const content = `${slash}${words.join(slash)}。`
      expect(parseTransferText({ messages: [{ role: 'user', content }] }).messages[0].content).toBe(content)
    }))
  })

  it('replaces old attachment-only messages without copying their contents or file names', () => {
    const result = parseTransferText({ messages: [
      { role: 'user', content: '', files: [{ name: 'private', text: 'private' }] },
      { role: 'assistant', content: null, assets: [{ assetId: 'private' }] },
      { role: 'assistant', video: { clip: { assetId: 'private' } } },
    ] })
    expect(result.messages.map(message => message.content)).toEqual(Array(3).fill('（附件未迁移）'))
  })

  it('rejects a malformed or excessive conversation as a whole', () => {
    const message = { role: 'user', content: '有正文' }
    for (const value of [
      null, {}, { messages: [] }, { title: 123, messages: [message] }, { title: 'a'.repeat(257), messages: [message] },
      { messages: [message, { role: 'system', content: 'private' }] }, { messages: [message, null] },
      { messages: [{ role: 'assistant', content: {} }] }, { messages: [message, { role: 'user', content: '' }] },
      { messages: Array(20_001).fill(message) }, { messages: [{ role: 'user', content: '你'.repeat(350_000) }] },
    ]) expect(() => parseTransferText(value)).toThrow(TransferTextError)
  })

  it('drops all additional metadata with random inputs', () => {
    fc.assert(fc.property(fc.jsonValue(), extra => {
      const result = parseTransferText({
        title: '标题', extra, settings: extra, draft: extra, messages: [{ role: 'assistant', content: '回答', reasoning: extra, extra }],
      })
      expect(result).toStrictEqual({ title: '标题', messages: [{ role: 'assistant', content: '回答' }] })
    }))
  })
})

const lease: UiAccountLease = { siteId: 'xm', userId: 42, sessionRevision: 3 }

function summary(conversationId: string) {
  return { owner: { siteId: lease.siteId, userId: lease.userId }, conversationId, title: '对话 ' + conversationId }
}

function snapshot(owner = 'xm-account:42') {
  return {
    index: JSON.stringify({ version: 3, owner, conversations: [{ key: 'local', id: 'classic' }], draftConversation: { title: '草稿' } }),
    conversations: [
      { key: 'removed', content: 'ignored invalid entry' },
      { key: 'local', content: JSON.stringify({ version: 3, owner, conversation: {
        id: 'classic', title: '经典对话', messages: [{ id: '1', role: 'user', content: '往事', reasoning: '秘密' }],
      } }) },
    ],
  }
}

function fixture() {
  const listConversations = vi.fn<(input: { cursor?: string }) => Promise<unknown>>()
    .mockResolvedValue({ ok: true, data: { items: [], nextCursor: null, hasMore: false } })
  const getConversation = vi.fn<(input: { conversationId: string; beforeMessageId?: string }) => Promise<unknown>>()
    .mockImplementation(async ({ conversationId }) => ({
      ok: true, data: { ...summary(conversationId), messages: [{ messageId: 'm', role: 'user', content: '一句话' }] },
    }))
  const read = vi.fn<(scope: string) => Promise<unknown>>().mockResolvedValue({ index: null, conversations: [] })
  const forbidden = vi.fn(() => { throw new Error('用例中禁止发消息、写入或读取隐藏对话') })
  const environment = {
    readAccountLease: () => lease, whenChatReady: async () => undefined,
    nativeChat: { listConversations, getConversation, sendMessage: forbidden, hosted: forbidden },
    hostOptions: { chatHistory: { read, write: forbidden } }, hostedChats: forbidden, currentBusiness: forbidden,
  } as unknown as UiDomainEnvironment
  const check = vi.fn<() => void>()
  return { listConversations, getConversation, read, forbidden, check, collect: (account = lease) => collectTransferText(environment, account, check) }
}

describe('collectTransferText', () => {
  it('follows both cursors, restores chronological text and reads only the indexed classic conversations', async () => {
    const f = fixture()
    f.listConversations.mockImplementation(async ({ cursor }) => ({ ok: true, data: {
      items: [summary(cursor ? 'second' : 'first')], hasMore: !cursor, nextCursor: cursor ? null : 'first',
    } }))
    f.getConversation.mockImplementation(async ({ conversationId, beforeMessageId }) => {
      const latest = conversationId === 'first' && !beforeMessageId
      const messages = latest ? [
        { messageId: '2', role: 'reasoning', content: '秘密' },
        { messageId: '3', role: 'tool', content: '秘密' },
        { messageId: '4', role: 'system', content: '秘密' },
        { messageId: '5', role: 'assistant', content: '回答', fileChanges: { items: ['秘密'] } },
      ] : [{ messageId: '1', role: 'user', content: '提问' }]
      return { ok: true, data: {
        ...summary(conversationId), messages,
        historyPagination: { hasEarlier: latest, nextBeforeMessageId: latest ? '2' : null },
      } }
    })
    f.read.mockResolvedValue(snapshot())
    expect(await f.collect()).toEqual([
      { title: '对话 first', messages: [{ role: 'user', content: '提问' }, { role: 'assistant', content: '回答' }] },
      { title: '对话 second', messages: [{ role: 'user', content: '提问' }] },
      { title: '经典对话', messages: [{ role: 'user', content: '往事' }] },
    ])
    expect(f.listConversations.mock.calls[1][0].cursor).toBe('first')
    expect(f.getConversation.mock.calls[1][0].beforeMessageId).toBe('2')
    expect(f.read).toHaveBeenCalledWith('xm-account:42')
    expect(f.forbidden).not.toHaveBeenCalled()
  })

  it('leaves both original files byte-identical when the same user number is on the historical site', async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), 'xm-transfer-text-'))
    try {
      const scope = 'api-account:42'
      const history = createAiChatHistoryStore({ root })
      const { index, conversations } = snapshot(scope)
      await history.write({ scope, index, keys: ['local'], put: [conversations[1]] })
      const folder = path.join(root, chatHistoryDirectoryName(scope))
      const originals = () => Promise.all(['index.json', 'c-local.json'].map(name => readFile(path.join(folder, name))))
      const before = await originals()
      const f = fixture()
      f.read.mockImplementation(history.read)
      await expect(f.collect({ ...lease, siteId: 'api' })).resolves.toMatchObject([{ title: '经典对话' }])
      expect(await originals()).toEqual(before)
      expect(f.read).toHaveBeenCalledWith(scope)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses a missing file, malformed record, wrong id or scope instead of returning a partial list', async () => {
    const { index, conversations } = snapshot()
    const withMessages = (messages: unknown[]) => ({ index, conversations: [{
      key: 'local', content: JSON.stringify({ owner: 'xm-account:42', version: 3, conversation: { id: 'classic', messages } }),
    }] })
    const item = { id: '1', role: 'user', content: '问题' }
    for (const source of [
      { index: '{', conversations }, { index, conversations: [] }, { index, conversations: [...conversations, conversations[1]] },
      snapshot('api-account:42'), { index, conversations: snapshot('xm-account:43').conversations },
      { index: index.replace('classic', 'wrong'), conversations }, { index: index.replace('"version":3', '"version":4'), conversations },
      withMessages([item, item]), withMessages([{ ...item, owner: 'api-account:42' }]), withMessages([{ ...item, hidden: true }]),
    ]) {
      const f = fixture()
      f.read.mockResolvedValue(source)
      await expect(f.collect()).rejects.toThrow(TransferTextError)
    }
  })

  it('refuses mixed owners, missing history, live turns and inconsistent pagination', async () => {
    const row = summary('first')
    for (const change of [
      { owner: { ...row.owner, siteId: 'api' } }, { owner: { ...row.owner, userId: 43 } },
      { conversationId: 'other' }, { runState: 'running' }, { hidden: true }, { messages: [{ messageId: 'm', role: 'system', historyMissing: true }] },
      { historyPagination: { hasEarlier: true, nextBeforeMessageId: null } },
      { historyPagination: { hasEarlier: true, nextBeforeMessageId: 'm' } },
    ]) {
      const f = fixture()
      f.listConversations.mockResolvedValue({ ok: true, data: { items: [row], hasMore: false, nextCursor: null } })
      f.getConversation.mockResolvedValue({ ok: true, data: {
        ...row, messages: [{ messageId: 'm', role: 'user', content: '提问' }], ...change,
      } })
      await expect(f.collect()).rejects.toThrow(TransferTextError)
    }
  })

  it('rejects hidden conversations and cross-site owners before asking for their details', async () => {
    for (const change of [{ owner: { ...lease, siteId: 'api' } }, { hidden: true }]) {
      const f = fixture()
      f.listConversations.mockResolvedValue({ ok: true, data: { items: [{ ...summary('first'), ...change }], hasMore: false, nextCursor: null } })
      await expect(f.collect()).rejects.toThrow(TransferTextError)
      expect(f.getConversation).not.toHaveBeenCalled()
    }
  })

  it('checks the lease again after each read and never exposes raw service failures', async () => {
    const f = fixture()
    f.listConversations.mockRejectedValueOnce(new Error('C:\\private\\data'))
    await expect(f.collect()).rejects.toThrow('未能完整读取本机对话，请稍后重试。')
    f.read.mockImplementation(async () => {
      f.check.mockImplementation(() => { throw new Error('private') })
      return snapshot()
    })
    await expect(f.collect()).rejects.toThrow('账号已切换，请重新选择要迁移的内容。')
  })

  it('preserves the transfer coordinator’s account-switch signal during a pending read', async () => {
    const f = fixture()
    const changed = Object.assign(new Error('登录状态已变化，请重新打开数据隐私。'), { code: 'ACCOUNT_SWITCHED' })
    f.listConversations.mockImplementation(async () => {
      f.check.mockImplementation(() => { throw changed })
      return { ok: true, data: { items: [], hasMore: false, nextCursor: null } }
    })
    await expect(f.collect()).rejects.toBe(changed)
    expect(f.read).not.toHaveBeenCalled()
  })

  it('allows exactly 200 conversations and refuses the entire 201st including across editions', async () => {
    const f = fixture()
    const items = Array.from({ length: 200 }, (_, index) => summary(String(index)))
    f.listConversations.mockImplementation(async ({ cursor }) => ({ ok: true, data: {
      items: cursor ? items.slice(100) : items.slice(0, 100), hasMore: !cursor, nextCursor: cursor ? null : '99',
    } }))
    await expect(f.collect()).resolves.toHaveLength(200)
    f.read.mockResolvedValue(snapshot())
    await expect(f.collect()).rejects.toThrow('一次最多迁移 200 段对话')
    items.push(summary('201'))
    await expect(f.collect()).rejects.toThrow('一次最多迁移 200 段对话')
  })
})
