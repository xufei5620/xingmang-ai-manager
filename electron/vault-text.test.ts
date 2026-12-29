import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatHistoryDirectoryName } from './ai-chat-history-store'
import { accountRealms } from './realm-account'
import { videoStudioProjectsDirectoryName } from './video-studio-project-store'
import type { VaultContext } from './vault-context'
import * as history from './vault-conversations'
import { inspectVaultProjects } from './vault-projects'
import { readVaultText } from './vault-text'

const owner = 'xm-account:7'
let context: VaultContext

beforeEach(() => {
  const userData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-text-')))
  const { siteId, origin } = accountRealms['xm-account']
  context = {
    userData, legacyOutputRoot: path.join(userData, 'output'),
    identity: { siteId, accountOrigin: origin, realmId: 'xm-account', userId: '7', sessionRevision: 1 },
    assertCurrent() {},
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(context.userData, { recursive: true, force: true })
})

function put(file: string, value: object) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

async function chat(content: string, answer = '') {
  const directory = path.join(context.userData, 'chat-history', chatHistoryDirectoryName(owner))
  const index = path.join(directory, 'index.json')
  const file = path.join(directory, 'c-a.json')
  put(index, { version: 3, owner, conversations: [{ key: 'a', id: 'chat-id' }] })
  put(file, {
    version: 3, owner, extra: 'private-data',
    conversation: {
      id: 'chat-id', title: '旧聊天', draft: 'unsent', settings: { systemPrompt: 'instructions' },
      messages: [
        { id: 'u', role: 'user', content, files: [{ name: 'hidden-file', text: 'attachment' }] },
        { id: 'a', role: 'assistant', content: answer, reasoning: 'thoughts' },
      ],
    },
  })
  const [entry] = await history.inspectVaultConversations(context)
  return { entry, file, index }
}

describe('vault text details', () => {
  it('preserves full ordered messages, indentation and line breaks without attachments, drafts or reasoning', async () => {
    const body = '第一句\n\n  ' + '看看海'.repeat(200) + '\n最后一句'
    const { entry, file } = await chat(body, '1/2 杯水\n  下一步')
    const before = fs.readFileSync(file)
    const text = await readVaultText(context, { ...entry, preview: 'forged preview', title: 'forged title' })
    expect(text).toBe('我\n' + body + '\n\nAI\n1/2 杯水\n  下一步')
    expect(fs.readFileSync(file)).toEqual(before)
  })

  it('returns no draft text for a conversation without any message body', async () => {
    const { entry } = await chat('  \n', '')
    await expect(readVaultText(context, entry)).resolves.toBe('')
  })

  it('rereads the committed index and rejects removed, replaced or out-of-scope items', async () => {
    const { entry, file, index } = await chat('原来的正文')
    const other = { ...context, identity: { ...context.identity, userId: '8' } }
    await expect(readVaultText(other, entry)).rejects.toThrow()
    put(index, { version: 3, owner, conversations: [] })
    await expect(readVaultText(context, entry)).rejects.toThrow()
    await chat('新正文')
    await expect(readVaultText(context, entry)).resolves.toContain('新正文')
    put(file, { version: 3, owner: 'api-account:7', conversation: { id: 'chat-id', messages: [] } })
    await expect(readVaultText(context, entry)).rejects.toThrow()
  })

  it('checks the lease again after the last awaited reader returns', async () => {
    const { entry } = await chat('迟到的正文')
    const source = await history.readVaultConversation(context, entry.id)
    let stale = false
    const lease = { ...context, assertCurrent() { if (stale) throw new Error('已切换') } }
    vi.spyOn(history, 'readVaultConversation').mockImplementationOnce(async () => {
      stale = true
      return source
    })
    await expect(readVaultText(lease, entry)).rejects.toThrow('已切换')
  })

  it('rejects media, task and placeholder selections before reading any files', async () => {
    const { entry } = await chat('一个问题')
    const opens = vi.spyOn(fs.promises, 'open')
    for (const state of ['missing', 'damaged'] as const) {
      await expect(readVaultText(context, { ...entry, state })).rejects.toThrow()
    }
    for (const kind of ['image', 'video', 'task'] as const) {
      await expect(readVaultText(context, { ...entry, kind })).rejects.toThrow()
    }
    expect(opens).not.toHaveBeenCalled()
  })

  it('hides inline credentials, paths and active content but keeps surrounding text', async () => {
    const { entry } = await chat([
      '第一行', '密码：hidden-pass', 'key=hidden-key', 'Bearer hidden-bearer',
      'sk-hiddenvalue', 'C:\\Users\\hidden-name\\a.txt', '位于/Users/hidden-name/a.txt',
      '\\\\hidden-server\\share', 'file:///hidden-file', 'data:image/png;base64,hidden-image',
      '<script>hidden-code()</script>', '末行',
    ].join('\n'), '回答')
    const text = await readVaultText(context, entry)
    expect(text).not.toMatch(/hidden|<script|file:|data:|Users|sk-|\\\\/)
    expect(text).toMatch(/第一行[\s\S]+末行[\s\S]+回答/)
  })

  it('keeps ordinary code, fractions and inline web links as plain text while hiding local paths and signed URL values', async () => {
    const body = '图/文 1/2\nconst xml = "<note>hello</note>"\n请参考 https://example.test/docs/start?a=1 和后文'
    const { entry } = await chat(body, [
      '可见前缀，保存在/home/hidden-name/file.txt，保留后文',
      '打开 D:\\Private Folder\\hidden-name.txt。继续',
      '网址 https://example.test/demo?token=hidden-sign&format=png 仍可读',
    ].join('\n'))
    const text = await readVaultText(context, entry)
    expect(text).toContain(body)
    expect(text).toMatch(/可见前缀，保存在.*，保留后文\n打开 .*。继续/)
    expect(text).toContain('https://example.test/demo?')
    expect(text).toContain('&format=png 仍可读')
    expect(text).not.toMatch(/hidden|Private|\/home\//)
  })

  it('keeps unknown fields and path-like values out of all messages with random inputs', async () => {
    const { entry } = await chat('保留')
    const read = vi.spyOn(history, 'readVaultConversation')
    await fc.assert(fc.asyncProperty(fc.string(), async (suffix) => {
      const messages = [
        { role: 'user', content: '保留\nD:\\private-item\\' + suffix, extra: 'private-data' },
        { role: 'assistant', content: '保留\n/home/private-item/' + suffix, reasoning: 'thoughts' },
      ]
      read.mockResolvedValueOnce({ content: JSON.stringify({ conversation: { messages } }), assets: [], assetIds: [] })
      expect(await readVaultText(context, entry)).not.toMatch(/private-item|private-data|thoughts|attachment/)
    }))
  })

  it('bounds oversized transcripts with an explicit notice and no split Unicode character', async () => {
    const limit = 2 * 1024 * 1024
    const { entry } = await chat('🌊'.repeat(limit / 2), '看不到的末尾')
    const text = await readVaultText(context, entry)
    expect(text.length).toBeLessThanOrEqual(limit)
    expect(text).toMatch(/^我\n🌊/)
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|看不到的末尾/)
    expect(text).toMatch(/仅显示部分内容。$/)
  })

  it('shows the idea, prompts and captions of each shot without opening linked media or projects', async () => {
    const file = path.join(context.userData, 'video-projects', videoStudioProjectsDirectoryName(owner), 'p-a.json')
    const project = {
      version: 1, settings: { idea: '日出日落', other: 'hidden-setting' },
      shots: [
        { prompt: '朝霞', caption: '早上好', image: { assetId: 'A'.repeat(43), path: 'hidden-path' } },
        { prompt: '晚风', caption: '晚安\npassword=hidden-value' },
      ],
    }
    put(file, { version: 1, canvasProjectId: 'hidden-project', project })
    const [entry] = await history.inspectVaultStudio(context)
    const text = await readVaultText(context, entry)
    expect(text).toMatch(/日出日落[\s\S]+镜头 1[\s\S]+朝霞[\s\S]+早上好[\s\S]+镜头 2[\s\S]+晚风[\s\S]+晚安/)
    expect(text).not.toMatch(/hidden|AAAAA|settings/)
    put(file, { version: 1, project: { ...project, owner: 'xm-account:9' } })
    await expect(readVaultText(context, entry)).rejects.toThrow()
  })

  it('reads archived canvas notes, prompts, outputs and subtitles without loading asset bytes or touching the project', async () => {
    const id = randomUUID()
    const file = path.join(context.userData, 'canvas-projects', 'user-7', id + '.json')
    const assetId = 'B'.repeat(43)
    const asset = path.join(context.legacyOutputRoot, 'user-7', '2026-12-01', 'xingmang-' + assetId + '.png')
    put(asset, Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'))
    function node(kind: string, data: object) {
      return { kind, id: kind, definitionVersion: 1, position: { x: 0, y: 0 }, data: { prompt: '', model: '', ...data } }
    }
    const workflow = {
      schemaVersion: 2, name: '海报', edges: [],
      nodes: [
        node('note', { settings: { text: '便签\n下一行', other: 'hidden-setting' } }),
        node('text-generate', { prompt: '写一句话', outputText: '海风吹来\nBearer hidden-token' }),
        node('image-input', { result: { kind: 'image', assetId } }),
      ],
      sequences: [{
        id: 's', name: '短片', aspectRatio: '16:9', fps: 24, clips: [],
        subtitles: [{ id: 'sub', text: '致海风', startSeconds: 0, durationSeconds: 1 }],
      }],
    }
    put(file, { version: 3, id, archivedAt: '2026-12-01T00:00:00Z', workflow })
    const [entry] = await inspectVaultProjects(context)
    expect(entry.state).toBe('ready')
    const opens = vi.spyOn(fs.promises, 'open')
    const before = fs.statSync(file).mtimeMs
    const text = await readVaultText(context, entry)
    expect(text).toMatch(/已归档[\s\S]+便签\n下一行[\s\S]+写一句话[\s\S]+海风吹来[\s\S]+致海风/)
    expect(text).not.toMatch(/hidden|BBBBB|assetId|workflow|schemaVersion/)
    expect(opens.mock.calls.map(([name]) => String(name))).toEqual([file])
    expect(fs.statSync(file).mtimeMs).toBe(before)
    put(file, { version: 3, id, userId: 9, workflow })
    await expect(readVaultText(context, entry)).rejects.toThrow()
  })
})
