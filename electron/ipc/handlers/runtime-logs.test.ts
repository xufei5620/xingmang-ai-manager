import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import * as redaction from '../../diagnostic-bundle/redactor'
import { RuntimeLogStore } from '../../runtime-log'
import * as startup from '../../startup-log'
import type { IpcHandlerContext, TrustedIpcHandler } from './context'
import { registerRuntimeLogHandlers } from './runtime-logs'

const writes = vi.hoisted(() => ({ clipboard: vi.fn(), file: vi.fn() }))

vi.mock('electron', () => ({
  clipboard: { writeText: writes.clipboard },
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: 'fixture.txt' }) },
  shell: {},
}))
vi.mock('../../safe-local-data', () => ({ writeAtomicSafeUtf8File: writes.file }))

function fixture(store?: RuntimeLogStore, username?: string) {
  const handlers = new Map<string, TrustedIpcHandler>()
  const source = '/Users/sourceMarker/project/notes.txt'
  const snapshot = {
    generatedAt: '2026-12-27T00:00:00.000Z', directory: 'D:\\directoryMarker\\logs', filePath: '/home/fileMarker/logs/runtime.jsonl',
    sizeBytes: 90, total: 1, truncated: false, counts: { info: 1, error: 0, debug: 0, warn: 0 }, sources: [source],
    currentProcessId: 10, startedAt: '2026-12-27T00:00:00.000Z',
    writeFailure: { reason: '/Users/reasonMarker/data', lostEntries: 1, firstFailedAt: '2026-12-27T00:00:00.000Z' },
    entries: [{
      id: '/Users/idMarker/docs', timestamp: '/Users/timeMarker/docs', level: 'info', source, event: 'D:\\eventMarker\\logs',
      message: '读取 /Users/messageMarker/notes.txt 失败',
      detail: { '/Users/propertyMarker/key.txt': '正常信息', nested: { passwd: ['nestedMarker'] }, attempts: 2 },
    }],
  }
  const report = '自检正常 /Users/reportMarker/notes.txt\n'
  const runtimeLog = {
    snapshot: vi.fn(async () => snapshot),
    captureFeedbackReport: vi.fn(async () => ({ text: report, entries: 1 })),
    feedbackReport: vi.fn(async () => report),
    log: vi.fn(),
  }
  const rememberExportedFile = vi.fn()
  registerRuntimeLogHandlers({
    options: { runtimeLog: store ?? runtimeLog, diagnosticsService: {} },
    accountService: { getSessionState: () => ({ authenticated: !!username, account: username ? { username, userId: 7 } : null }) },
    registerTrustedHandler(channel: string, handler: TrustedIpcHandler) { handlers.set(channel, handler) },
    rememberExportedFile,
  } as unknown as IpcHandlerContext)
  const invoke = async (name: string, ...args: unknown[]) =>
    handlers.get('runtime-logs:' + name)!({ sender: { id: 4 } } as IpcMainInvokeEvent, ...args)
  return { runtimeLog, snapshot, invoke, rememberExportedFile }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('classic feedback privacy', () => {
  it('keeps the other classic rows when a log body cannot be verified', async () => {
    const { snapshot, invoke } = fixture()
    const messages = ['前一条', '{"tokens":1200}', '中间一条', '{\\"password\\":\\"fixtureMarker',
      '{"tokens":{"input":9}}', '-----BEGIN PRIVATE KEY----- fixtureMarker -----END PRIVATE KEY-----',
      '{"\\u0070assword":"fixtureMarker"}', '后一条']
    snapshot.entries = messages.map((message, index) => ({ ...snapshot.entries[0], id: String(index), message }))
    const before = JSON.stringify(snapshot)
    const listed = await invoke('list') as { entries: { message: string }[] }
    const shown = listed.entries.map(({ message }) => message)
    expect(shown).toHaveLength(messages.length)
    expect(shown).toEqual(expect.arrayContaining(['前一条', '中间一条', '后一条', '{"tokens":1200}', '{"tokens":{"input":9}}']))
    expect(JSON.stringify(listed)).not.toContain('fixtureMarker')
    expect(JSON.stringify(snapshot)).toBe(before)
  })

  it.each([
    '忘记密码 abc@qq.com',
    '忘记密码，邮箱 abc@qq.com',
    '重置密码，账号：abc@qq.com',
    '我的账号 abc@qq.com 忘记密码',
    '修改密码 abc@qq.com',
    '忘记登录密码 abc@qq.com',
    '忘记密码：账号 abc@qq.com',
    '重置密钥 abc@qq.com',
    '忘记密码！abc@qq.com',
    '忘记密码~ abc@qq.com',
    '忘记密码~',
  ])('copies a short password request in classic feedback: %s', async (description) => {
    const { invoke } = fixture()
    for (const attachReport of [false, true]) {
      await invoke('copy-feedback', { type: 'bug', description, attachReport })
      const copied = writes.clipboard.mock.calls.at(-1)?.[0]
      expect(copied.split('\n')[1]).toBe(description.replace('abc@qq.com', 'a***@qq.com'))
      expect(copied).not.toContain('abc@qq.com')
    }
  })

  it('asks for a new description when only the subject remains, even with a report', async () => {
    const { invoke } = fixture()
    for (const attachReport of [true, false]) {
      await expect(invoke('copy-feedback', { type: 'bug', description: '关于验证码：示例内容', attachReport }))
        .rejects.toThrow(/隐私.*重新描述/)
    }
    expect(writes.clipboard).not.toHaveBeenCalled()
  })

  it.each([
    ['xm', true], ['xm', false], ['api', true], ['api', false],
  ] as const)('requires the problem itself before copying a classic message on %s (report: %s)', async (siteId, attachReport) => {
    vi.spyOn(startup, 'drainStartupFailures').mockReturnValue(null)
    const store = new RuntimeLogStore({ directory: 'fixture', appName: '测试软件', appVersion: '1', packaged: false })
    const marker = siteId + 'FixtureMarker'
    store.attachFeedbackRedaction(() => ({ userHome: '/home/tester', codexHome: '/home/tester/.codex', secrets: [marker] }))
    vi.spyOn(store, 'captureFeedbackReport').mockResolvedValue({ text: '自检正常 ' + marker, entries: 1 })
    const { invoke } = fixture(store)
    const request = { type: 'bug', attachReport, contact: 'wx-test', identity: '测试账号', lastFailure: '最近一次出错：网络超时' }
    for (const description of ['登录验证码：示例内容', '关于短信验证码：示例内容', '授权码：示例内容', 'token=fixtureMarker', '问题描述：192.168.1.2',
      '/home/tester', '问题描述：/home/tester', '邮箱地址：abc@qq.com', '邮箱验证码：示例内容', '问题描述：' + marker]) {
      await expect(invoke('copy-feedback', { ...request, description })).rejects.toThrow(/隐私.*重新描述/)
    }
    expect(writes.clipboard).not.toHaveBeenCalled()
    await invoke('copy-feedback', { ...request, description: '登录失败，验证码：示例内容' })
    const copied = writes.clipboard.mock.calls[0][0]
    expect(copied).toContain('登录失败，验证码：[REDACTED]')
    expect(copied.includes('自检正常')).toBe(attachReport)
    expect(copied).not.toContain(marker)
  })

  it('rechecks the body after filtering the complete classic message, excluding other fields and the report', async () => {
    const { invoke } = fixture()
    const create = redaction.createBundleRedactor
    vi.spyOn(redaction, 'createBundleRedactor').mockImplementation((context) => {
      const original = create(context)
      return { ...original, text: (value, limit) => original.text(value, limit).replace('遇到问题\n打不开', '遇到问题\n[REDACTED]') }
    })
    for (const attachReport of [true, false]) {
      await expect(invoke('copy-feedback', { type: 'bug', description: '打不开', lastFailure: '打不开', attachReport }))
        .rejects.toThrow(/隐私.*重新描述/)
    }
    expect(writes.clipboard).not.toHaveBeenCalled()
  })

  it('preserves fixed snapshot fields without keeping the same text inside messages', async () => {
    vi.spyOn(startup, 'drainStartupFailures').mockReturnValue(null)
    const store = new RuntimeLogStore({ directory: 'fixture', appName: '测试软件', appVersion: '1', packaged: false })
    const { snapshot } = fixture()
    store.attachFeedbackRedaction(() => ({ userHome: '/home/info', codexHome: '/home/info/.codex', secrets: [] }))
    vi.spyOn(store, 'snapshot').mockResolvedValue({ ...snapshot, entries: [{ ...snapshot.entries[0], level: 'info', message: '电脑名 info' }] })
    const { invoke } = fixture(store)
    expect(await invoke('list')).toMatchObject({ counts: { info: 1 }, entries: [{ level: 'info', message: '电脑名 [USER]' }] })
  })

  it.each(['500', 'true', 'false'])('keeps typed snapshot values when the login name is %s', async (name) => {
    vi.spyOn(startup, 'drainStartupFailures').mockReturnValue(null)
    const store = new RuntimeLogStore({ directory: 'fixture', appName: '测试软件', appVersion: '1', packaged: false })
    store.attachFeedbackRedaction(() => ({ userHome: '/home/' + name, codexHome: '/home/' + name + '/.codex', secrets: [] }))
    const { snapshot } = fixture()
    const detail = { result: { status: 500, pending: false, attempts: [true, name] } }
    vi.spyOn(store, 'snapshot').mockResolvedValue({
      ...snapshot, entries: [{ ...snapshot.entries[0], level: 'warn', detail, message: '电脑 ' + name }],
    })
    const { invoke } = fixture(store)
    expect(await invoke('list')).toMatchObject({
      truncated: false, entries: [{ message: '电脑 [USER]', detail: { result: { status: 500, pending: false, attempts: [true, '[USER]'] } } }],
    })
  })

  it.each(['FixturePerson', '小星', 'Windows', '2026'])('checks only the actual account and formatted labels as such when the home name is %s', async (name) => {
    vi.spyOn(startup, 'drainStartupFailures').mockReturnValue(null)
    const store = new RuntimeLogStore({ directory: 'fixture', appName: '测试软件', appVersion: '1', packaged: false })
    store.attachFeedbackRedaction(() => ({ userHome: '/home/' + name, codexHome: '/home/' + name + '/.codex', secrets: ['opaqueMarker'] }))
    const account = name === '2026' || name === 'Windows' ? 'member' : name
    const signedIn = fixture(store, account)
    const verify = (verifySupportText: string) => signedIn.invoke('copy-feedback', { verifySupportText })
    const line = '账号 ' + account + '（ID 7） · 星芒AI管理工具 1.0.0 · Windows'
    const note = '星芒AI管理工具 · 给客服的信息\n账号 ' + account + '（ID 7）\n版本 1.0.0 · Windows\n时间 2026-12-28 10:35\n结果：安装失败'
    for (const text of [line, line + '\n最近一次出错：10:35 安装失败', note]) {
      await expect(verify(text)).resolves.toEqual({ entries: 0, supportTextChecked: true })
      for (const extra of ['\n原话：' + name, '\n原话：opaqueMarker', '\n原话：C:\\Users\\visitor\\doc.txt']) {
        await expect(verify(text + extra)).rejects.toThrow(/隐私/)
      }
    }
    if (account === name) {
      await expect(verify(line.replace('ID 7', 'ID 8'))).rejects.toThrow(/隐私/)
      await expect(fixture(store).invoke('copy-feedback', { verifySupportText: line })).rejects.toThrow(/隐私/)
      await expect(fixture(store, 'other').invoke('copy-feedback', { verifySupportText: line })).rejects.toThrow(/隐私/)
    }
    expect(writes.clipboard).not.toHaveBeenCalled()
  })

  it('keeps ordinary Chinese failure descriptions on the clipboard with and without a report', async () => {
    const { invoke } = fixture()
    for (const attachReport of [true, false]) {
      for (const description of ['关于验证码：点了发送以后界面一直卡住。', '重置密码：收不到验证码', '验证码：点击发送后一直没有反应', 'API Key：点了复制没有反应', '群聊里输入@助手。没有反应',
        'API Key: 无法新建', 'API Key：无法新建', '验证码：提示已过期', '密钥：额度用完了',
        '验证码：点击发送后没有反应。等了几分钟还是没收到。', '重置密码：一直收不到验证码。请帮忙看看。', 'API Key：点了复制按钮没反应，重试也一样。']) {
        await invoke('copy-feedback', { type: 'bug', description, attachReport })
        expect(writes.clipboard.mock.calls.at(-1)?.[0]).toContain(description)
      }
    }
  })

  it('refuses a support message reduced to a field label and a mask', async () => {
    const { invoke } = fixture()
    for (const attachReport of [true, false]) {
      await expect(invoke('copy-feedback', { type: 'bug', description: '验证码：示例内容', attachReport })).rejects.toThrow(/隐私/)
    }
    expect(writes.clipboard).not.toHaveBeenCalled()
  })

  it('checks an exact support copy against local context without writing or returning the text', async () => {
    vi.spyOn(startup, 'drainStartupFailures').mockReturnValue(null)
    const store = new RuntimeLogStore({ directory: 'fixture', appName: '测试软件', appVersion: '1', packaged: false })
    store.attachFeedbackRedaction(() => ({ userHome: '/home/FixturePerson', codexHome: '/home/FixturePerson/.codex', secrets: ['opaqueMarker'] }))
    const { invoke } = fixture(store)
    const verify = (verifySupportText: unknown) => invoke('copy-feedback', { verifySupportText })
    expect(await verify('安装失败，磁盘已满')).toEqual({ entries: 0, supportTextChecked: true })
    for (const input of ['电脑 FixturePerson', '结果 opaqueMarker', '[REDACTED]', '读取 192.168.1.2 失败', 'a\0b', '', true, 'a'.repeat(200_001)]) {
      await expect(verify(input)).rejects.toThrow()
    }
    await expect(invoke('copy-feedback', { verifySupportText: '正常', type: 'bug' })).rejects.toThrow()
    expect(writes.clipboard).not.toHaveBeenCalled()
  })

  it('uses one fresh set of known values for the message and report even if another request replaces the cache', async () => {
    vi.spyOn(startup, 'drainStartupFailures').mockReturnValue(null)
    const store = new RuntimeLogStore({ directory: 'fixture', appName: '测试软件', appVersion: '1', packaged: false })
    const { snapshot } = fixture()
    vi.spyOn(store, 'snapshot').mockResolvedValue({ ...snapshot, entries: [], total: 0 })
    const read = vi.fn((cachedOnly?: boolean) => ({
      userHome: '/home/tester', codexHome: '/home/tester/.codex', secrets: cachedOnly ? [] : ['opaqueMarker'],
    }))
    store.attachFeedbackRedaction(read)
    store.attachSelfCheckDescriber(async () => ['本次检查 opaqueMarker'])
    const { invoke } = fixture(store)
    await invoke('copy-feedback', {
      type: 'bug', description: '读取失败 opaqueMarker', identity: '账号 opaqueMarker', attachReport: true,
    })
    expect(read.mock.calls.filter(([cachedOnly]) => !cachedOnly)).toHaveLength(1)
    const copied = writes.clipboard.mock.calls[0][0]
    expect(copied).toContain('本次检查')
    expect(copied).not.toContain('opaqueMarker')
  })

  it('protects the entire snapshot including metadata and copyable entries without changing cached data', async () => {
    const { snapshot, invoke } = fixture()
    const original = JSON.stringify(snapshot)
    const listed = await invoke('list', 1)
    expect(JSON.stringify(listed)).not.toContain('Marker')
    expect(listed).toMatchObject({ total: 1, entries: [{ level: 'info', detail: { attempts: 2 } }] })
    expect(JSON.stringify(snapshot)).toBe(original)
  })

  it('protects reports in previews, direct copies, saved files and every part of support messages', async () => {
    const { invoke } = fixture()
    const preview = await invoke('preview-feedback') as { id: string; text: string }
    await invoke('copy-feedback', preview.id)
    await invoke('copy-feedback')
    await invoke('export-feedback', preview.id)
    await invoke('export-feedback')
    await invoke('copy-feedback', {
      type: 'bug', description: '打开失败 /Users/textMarker/config.json', identity: '账号 /home/userMarker/config.json',
      contact: 'contactMarker@example.invalid', lastFailure: 'D:\\failureMarker\\notes.txt', attachReport: true,
    })
    expect(preview.text).toContain('自检正常')
    expect(writes.clipboard).toHaveBeenCalledTimes(3)
    expect(writes.file).toHaveBeenCalledTimes(2)
    expect(writes.clipboard.mock.calls[0][0]).toBe(preview.text)
    expect(writes.file.mock.calls[0][1]).toBe(preview.text)
    expect(writes.clipboard.mock.calls[2][0]).toContain('打开失败')
    expect(JSON.stringify([preview, writes.clipboard.mock.calls, writes.file.mock.calls])).not.toContain('Marker')
  })

  it('refuses every output on a failed final check, including previously approved previews and messages with attachments', async () => {
    const { invoke, rememberExportedFile } = fixture()
    const preview = await invoke('preview-feedback') as { id: string }
    const create = redaction.createBundleRedactor
    vi.spyOn(redaction, 'createBundleRedactor').mockImplementation((context) => ({ ...create(context), isClean: () => false }))
    await expect(invoke('list')).rejects.toThrow()
    await expect(invoke('preview-feedback')).rejects.toThrow()
    await expect(invoke('copy-feedback', preview.id)).rejects.toThrow()
    await expect(invoke('copy-feedback')).rejects.toThrow()
    await expect(invoke('export-feedback', preview.id)).rejects.toThrow()
    await expect(invoke('export-feedback')).rejects.toThrow()
    for (const attachReport of [true, false]) {
      await expect(invoke('copy-feedback', { type: 'idea', description: '功能建议', attachReport })).rejects.toThrow()
    }
    expect(writes.clipboard).not.toHaveBeenCalled()
    expect(writes.file).not.toHaveBeenCalled()
    expect(rememberExportedFile).not.toHaveBeenCalled()
  })

  it('does not send users to share raw files after a preview size error', async () => {
    const { invoke, runtimeLog } = fixture()
    runtimeLog.captureFeedbackReport.mockResolvedValue({ text: '字'.repeat(2_000_001), entries: 0 })
    await expect(invoke('preview-feedback')).rejects.not.toThrow('直接发送')
  })
})
