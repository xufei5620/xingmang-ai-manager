import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import zlib from 'node:zlib'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatActivityRecord,
  ChatMessageRecord,
  ChatTurnFileChanges,
} from '../../../xingmang/core/chat-contract'
import { setRelocatedFolderPolicy } from '../../relocated-folders'
import { NATIVE_CHAT_CUSTOMER_MESSAGES } from '../types'
import { createNativeChatHistoryReader } from './index'
import { forEachJsonLine, stripVerbatimPrefix } from './history-files'
import { describeHistoryFile, hideLocalPaths } from './transcript'
import type { HistoryActivityRecord, HistoryMessageRecord, HistoryTurnFileChanges, NativeChatHistoryPage } from './types'
import { ZstdOutputLimitError, decompressZstdFrames, splitZstdFrames } from './zstd-frames'

const executableModes: unknown[] = []
vi.mock('../../tool-installation', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tool-installation')>(),
  resolveCliCommand: async (_provider: unknown, _env: unknown, mode: unknown) => {
    executableModes.push(mode)
    return { executable: '/fake/codex', argv: [] }
  },
}))

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never

// Only the service can add local questions, dispatch evidence and missing-turn notices.
const _verifyMessageParity: AssertEqual<HistoryMessageRecord, Omit<ChatMessageRecord, 'question' | 'requestSent' | 'historyMissing'>> = true
const _verifyMissingFlag: AssertEqual<Pick<ChatMessageRecord, 'historyMissing'>, { readonly historyMissing?: true }> = true
const _verifyActivityParity: AssertEqual<HistoryActivityRecord, ChatActivityRecord> = true
const _verifyFileChangesParity: AssertEqual<HistoryTurnFileChanges, ChatTurnFileChanges> = true
void [_verifyMessageParity, _verifyMissingFlag, _verifyActivityParity, _verifyFileChangesParity]

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'
const CODEX_ID = '01a2b1e2-d526-74f2-8170-0226e6808521'
const WORKER_ID = 'xm-dsh-11111111-2222-4333-8444-555555555555'
const VENDOR_ID = 'session-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const AT = '2026-12-26T10:00:00.000Z'

let root: string
let home: string
let project: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-history-')))
  home = path.join(root, 'home')
  project = path.join(home, '项目 文件夹')
  fs.mkdirSync(project, { recursive: true })
})

afterEach(() => {
  setRelocatedFolderPolicy(null)
  fs.rmSync(root, { recursive: true, force: true })
})

function brief(page: NativeChatHistoryPage): string[] {
  return page.messages.map((message) => {
    const step = message.activity && message.role === 'tool' ? ` ${message.activity.kind}/${message.activity.status}` : ''
    const state = message.status === 'completed' ? '' : ` [${message.status}${message.stopReason ? ` ${message.stopReason}` : ''}]`
    return `${message.role}:${message.content}${step}${state}`
  })
}

const READ_FAILED = {
  ok: false,
  error: {
    code: 'CONVERSATION_READ_FAILED',
    chatErrorCode: 'CONVERSATION_READ_FAILED',
    customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_READ_FAILED,
    retryable: true,
    actionHint: 'retry',
  },
}

// 再读多少次都一样，不能叫客户重试。
const TOO_LARGE = {
  ok: false,
  error: { ...READ_FAILED.error, customerMessage: '这段对话过长，暂时打不开。', retryable: false, actionHint: 'none' },
}

/** 把文件夹搬到主目录外面，原处留一个联接，跟「C 盘搬家」留下的一样。 */
function moveAway(folder: string): string {
  const target = path.join(root, 'other-disk', path.basename(folder))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.renameSync(folder, target)
  fs.symlinkSync(target, folder, 'junction')
  return target
}

function followRelocatedFolders(homeDirectories: string[] = [home]): void {
  setRelocatedFolderPolicy({ homeDirectories, acceptsTarget: () => true })
}

// ---------------------------------------------------------------- Claude

let rowNumber = 0

function claudeRow(type: 'user' | 'assistant', content: unknown, extra: Record<string, unknown> = {}, message: Record<string, unknown> = {}) {
  rowNumber += 1
  return { type, uuid: `row-${rowNumber}`, isSidechain: false, cwd: project, timestamp: AT, message: { role: type, model: 'claude-x', content, ...message }, ...extra }
}

const said = (text: string, extra = {}) => claudeRow('user', [{ type: 'text', text }], { rowSource: 'local', ...extra })
const answered = (text: string, extra = {}) => claudeRow('assistant', [{ type: 'text', text }], extra)
const called = (id: string, name: string, input: unknown) => claudeRow('assistant', [{ type: 'tool_use', id, name, input }])
const returned = (id: string, content: unknown, extra = {}, isError = false) =>
  claudeRow('user', [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }], extra)

function claudeFile(folder = 'any-folder'): string {
  return path.join(home, '.claude', 'projects', folder, `${CLAUDE_ID}.jsonl`)
}

function writeClaude(rows: readonly unknown[], file = claudeFile()): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n')
  return file
}

function readClaude(extra: Record<string, unknown> = {}) {
  return createNativeChatHistoryReader({ claude: { env: {}, userHome: home } })
    .read({ providerId: 'claude', nativeSessionId: CLAUDE_ID, projectFolder: project, ...extra })
}

async function claudePage(rows: readonly unknown[]): Promise<NativeChatHistoryPage> {
  writeClaude(rows)
  const result = await readClaude()
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

describe('claude history', () => {
  it('keeps words, thinking and steps in the order they happened', async () => {
    const page = await claudePage([
      { type: 'ai-title', aiTitle: '看看文件' },
      said('看看有哪些文件'),
      claudeRow('assistant', [{ type: 'thinking', thinking: '先列一下。' }], { thinkingDurationMs: 1200 }),
      answered('我先看一下。', {}),
      called('t1', 'Bash', { command: `ls "${project}/src"`, description: '列出文件' }),
      returned('t1', `${project}/src/a.ts\n${home}/.ssh/config`),
      called('t2', 'mcp__docs__search', { query: 'x' }),
      returned('t2', [{ type: 'text', text: 'found' }]),
      answered('看完了。'),
    ])
    expect(brief(page)).toEqual([
      'user:看看有哪些文件',
      'reasoning:先列一下。',
      'assistant:我先看一下。',
      'tool: command/completed',
      'tool: connector/completed',
      'assistant:看完了。',
    ])
    expect(page).toMatchObject({ title: '看看文件', modelId: 'claude-x', updatedAt: AT, incomplete: false, hasEarlier: false })
    expect(page.messages[1]!.activity).toMatchObject({ kind: 'thinking', durationMs: 1200, sequence: 1 })
    expect(page.messages[3]!.activity).toMatchObject({ command: 'ls "src"', label: '列出文件', output: 'src/a.ts\n~/.ssh/config', sequence: 2 })
    expect(page.messages[4]).toMatchObject({ toolName: 'search', activity: { connectorName: 'docs', output: 'found' } })
  })

  it('reports file changes relative to the project and only the name of files outside of it', async () => {
    const outside = path.join(root, 'elsewhere', 'b.txt')
    const page = await claudePage([
      said('改两个文件'),
      called('t1', 'Write', { file_path: path.join(project, 'sub', 'a.txt') }),
      returned('t1', 'ok', { toolUseResult: { type: 'create', filePath: path.join(project, 'sub', 'a.txt'), content: 'one\ntwo\n' } }),
      called('t2', 'Edit', { file_path: outside }),
      returned('t2', 'ok', { toolUseResult: { filePath: outside, structuredPatch: [{ lines: [' x', '-y', '+z', '+w'] }] } }),
      called('t3', 'Edit', { file_path: path.join(project, 'c.txt') }),
      returned('t3', 'no match', { toolUseResult: 'Error' }, true),
      answered('好了。'),
    ])
    expect(page.messages.at(-1)!.fileChanges).toMatchObject({
      totalCount: 2,
      complete: true,
      items: [
        { relativePath: 'sub/a.txt', kind: 'added', linesAdded: 2, linesRemoved: 0, outsideProjectFolder: false },
        { relativePath: 'b.txt', kind: 'modified', linesAdded: 2, linesRemoved: 1, outsideProjectFolder: true },
      ],
    })
    expect(brief(page)[3]).toBe('tool: edit-file/failed [failed]')
    expect(JSON.stringify(page)).not.toContain(root)
  })

  it('tells denied, stopped, failed and cut-off turns apart', async () => {
    const page = await claudePage([
      said('删掉它'),
      called('t1', 'Bash', { command: 'rm a' }),
      returned('t1', 'User denied tool execution', { toolDenialKind: 'permission-rule' }, true),
      answered('那就不删。'),
      said('说长一点'),
      answered('说到一半', { isAbortedMidStream: true }),
      claudeRow('user', [{ type: 'text', text: '[Request interrupted by user]' }], { rowSource: 'harness', interruptedByCancel: true }),
      said('会失败'),
      claudeRow('assistant', [{ type: 'text', text: 'API Error: 500 upstream secret detail' }], { isApiErrorMessage: true, apiErrorStatus: 500 }, { model: '<synthetic>' }),
      said('会断开'),
      claudeRow('assistant', [{ type: 'text', text: 'API Error: Connection lost' }], { isApiErrorMessage: true, apiError: 'connection_failed' }, { model: '<synthetic>' }),
      said('跑到一半软件没了'),
      called('t2', 'Bash', { command: 'sleep 9' }),
    ])
    expect(brief(page)).toEqual([
      'user:删掉它',
      'tool: command/denied',
      'assistant:那就不删。',
      'user:说长一点',
      'assistant:说到一半 [stopped user-stopped]',
      'user:会失败',
      'assistant: [failed]',
      'user:会断开',
      'assistant: [stopped]',
      'user:跑到一半软件没了',
      'tool: command/stopped [stopped]',
      'assistant: [stopped app-restarted]',
    ])
    expect(page.messages[6]!.failure).toMatchObject({ code: 'PROVIDER_RESPONSE_FAILED' })
    expect(JSON.stringify(page)).not.toContain('upstream secret detail')
    // 说不准有没有花过钱时不能说没有。
    expect(page.messages.filter((message) => message.hasProgress === false)).toEqual([])
    expect(page.messages.at(-1)!.hasProgress).toBe(true)
  })

  it('leaves out rows the customer never wrote', async () => {
    const page = await claudePage([
      claudeRow('user', '<command-name>/model</command-name>'),
      claudeRow('user', [{ type: 'text', text: 'Caveat' }], { isMeta: true }),
      claudeRow('user', 'summary of the past', { isCompactSummary: true }),
      claudeRow('user', 'sub agent prompt', { isSidechain: true }),
      claudeRow('user', [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]),
      answered('看到了。'),
      { type: 'something-new' },
    ])
    expect(brief(page)).toEqual(['user:看图', 'assistant:看到了。'])
    expect(page.messages[0]!.attachments).toEqual([
      expect.objectContaining({ name: '图片', kind: 'image', mimeType: 'image/png', sizeBytes: 3 }),
    ])
  })

  it('hides secrets that show up in words and output', async () => {
    const key = `sk-ant-${'a1B2'.repeat(12)}`
    const page = await claudePage([
      { type: 'ai-title', aiTitle: `用 ${key}` },
      said(`用 ${key}`),
      called('t1', 'Bash', { command: `curl -H "Authorization: Bearer ${key}"` }),
      returned('t1', `{"api_key":"${key}"}`),
      answered(key),
    ])
    expect(JSON.stringify(page)).not.toContain(key)
  })

  it('reads around a broken line and says the result is not complete', async () => {
    const page = await claudePage([said('你好'), '{"type":"assistant","message":', answered('在的。')])
    expect(brief(page)).toEqual(['user:你好', 'assistant:在的。'])
    expect(page.incomplete).toBe(true)
  })

  it('never turns an unreadable record into an empty conversation', async () => {
    expect(await readClaude()).toEqual(READ_FAILED)
    writeClaude(['not json', '\u0000\u0000'])
    expect(await readClaude()).toEqual(READ_FAILED)
    writeClaude([{ type: 'last-prompt' }])
    expect(await readClaude()).toEqual(READ_FAILED)
    fs.writeFileSync(claudeFile(), '')
    expect(await readClaude()).toEqual(READ_FAILED)
  })

  it('refuses a record that is too large without loading it', async () => {
    writeClaude([said('你好'), answered('在的。')])
    fs.truncateSync(claudeFile(), 129 * 1024 * 1024)
    expect(await readClaude()).toEqual(TOO_LARGE)
  })

  it('refuses hard links to a record', async () => {
    const elsewhere = writeClaude([said('别处的'), answered('内容')], path.join(root, 'elsewhere.jsonl'))
    fs.mkdirSync(path.dirname(claudeFile()), { recursive: true })
    fs.linkSync(elsewhere, claudeFile())
    expect(await readClaude()).toEqual(READ_FAILED)
  })

  it.runIf(process.platform !== 'win32')('refuses symbolic links on the file and on every folder above it', async () => {
    const elsewhere = path.join(root, 'elsewhere')
    writeClaude([said('别处的'), answered('内容')], path.join(elsewhere, 'any-folder', `${CLAUDE_ID}.jsonl`))
    const projects = path.join(home, '.claude', 'projects')
    fs.mkdirSync(path.join(projects, 'any-folder'), { recursive: true })
    fs.symlinkSync(path.join(elsewhere, 'any-folder', `${CLAUDE_ID}.jsonl`), claudeFile())
    expect(await readClaude()).toEqual(READ_FAILED)
    fs.rmSync(path.join(projects, 'any-folder'), { recursive: true })
    fs.symlinkSync(path.join(elsewhere, 'any-folder'), path.join(projects, 'any-folder'))
    expect(await readClaude()).toEqual(READ_FAILED)
    fs.rmSync(projects, { recursive: true })
    fs.symlinkSync(elsewhere, projects)
    expect(await readClaude()).toEqual(READ_FAILED)
  })

  it('refuses a record that belongs to another project folder', async () => {
    writeClaude([said('你好', { cwd: path.join(home, 'other') }), answered('在的。')])
    expect(await readClaude()).toEqual(READ_FAILED)
  })

  it('reads the good copy when another copy of the same record is broken', async () => {
    const broken = writeClaude([said('你好')], claudeFile('a-first'))
    fs.linkSync(broken, path.join(root, 'second-name'))
    expect(await readClaude()).toEqual(READ_FAILED)
    writeClaude([said('你好'), answered('在的。')], claudeFile('b-second'))
    expect(await readClaude()).toMatchObject({ ok: true })
  })

  it('refuses identifiers that are not a plain session id', async () => {
    writeClaude([said('你好'), answered('在的。')])
    for (const nativeSessionId of ['', '../x', `../any-folder/${CLAUDE_ID}`, `${CLAUDE_ID}\0`, 'C:\\x', `${CLAUDE_ID}.jsonl`]) {
      expect(await readClaude({ nativeSessionId })).toEqual(READ_FAILED)
    }
  })

  it('pages backwards without gaps or repeats', async () => {
    const rows = Array.from({ length: 9 }, (_, index) => [said(`问 ${index}`), answered(`答 ${index}`)]).flat()
    const all = await claudePage(rows)
    const collected: HistoryMessageRecord[] = []
    let beforeMessageId: string | undefined
    for (let page = 0; page < 10; page += 1) {
      const result = await readClaude({ limit: 5, ...(beforeMessageId ? { beforeMessageId } : {}) })
      if (!result.ok) throw new Error(result.error.code)
      collected.unshift(...result.data.messages)
      if (!result.data.hasEarlier) break
      beforeMessageId = result.data.nextBeforeMessageId!
    }
    expect(collected).toEqual(all.messages)
    expect(new Set(collected.map((message) => message.messageId)).size).toBe(18)
    expect(await readClaude({ beforeMessageId: 'nope' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await readClaude({ limit: 0 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await readClaude({ limit: 201 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await readClaude({ projectFolder: 'relative' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })
})

// ---------------------------------------------------------------- DeepSeek

function dshEvent(type: string, data: Record<string, unknown>) {
  rowNumber += 1
  return { type, seq: rowNumber, time: Date.parse(AT), data }
}

const dshHeader = () => ({ type: 'session', version: 4, id: VENDOR_ID, cwd: project })
const dshSaid = (text: string, kind = 'user') => dshEvent('user/message', { source: { kind }, content: [{ type: 'text', text }] })
const dshAnswered = (...content: unknown[]) => dshEvent('assistant/message', { message: { content, source: { model: 'deepseek-x' } } })
const dshReturned = (callId: string, text: string, extra: Record<string, unknown> = {}, isError = false) =>
  dshEvent('tool/result', { message: { toolCallId: callId, isError, content: [{ type: 'text', text }] }, ...extra })

function dshTurn(turn: number, events: readonly unknown[], reason: unknown = { kind: 'completed' }): unknown[] {
  return [dshEvent('turn/start', { turn }), ...events, ...(reason ? [dshEvent('turn/end', { turn, reason })] : [])]
}

function toFrames(rows: readonly unknown[], perFrame = 2): Buffer[] {
  const frames: Buffer[] = []
  for (let index = 0; index < rows.length; index += perFrame) {
    frames.push(zlib.zstdCompressSync(Buffer.from(rows.slice(index, index + perFrame).map((row) => `${JSON.stringify(row)}\n`).join(''))))
  }
  return frames
}

function deepseekPaths(account = 'state') {
  const stateDir = path.join(root, account)
  const dshHomeDir = path.join(stateDir, 'dsh-homes', WORKER_ID)
  return { stateDir, dshHomeDir, record: path.join(dshHomeDir, 'sessions', '--encoded--', VENDOR_ID, 'session.v4.jsonl.zstd') }
}

function writeDeepSeek(record: Buffer, state: Record<string, unknown> = {}, account = 'state') {
  const paths = deepseekPaths(account)
  fs.mkdirSync(path.dirname(paths.record), { recursive: true })
  fs.writeFileSync(paths.record, record)
  fs.writeFileSync(path.join(paths.stateDir, `${WORKER_ID}.session.json`), JSON.stringify({
    version: 1, sessionId: WORKER_ID, vendorSessionId: VENDOR_ID, cwd: project, dshHomeDir: paths.dshHomeDir, ownsDshHome: true, turns: [], ...state,
  }))
  return paths
}

function readDeepSeek(account = 'state', extra: Record<string, unknown> = {}, sharedHomeDir?: string) {
  return createNativeChatHistoryReader({ deepseek: { stateDir: deepseekPaths(account).stateDir, userHome: home, ...(sharedHomeDir ? { sharedHomeDir } : {}) } })
    .read({ providerId: 'deepseek', nativeSessionId: WORKER_ID, projectFolder: project, ...extra })
}

async function deepseekPage(rows: readonly unknown[]): Promise<NativeChatHistoryPage> {
  writeDeepSeek(Buffer.concat(toFrames([dshHeader(), ...rows])))
  const result = await readDeepSeek()
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

describe('deepseek history', () => {
  it('reads every compressed segment, not only the first one', async () => {
    const page = await deepseekPage([
      dshEvent('session/title', { title: '写文件' }),
      ...dshTurn(1, [
        dshSaid('<system-reminder>', 'time-context'),
        dshSaid('写一个 a.txt'),
        dshAnswered(
          { type: 'reasoning', text: '要写文件。' },
          { type: 'tool-call', id: 'c1', name: 'write', arguments: JSON.stringify({ file_path: 'a.txt', content: 'x' }) },
        ),
        dshEvent('tool/call', { callId: 'c1', name: 'write', arguments: '{}' }),
        dshReturned('c1', `<path>${project}/a.txt</path>`, { meta: { operation: 'create', path: path.join(project, 'a.txt'), diffs: [] } }),
        dshAnswered({ type: 'text', text: '写好了。' }),
      ]),
      ...dshTurn(2, [dshSaid('再说一句'), dshAnswered({ type: 'text', text: '好。' })]),
    ])
    expect(brief(page)).toEqual([
      'user:写一个 a.txt',
      'reasoning:要写文件。',
      'tool: edit-file/completed',
      'assistant:写好了。',
      'user:再说一句',
      'assistant:好。',
    ])
    expect(page).toMatchObject({ title: '写文件', modelId: 'deepseek-x', incomplete: false })
    expect(page.messages[2]!.activity).toMatchObject({ fileNames: ['a.txt'], output: '<path>a.txt</path>' })
    expect(page.messages[3]!.fileChanges!.items).toEqual([expect.objectContaining({ relativePath: 'a.txt', kind: 'added', linesAdded: 1 })])
  })

  it('tells denied, stopped, failed and cut-off turns apart and keeps half an answer', async () => {
    const half = dshEvent('assistant/attempt', { stream: [{ type: 'text-chunks', index: 0, texts: ['说到', '一半'] }] })
    const page = await deepseekPage([
      ...dshTurn(1, [
        dshSaid('删掉它'),
        dshAnswered({ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"rm a"}' }),
        dshEvent('approval/asked', { id: 'p1', callId: 'c1' }),
        dshEvent('approval/decided', { id: 'p1', outcome: 'rejected' }),
        dshReturned('c1', 'Error: rejected', {}, true),
        dshAnswered({ type: 'text', text: '不删。' }),
      ]),
      ...dshTurn(2, [dshSaid('点了停止'), half], { kind: 'aborted' }),
      ...dshTurn(3, [dshSaid('连接断了'), half], { kind: 'error', error: { code: 'TRANSPORT', message: 'terminated' } }),
      ...dshTurn(4, [dshSaid('出错')], { kind: 'error', error: { code: 'SERVER', message: 'upstream secret detail', status: 500 } }),
      ...dshTurn(5, [dshSaid('没收尾')], null),
      ...dshTurn(6, [dshSaid('补记的')], { kind: 'interrupted' }),
    ])
    expect(brief(page)).toEqual([
      'user:删掉它',
      'tool: command/denied',
      'assistant:不删。',
      'user:点了停止',
      'assistant:说到一半 [stopped user-stopped]',
      'user:连接断了',
      'assistant:说到一半 [stopped]',
      'user:出错',
      'assistant: [failed]',
      'user:没收尾',
      'assistant: [stopped app-restarted]',
      'user:补记的',
      'assistant: [stopped app-restarted]',
    ])
    expect(JSON.stringify(page)).not.toContain('upstream secret detail')
  })

  it('keeps what was written before a torn last segment', async () => {
    const frames = toFrames([dshHeader(), ...dshTurn(1, [dshSaid('你好'), dshAnswered({ type: 'text', text: '在的。' })]), ...dshTurn(2, [dshSaid('第二句')])], 1)
    const whole = Buffer.concat(frames)
    writeDeepSeek(whole.subarray(0, whole.length - 5))
    const result = await readDeepSeek()
    expect(result.ok && brief(result.data)).toEqual(['user:你好', 'assistant:在的。', 'user:第二句', 'assistant: [stopped app-restarted]'])
    expect(result.ok && result.data.incomplete).toBe(true)
  })

  it('fails instead of showing an empty conversation when the record is damaged', async () => {
    writeDeepSeek(Buffer.from('not zstd at all'))
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    writeDeepSeek(Buffer.concat(toFrames([dshHeader()])))
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    const turn = dshTurn(1, [dshSaid('你好'), dshAnswered({ type: 'text', text: '在的。' })])
    writeDeepSeek(Buffer.concat(toFrames([{ ...dshHeader(), version: 5 }, ...turn])))
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    writeDeepSeek(Buffer.concat(toFrames([{ ...dshHeader(), id: 'session-other' }, ...turn])))
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    fs.rmSync(writeDeepSeek(Buffer.concat(toFrames([dshHeader(), ...turn]))).record)
    expect(await readDeepSeek()).toEqual(READ_FAILED)
  })

  it('never looks for a conversation in the folder of another account', async () => {
    const turn = dshTurn(1, [dshSaid('你好'), dshAnswered({ type: 'text', text: '在的。' })])
    const record = Buffer.concat(toFrames([dshHeader(), ...turn]))
    const other = writeDeepSeek(record, {}, 'other-account')
    fs.mkdirSync(deepseekPaths().stateDir)
    expect((await readDeepSeek('other-account')).ok).toBe(true)
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    // 自己目录里的索引被改成指向别的账号，也不跟过去。
    writeDeepSeek(record, { dshHomeDir: other.dshHomeDir })
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    writeDeepSeek(record, { sessionsDir: path.join(other.dshHomeDir, 'sessions') })
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    writeDeepSeek(record, { dshHomeDir: path.join(deepseekPaths().stateDir, '..', 'other-account', 'dsh-homes', WORKER_ID) })
    expect(await readDeepSeek()).toEqual(READ_FAILED)
    expect((await readDeepSeek('state', {}, other.dshHomeDir)).ok).toBe(true)
  })

  it('refuses linked records, foreign folders and malformed identifiers', async () => {
    const turn = dshTurn(1, [dshSaid('你好'), dshAnswered({ type: 'text', text: '在的。' })])
    const { record } = writeDeepSeek(Buffer.concat(toFrames([dshHeader(), ...turn])))
    expect(await readDeepSeek('state', { projectFolder: home })).toEqual(READ_FAILED)
    for (const nativeSessionId of [VENDOR_ID, `../state/${WORKER_ID}`, `${WORKER_ID}/..`]) {
      expect(await readDeepSeek('state', { nativeSessionId })).toEqual(READ_FAILED)
    }
    fs.linkSync(record, path.join(root, 'second-name'))
    expect(await readDeepSeek()).toEqual(READ_FAILED)
  })

  it('refuses a record that is too large on disk', async () => {
    const { record } = writeDeepSeek(Buffer.concat(toFrames([dshHeader()])))
    fs.truncateSync(record, 65 * 1024 * 1024)
    expect(await readDeepSeek()).toEqual(TOO_LARGE)
  })
})

describe('zstd segments', () => {
  it('stops when the unpacked size passes the limit, even across segments', async () => {
    const bomb = zlib.zstdCompressSync(Buffer.alloc(4 * 1024 * 1024))
    expect(bomb.length).toBeLessThan(4096)
    await expect(decompressZstdFrames(bomb, 1024 * 1024)).rejects.toBeInstanceOf(ZstdOutputLimitError)
    await expect(decompressZstdFrames(Buffer.concat([bomb, bomb, bomb]), 9 * 1024 * 1024)).rejects.toBeInstanceOf(ZstdOutputLimitError)
  })

  it('finds every segment boundary with random inputs', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ bytes: fc.uint8Array({ maxLength: 3000 }), repeat: fc.integer({ min: 1, max: 60 }), checksum: fc.boolean() }), { minLength: 1, maxLength: 6 }),
      fc.nat(),
      async (parts, cut) => {
        const plain = parts.map((part) => Buffer.concat(Array.from({ length: part.repeat }, () => Buffer.from(part.bytes))))
        const frames = plain.map((bytes, index) => zlib.zstdCompressSync(bytes, {
          params: { [zlib.constants.ZSTD_c_checksumFlag]: parts[index]!.checksum ? 1 : 0 },
        }))
        const whole = Buffer.concat(frames)
        expect(splitZstdFrames(whole)).toEqual({ frames, truncated: false })
        expect((await decompressZstdFrames(whole, 10 * 1024 * 1024)).content).toEqual(Buffer.concat(plain))
        // 在任何地方断掉，读回来的都是开头连续的几段，不会报错，也不会编出内容。
        const torn = await decompressZstdFrames(whole.subarray(0, cut % whole.length), 10 * 1024 * 1024)
        expect(Buffer.concat(plain).subarray(0, torn.content.length)).toEqual(torn.content)
      },
    ), { numRuns: 60 })
  })
})

// ---------------------------------------------------------------- Codex

interface FakeCodex {
  readonly methods: string[]
  readonly argv: string[][]
  readonly env: NodeJS.ProcessEnv[]
  options: Record<string, unknown>
  silent?: boolean
  onSpawn?: () => void
  reply: (method: string, params: Record<string, unknown>) => unknown
}

function codexItem(type: string, fields: Record<string, unknown>) {
  rowNumber += 1
  return { type, id: `item-${rowNumber}`, startedAtMs: Date.parse(AT), completedAtMs: Date.parse(AT) + 40, ...fields }
}

const codexSaid = (text: string, ...more: unknown[]) => codexItem('userMessage', { content: [{ type: 'text', text }, ...more] })
const codexTurn = (id: string, items: unknown[], status = 'completed', error: unknown = null) => ({ id, items, status, error, startedAt: Date.parse(AT) / 1000 })

function fakeCodex(turns: unknown[], thread: Record<string, unknown> = {}): FakeCodex & { read(extra?: Record<string, unknown>): Promise<unknown>; rollout: string } {
  const codexHome = path.join(home, '.codex')
  const rollout = path.join(codexHome, 'sessions', '2026', '12', '26', `rollout-${CODEX_ID}.jsonl`)
  fs.mkdirSync(path.dirname(rollout), { recursive: true })
  if (!fs.existsSync(rollout)) fs.writeFileSync(rollout, '{}\n')
  const fake: FakeCodex = {
    methods: [],
    argv: [],
    env: [],
    options: {},
    reply(method, params) {
      if (method === 'initialize') return {}
      if (method === 'thread/read') {
        return { thread: { id: CODEX_ID, cwd: project, path: rollout, name: null, preview: '你好', model: 'gpt-x', updatedAt: Date.parse(AT) / 1000, turns: [], ...thread } }
      }
      const newestFirst = [...turns].reverse()
      const start = Number(params.cursor ?? 0)
      const end = start + Number(params.limit)
      return { data: newestFirst.slice(start, end), nextCursor: end < newestFirst.length ? String(end) : null }
    },
  }
  function spawnProcess(_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }): ChildProcessWithoutNullStreams {
    fake.argv.push([...args])
    fake.onSpawn?.()
    fake.env.push({ ...options.env })
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined,
      kill() {
        setImmediate(() => child.emit('exit', 0, null))
        return true
      },
    })
    setImmediate(() => child.emit('spawn'))
    let buffered = ''
    child.stdin.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8')
      for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
        const message = JSON.parse(buffered.slice(0, end)) as { id?: number; method: string; params?: Record<string, unknown> }
        buffered = buffered.slice(end + 1)
        if (message.id === undefined) continue
        fake.methods.push(message.method)
        let answer: Record<string, unknown>
        try {
          answer = { result: fake.reply(message.method, message.params ?? {}) }
        } catch (error) {
          answer = { error: { code: -32600, message: String(error) } }
        }
        if (fake.silent) continue
        child.stdout.write(`${JSON.stringify({ id: message.id, ...answer })}\n`)
      }
    })
    return child as unknown as ChildProcessWithoutNullStreams
  }
  return Object.assign(fake, {
    rollout,
    read(extra: Record<string, unknown> = {}) {
      return createNativeChatHistoryReader({
        codex: {
          env: {}, userHome: home, isPackaged: true, platform: 'linux', timeoutMs: 5_000,
          resolveCommand: async () => ({ executable: '/fake/codex', argv: [] }) as never,
          spawnProcess: spawnProcess as never,
          ...fake.options,
        },
      }).read({ providerId: 'codex', nativeSessionId: CODEX_ID, projectFolder: project, ...extra })
    },
  })
}

describe('codex history', () => {
  it('changes no word of a message that starts with a dollar sign: only our own records know who wrote it', async () => {
    const codex = fakeCodex([codexTurn('u1', [
      codexSaid('$周报整理\n\n整理这一周', { type: 'skill', name: 'PDF 处理', path: path.join(home, 'skills', 'SKILL.md') }),
      codexItem('agentMessage', { text: '好了。' }),
    ])])
    const { data } = await codex.read() as { ok: true; data: NativeChatHistoryPage }
    expect(data.messages[0]).toMatchObject({ content: '$周报整理\n\n整理这一周', skillIds: ['PDF 处理'] })
    expect(JSON.stringify(data)).not.toContain('SKILL.md')
  })

  it('asks the official service and only with read methods', async () => {
    const codex = fakeCodex([
      codexTurn('u1', [
        codexSaid('写一个 a.txt', { type: 'text', text: '\n[说明[1].txt]\n附件里的字' }),
        codexItem('reasoning', { summary: ['想一下。'], content: [] }),
        codexItem('commandExecution', {
          command: "/usr/bin/bash -lc 'ls'", commandActions: [{ type: 'unknown', command: 'ls' }], status: 'completed', aggregatedOutput: `${project}/b\n`, durationMs: 7,
        }),
        codexItem('fileChange', {
          status: 'completed',
          changes: [
            { path: path.join(project, 'a.txt'), kind: { type: 'add' }, diff: 'x\ny\n' },
            { path: path.join(project, 'old.txt'), kind: { type: 'update', move_path: path.join(project, 'new.txt') }, diff: '@@\n-a\n+b\n' },
          ],
        }),
        codexItem('commandExecution', { command: 'rm a.txt', commandActions: [], status: 'declined', aggregatedOutput: null }),
        codexItem('agentMessage', { text: '写好了。' }),
      ]),
      codexTurn('u2', [codexSaid('停下')], 'interrupted'),
      codexTurn('u3', [codexSaid('余额不够')], 'failed', { message: 'quota', codexErrorInfo: 'usageLimitExceeded' }),
      codexTurn('u4', [codexSaid('没收尾')], 'inProgress'),
    ])
    const result = await codex.read() as { ok: true; data: NativeChatHistoryPage }
    expect(brief(result.data)).toEqual([
      'user:写一个 a.txt',
      'reasoning:想一下。',
      'tool: command/completed',
      'tool: edit-file/completed',
      'tool: command/denied',
      'assistant:写好了。',
      'user:停下',
      'assistant: [stopped]',
      'user:余额不够',
      'assistant: [failed]',
      'user:没收尾',
      'assistant: [stopped app-restarted]',
    ])
    expect(result.data).toMatchObject({ title: '你好', modelId: 'gpt-x', updatedAt: AT, incomplete: false })
    // A tool's usage limit alone says nothing about the customer's balance.
    expect(result.data.messages[9]?.failure).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' })
    expect(result.data.messages[9]?.failure?.customerMessage).not.toContain('充值')
    expect(result.data.messages[0]!.attachments).toEqual([expect.objectContaining({ name: '说明[1].txt', kind: 'text', sizeBytes: 15 })])
    expect(result.data.messages[2]!.activity).toMatchObject({ command: 'ls', output: 'b\n', durationMs: 7 })
    expect(result.data.messages[5]!.fileChanges).toMatchObject({
      complete: false,
      items: [
        { relativePath: 'a.txt', kind: 'added', linesAdded: 2 },
        { relativePath: 'new.txt', previousRelativePath: 'old.txt', kind: 'renamed', linesAdded: 1, linesRemoved: 1 },
      ],
    })
    expect(new Set(codex.methods)).toEqual(new Set(['initialize', 'thread/read', 'thread/turns/list']))
    expect(codex.argv[0]!.join(' ')).toMatch(/base_url="http:\/\/127\.0\.0\.1:\d+\/v1"/)
    expect(codex.argv[0]).toContain('features.plugins=false')
  })

  it('stops paging once it has enough and still reaches the oldest turn', async () => {
    const turns = Array.from({ length: 65 }, (_, index) => codexTurn(`u${index}`, [codexSaid(`问 ${index}`), codexItem('agentMessage', { id: 'msg_1', text: `答 ${index}` })]))
    const codex = fakeCodex(turns)
    const first = await codex.read({ limit: 10 }) as { ok: true; data: NativeChatHistoryPage }
    expect(codex.methods.filter((method) => method === 'thread/turns/list')).toHaveLength(1)
    expect(brief(first.data).at(-1)).toBe('assistant:答 64')
    expect(first.data.hasEarlier).toBe(true)
    const collected = [...first.data.messages]
    for (let before = first.data.nextBeforeMessageId; before;) {
      const next = await codex.read({ limit: 50, beforeMessageId: before }) as { ok: true; data: NativeChatHistoryPage }
      collected.unshift(...next.data.messages)
      before = next.data.nextBeforeMessageId
    }
    expect(collected).toHaveLength(130)
    expect(collected[0]!.content).toBe('问 0')
    expect(new Set(collected.map((message) => message.messageId)).size).toBe(130)
  })

  it.each([[undefined, 'trusted-only', false], ['same-user', 'same-user', true]])('follows the execution mode %s when finding and starting the tool', async (windowsExecutionMode, mode, inherits) => {
    const codex = fakeCodex([codexTurn('u1', [codexSaid('你好')])])
    codex.options = { windowsExecutionMode, resolveCommand: undefined, env: { PATH: process.env.PATH, NODE_OPTIONS: '--require /planted.js' } }
    executableModes.length = 0
    expect(await codex.read()).toMatchObject({ ok: true })
    expect(executableModes).toEqual([mode])
    expect('NODE_OPTIONS' in codex.env[0]!).toBe(inherits)
  })

  it('stops a tool that is still starting when the caller gives up', async () => {
    const codex = fakeCodex([])
    const controller = new AbortController()
    codex.reply = () => {
      controller.abort()
      return new Promise(() => undefined)
    }
    codex.options = { timeoutMs: 60_000 }
    const started = Date.now()
    codex.silent = true
    expect(await codex.read({ signal: controller.signal })).toEqual(READ_FAILED)
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(codex.methods).toEqual(['initialize'])
  })

  it('stops a tool that came up only after the caller gave up', async () => {
    const codex = fakeCodex([])
    const controller = new AbortController()
    codex.silent = true
    codex.options = { timeoutMs: 60_000 }
    codex.onSpawn = () => controller.abort()
    const started = Date.now()
    expect(await codex.read({ signal: controller.signal })).toEqual(READ_FAILED)
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  it('leaves out the reason of a refusal, which the customer never said', async () => {
    const note = '（刚才那一步没有同意。原因：文件太大）'
    const result = await fakeCodex([codexTurn('u1', [codexSaid('你好'), codexSaid(note), codexSaid('还有一句')]), codexTurn('u2', [codexSaid(note)])]).read()
    expect(brief((result as { data: NativeChatHistoryPage }).data)).toEqual(['user:你好', 'user:还有一句', `user:${note}`])
  })

  it('marks turns with items it does not know as incomplete', async () => {
    const result = await fakeCodex([codexTurn('u1', [codexSaid('你好'), codexItem('brandNewThing', {})])]).read()
    expect(result).toMatchObject({ ok: true, data: { incomplete: true } })
  })

  it('fails when the thread is missing, foreign, empty or stored behind a link', async () => {
    const turns = [codexTurn('u1', [codexSaid('你好')])]
    expect(await fakeCodex([]).read()).toEqual(READ_FAILED)
    expect(await fakeCodex(turns, { cwd: home }).read()).toEqual(READ_FAILED)
    expect(await fakeCodex(turns, { id: 'another' }).read()).toEqual(READ_FAILED)
    expect(await fakeCodex(turns, { path: null }).read()).toEqual(READ_FAILED)
    const outside = path.join(root, 'outside.jsonl')
    fs.writeFileSync(outside, '{}\n')
    expect(await fakeCodex(turns, { path: outside }).read()).toEqual(READ_FAILED)
    const missing = fakeCodex(turns)
    missing.reply = (method) => {
      if (method === 'initialize') return {}
      throw new Error('thread not loaded')
    }
    expect(await missing.read()).toEqual(READ_FAILED)
    const linked = fakeCodex(turns)
    expect(await linked.read()).toMatchObject({ ok: true })
    fs.rmSync(linked.rollout)
    fs.linkSync(outside, linked.rollout)
    expect(await linked.read()).toEqual(READ_FAILED)
    expect(await linked.read({ nativeSessionId: '../x' })).toEqual(READ_FAILED)
  })

  it('says the tool is not installed instead of a read failure', async () => {
    const reader = createNativeChatHistoryReader({
      codex: { env: {}, userHome: home, resolveCommand: async () => { throw new Error('未检测到 Codex CLI') } },
    })
    expect(await reader.read({ providerId: 'codex', nativeSessionId: CODEX_ID, projectFolder: project }))
      .toMatchObject({ ok: false, error: { code: 'TOOL_NOT_INSTALLED', actionHint: 'install-tool' } })
  })
})

describe('tool folders moved to another disk', () => {
  const words = () => dshTurn(1, [dshSaid('你好'), dshAnswered({ type: 'text', text: '在的。' })])

  // Codex 报回来的是搬过去以后的真实位置，不是 CODEX_HOME 里写的那个。
  it('reads a Codex conversation reported at its actual location', async () => {
    const turns = [codexTurn('u1', [codexSaid('你好')])]
    const { rollout } = fakeCodex(turns)
    const codexHome = path.join(home, '.codex')
    const actual = path.join(moveAway(codexHome), path.relative(codexHome, rollout))
    expect(await fakeCodex(turns, { path: actual }).read()).toEqual(READ_FAILED)
    followRelocatedFolders()
    expect(await fakeCodex(turns, { path: actual }).read()).toMatchObject({ ok: true })
    expect(await fakeCodex(turns, { path: rollout }).read()).toMatchObject({ ok: true })
    const outside = path.join(root, 'other-disk', 'outside.jsonl')
    fs.writeFileSync(outside, '{}\n')
    expect(await fakeCodex(turns, { path: outside }).read()).toEqual(READ_FAILED)
    fs.linkSync(actual, path.join(root, 'second-name'))
    expect(await fakeCodex(turns, { path: actual }).read()).toEqual(READ_FAILED)
  })

  it('keeps refusing links that do not belong to the home folder', async () => {
    const turns = [codexTurn('u1', [codexSaid('你好')])]
    const { rollout } = fakeCodex(turns)
    const codexHome = path.join(home, '.codex')
    const actual = path.join(moveAway(codexHome), path.relative(codexHome, rollout))
    followRelocatedFolders([path.join(root, 'someone-else')])
    expect(await fakeCodex(turns, { path: actual }).read()).toEqual(READ_FAILED)
    expect(await fakeCodex(turns, { path: rollout }).read()).toEqual(READ_FAILED)
  })

  it('refuses a folder inside the Codex home that leads somewhere else', async () => {
    const turns = [codexTurn('u1', [codexSaid('你好')])]
    const { rollout } = fakeCodex(turns)
    moveAway(path.dirname(rollout))
    followRelocatedFolders()
    expect(await fakeCodex(turns, { path: rollout }).read()).toEqual(READ_FAILED)
  })

  it('reads Claude and DeepSeek conversations and still tells accounts apart', async () => {
    writeClaude([said('你好'), answered('在的。')])
    moveAway(path.join(home, '.claude'))
    const record = Buffer.concat(toFrames([dshHeader(), ...words()]))
    const paths = writeDeepSeek(record, {}, 'home/state')
    const other = writeDeepSeek(record, {}, 'home/other')
    const actual = moveAway(paths.stateDir)
    expect(await readClaude()).toEqual(READ_FAILED)
    expect(await readDeepSeek('home/state')).toEqual(READ_FAILED)
    followRelocatedFolders()
    expect(await readClaude()).toMatchObject({ ok: true })
    expect(await readDeepSeek('home/state')).toMatchObject({ ok: true })
    writeDeepSeek(record, { dshHomeDir: path.join(actual, path.relative(paths.stateDir, paths.dshHomeDir)) }, 'home/state')
    expect(await readDeepSeek('home/state')).toMatchObject({ ok: true })
    writeDeepSeek(record, { dshHomeDir: other.dshHomeDir }, 'home/state')
    expect(await readDeepSeek('home/state')).toEqual(READ_FAILED)
  })

  it('hides the actual location of a moved project folder as well', async () => {
    const actual = moveAway(project)
    followRelocatedFolders()
    const page = await claudePage([
      said('列一下'),
      called('c1', 'Bash', { command: `ls ${actual}/src ${project}/lib` }),
      returned('c1', `${actual}/src/a.ts`),
      answered('好了。'),
    ])
    expect(page.messages[1]!.activity).toMatchObject({ command: 'ls src lib', output: 'src/a.ts' })
  })

  it('drops the verbatim prefix only from drive paths', () => {
    expect(stripVerbatimPrefix('\\\\?\\D:\\codex\\a.jsonl')).toBe('D:\\codex\\a.jsonl')
    expect(stripVerbatimPrefix('\\\\?\\UNC\\server\\a')).toBe('\\\\?\\UNC\\server\\a')
    expect(stripVerbatimPrefix('/work/a')).toBe('/work/a')
  })
})

describe('project folders that are gone', () => {
  it('still reads when the home folder was moved and the project folder was deleted', async () => {
    const link = path.join(root, 'profile')
    fs.symlinkSync(home, link, 'junction')
    writeClaude([said('你好'), answered('在的。')])
    fs.rmSync(project, { recursive: true })
    const projectFolder = path.join(link, path.basename(project))
    expect(await readClaude({ projectFolder })).toEqual(READ_FAILED)
    followRelocatedFolders([link])
    expect(await readClaude({ projectFolder })).toMatchObject({ ok: true })
  })

  it('still reads all three when the project folder was deleted', async () => {
    writeClaude([said('你好'), answered('在的。')])
    writeDeepSeek(Buffer.concat(toFrames([dshHeader(), ...dshTurn(1, [dshSaid('你好'), dshAnswered({ type: 'text', text: '在的。' })])])))
    const codex = fakeCodex([codexTurn('u1', [codexSaid('你好')])])
    fs.rmSync(project, { recursive: true })
    for (const projectFolder of [project, `${project}${path.sep}`]) {
      expect(await readClaude({ projectFolder })).toMatchObject({ ok: true })
      expect(await readDeepSeek('state', { projectFolder })).toMatchObject({ ok: true })
      expect(await codex.read({ projectFolder })).toMatchObject({ ok: true })
    }
    const other = { projectFolder: `${project}-2` }
    expect(await readClaude(other)).toEqual(READ_FAILED)
    expect(await readDeepSeek('state', other)).toEqual(READ_FAILED)
    expect(await codex.read(other)).toEqual(READ_FAILED)
  })

  it.runIf(process.platform === 'win32')('ignores letter case and the verbatim prefix on Windows', async () => {
    writeClaude([said('你好', { cwd: `\\\\?\\${project.toUpperCase()}` }), answered('在的。')])
    fs.rmSync(project, { recursive: true })
    expect(await readClaude()).toMatchObject({ ok: true })
  })

  it('treats files as part of the project when it was opened through a link', async () => {
    const link = path.join(root, 'shortcut')
    fs.symlinkSync(project, link, 'junction')
    writeClaude([said('读一下'), called('c1', 'Read', { file_path: path.join(project, 'src', 'a.ts') }), returned('c1', 'x'), answered('好了。')])
    const result = await readClaude({ projectFolder: link })
    if (!result.ok) throw new Error(result.error.code)
    expect(result.data.messages[1]!.activity).toMatchObject({ fileNames: ['src/a.ts'] })
  })
})

describe('shared history rules', () => {
  it('fails for a provider that is unknown or not configured and logs no paths', async () => {
    const logged: string[] = []
    const reader = createNativeChatHistoryReader({
      claude: { env: {}, userHome: home },
      log: (event, detail) => logged.push(JSON.stringify([event, detail])),
    })
    for (const providerId of ['codex', 'gemini', 'toString', 'claude']) {
      expect(await reader.read({ providerId, nativeSessionId: CLAUDE_ID, projectFolder: project })).toEqual(READ_FAILED)
    }
    expect(logged).toHaveLength(4)
    expect(logged.join('')).not.toContain(root)
    expect(logged.join('')).not.toContain(CLAUDE_ID)
  })

  it('keeps back what was read when the caller gave up in between', async () => {
    writeClaude([said('你好'), answered('在的。')])
    const controller = new AbortController()
    const readFile = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      controller.abort()
      return await readFile(...args)
    })
    expect(await readClaude({ signal: controller.signal })).toEqual(READ_FAILED)
    vi.restoreAllMocks()
    expect(await readClaude()).toMatchObject({ ok: true })
  })

  it('stops when the caller gives up', async () => {
    writeClaude([said('你好'), answered('在的。')])
    expect(await readClaude({ signal: AbortSignal.abort() })).toEqual(READ_FAILED)
    // Also when the record is already being read by then.
    let looks = 0
    const signal = Object.defineProperty(new AbortController().signal, 'aborted', { get: () => looks++ > 0 })
    expect(await readClaude({ signal })).toEqual(READ_FAILED)
  })

  it('skips lines over the limit and counts them', async () => {
    const seen: unknown[] = []
    const bytes = Buffer.from(`{"a":1}\n${JSON.stringify({ b: 'x'.repeat(200) })}\n\n{"c":3}`)
    expect(await forEachJsonLine(bytes, { maximumLineBytes: 100 }, (row) => seen.push(row))).toEqual({ rows: 2, skipped: 1 })
    expect(seen).toEqual([{ a: 1 }, { c: 3 }])
  })

  it('does not rewrite folders that merely start with the same words', () => {
    const scope = { projectFolders: ['/work/app'], userHomes: ['/root'] }
    expect(hideLocalPaths('cd /work/app && cat /work/app/a /work/app2/b /x/root/c /root/d /rooted', scope))
      .toBe('cd . && cat a /work/app2/b /x/root/c ~/d /rooted')
  })

  it('knows the other ways in which the same place is written', () => {
    const scope = { projectFolders: ['/home/li lei/my app'], userHomes: ['/home/li lei'] }
    expect(hideLocalPaths('已保存到/home/li lei/my app/a.txt', scope)).toBe('已保存到a.txt')
    expect(hideLocalPaths('cat /home/li\\ lei/my\\ app/a.txt file:///home/li%20lei/b.txt', scope)).toBe('cat a.txt file:~/b.txt')
    const windows = { projectFolders: ['C:\\Users\\lei\\app'], userHomes: ['C:\\Users\\lei'] }
    const drive = process.platform === 'win32' ? 'c' : 'C'
    expect(hideLocalPaths(`ls /${drive}/Users/lei/app/a /mnt/${drive}/Users/lei/b "C:/Users/lei/app/c" 在C:\\\\Users\\\\lei\\\\d`, windows)).toBe('ls a ~/b "c" 在~/d')
  })

  it('never leaves the project folder or home folder in command text with random inputs', () => {
    const name = fc.stringMatching(/^[A-Za-z0-9 ._+()[\]$^-]{1,12}$/).filter((value) => /^[A-Za-z0-9]/.test(value) && /[A-Za-z0-9]$/.test(value))
    fc.assert(fc.property(name, name, fc.array(name, { maxLength: 4 }), (user, folder, rest) => {
      const userHome = `/home/${user}`
      const projectFolder = `${userHome}/${folder}`
      const scope = { projectFolders: [projectFolder], userHomes: [userHome] }
      const file = [projectFolder, ...rest].join('/')
      const hidden = hideLocalPaths(`cat "${file}" '${userHome}/x' ${userHome}`, scope)
      expect(hidden).not.toContain(`${userHome}/`)
      expect(hidden.endsWith(' ~')).toBe(true)
      expect(describeHistoryFile(path.posix.join(userHome, `${folder}-other`, 'f.txt'), scope)).toEqual({ name: 'f.txt', outside: true })
    }))
  })
})
