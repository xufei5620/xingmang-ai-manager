import { describe, expect, it } from 'vitest'
import type { ExternalClientStatus } from '../../../../electron/ipc-contract'
import { externalCcSwitchKeptExpired, externalSetupAction, presentExternalClients, readExternalCcSwitchKept, visibleExternalClients, writeExternalCcSwitchKept } from './external-model'
import { isToolId } from './model'
import { describeConnection } from './tool-connection'

const status: ExternalClientStatus = { tool: 'workbuddy', installed: false, version: null, path: null, installDirectory: null, running: false, installSupported: true, launchSupported: true, detectionError: null, installHint: null, configured: false, model: null, configurationSource: 'missing', configurationError: null }
const present = (patch: Partial<ExternalClientStatus>) => presentExternalClients([{ ...status, ...patch }])[0]

describe('external client lifecycle presentation', () => {
  it('keeps external clients outside the provider configuration tool IDs', () => {
    for (const tool of ['workbuddy', 'claudeDesktop', 'opencode']) expect(isToolId(tool)).toBe(false)
    expect(isToolId('codexDesktop')).toBe(true)
  })
  // OpenCode 2026-12-06 下架：哪怕上次存下的检测结果里还有它，首页也不给它一行。
  it('leaves out a row for the retired OpenCode', () => {
    expect(presentExternalClients([{ ...status, tool: 'opencode', installed: true }, { ...status, tool: 'claudeDesktop' }]).map((entry) => entry.status.tool)).toEqual(['claudeDesktop'])
  })
  it('moves from install to configure to launch using detected state', () => {
    expect(present({ tool: 'claudeDesktop' }).action).toBe('install')
    expect(present({ installed: true }).action).toBe('configure')
    expect(present({ installed: true, configured: true, configurationSource: 'xingmang' }).action).toBe('launch')
  })
  // yoyo 2026-11-18「下线」：星芒不装 WorkBuddy、不给下载，没装时那颗按钮是「重新检测」，点得动。
  it('offers WorkBuddy a rescan instead of an install while it is missing', () => {
    expect(present({ installSupported: false })).toMatchObject({ action: 'scan', disabled: false })
    expect(present({ installed: true }).action).toBe('configure')
  })
  it('opens an existing third-party configuration without assuming account ownership', () => {
    const value = present({ installed: true, configurationSource: 'other' })
    expect(value.action).toBe('launch')
    expect(value.ready).toBe(true)
    expect(value.configurationStatus).toBe('unknownSource')
    expect(value.detail).toContain('正在使用其他来源的设置')
    expect(value.detail).not.toContain('还没填完')
  })
  it('shows a complete manual Claude configuration as ready without associating an account', () => {
    const value = present({ tool: 'claudeDesktop', installed: true, configurationSource: 'other', configurationReady: true })
    expect(value).toMatchObject({ ready: true, action: 'launch', configurationStatus: 'ready', status: { configured: false, configurationSource: 'other' } })
    expect(value.detail).toContain('自动获取模型')
    expect(value.detail).not.toContain('其他账号')
  })
  it('shows Claude Desktop on its official login as the customer\'s own Claude account rather than unconnected', () => {
    const value = present({ tool: 'claudeDesktop', installed: true, version: '2.42304.0', configurationSource: 'other', configurationReady: false, officialAccount: true })
    expect(value).toMatchObject({ ready: true, action: 'launch', configurationStatus: 'official' })
    expect(value.detail).toBe('Claude 账号 · v2.42304.0')
    expect(present({ tool: 'claudeDesktop', installed: true, version: '2.42304.0', configurationSource: 'missing', officialAccount: true, running: true }).detail)
      .toBe('Claude 账号 · v2.42304.0 · 运行中')
    // 配置读坏了照旧先说读坏了，不说成官方账号。
    expect(present({ tool: 'claudeDesktop', installed: true, configurationSource: 'unknown', configurationError: 'config denied', officialAccount: true }))
      .toMatchObject({ ready: false, action: 'configure', configurationStatus: 'unconfigured', detail: 'config denied' })
  })
  it('does not mark an incomplete or unreadable Claude configuration as ready', () => {
    const value = present({ tool: 'claudeDesktop', installed: true, configurationSource: 'other', configurationReady: false })
    expect(value).toMatchObject({ ready: false, action: 'configure', configurationStatus: 'unconfigured' })
    expect(value.detail).toContain('正在使用其他来源的设置，尚未填写完整')
    expect(present({ tool: 'claudeDesktop', installed: true, configured: true, configurationReady: true, configurationError: 'config denied' }))
      .toMatchObject({ ready: false, action: 'configure', configurationStatus: 'unconfigured', detail: 'config denied' })
  })
  it('separates runtime detection failure from configuration read failure', () => {
    expect(present({ installed: true, detectionError: 'path denied' }).action).toBe('scan')
    const value = present({ installed: true, configurationSource: 'unknown', configurationError: 'config denied' })
    expect(value.action).toBe('configure')
    expect(value.detail).toBe('config denied')
  })

  it('redacts the local path either snapshot error carries onto the client row (R-S7b)', () => {
    // Both fields reach the screen as the row subtitle without passing through
    // errorMessage, so I13's redaction has to happen here. An English detection
    // failure is not shown at all: the row says it in Chinese and the original
    // goes to the runtime log (ipc.ts).
    expect(present({ installed: true, detectionError: "EACCES: permission denied, open 'C:\\Users\\yoyo\\AppData\\Local\\WorkBuddy\\config.json'" }).detail)
      .toBe('无权读取该工具的文件，通常是被安全软件拦截。请点击「重新检测」；如仍失败，请在「反馈与客服」页导出报告并发送给客服。')
    expect(present({ installed: true, detectionError: '读取 C:\\Users\\yoyo\\AppData\\Local\\WorkBuddy 失败' }).detail)
      .toBe('读取 本机路径 失败')
    // 带空格的文件夹名（Application Support）也整段换掉，以前只剥到空格为止。
    const configuration = present({ installed: true, configurationSource: 'unknown', configurationError: '读取 /Users/yoyo/Library/Application Support/config.json 失败' }).detail
    expect(configuration).toBe('读取 本机路径 失败')
    expect(configuration).not.toContain('yoyo')
    // 脱敏后为空的错误字段不能把后面的版本、安装文案挡掉。
    expect(present({ installed: true, version: 'v2.0', detectionError: '  ' }).detail).toBe('v2.0')
  })

  it('respects platform support and keeps version/model/running details visible', () => {
    expect(present({ tool: 'claudeDesktop', installSupported: false, installHint: 'manual only' })).toMatchObject({ disabled: true, detail: 'manual only' })
    expect(present({ installed: true, configured: true, launchSupported: false }).disabled).toBe(true)
    expect(present({ installed: true, running: true, version: 'v2.0', model: 'deepseek-test' }).detail).toBe('v2.0 · 运行中 · deepseek-test')
  })

  it('tells a running client that its connection route has not moved yet instead of naming the model', () => {
    // 第四十三批 A：换了线路、客户端开着，这次没换成。
    for (const tool of ['claudeDesktop', 'workbuddy'] as const) {
      expect(present({ tool, installed: true, running: true, version: 'v2.0', model: 'gpt-5.4', configurationSource: 'other', routePending: true }).detail)
        .toBe('v2.0 · 运行中 · 连接线路暂未变更，请完全退出后点击「重新检测」')
    }
    expect(present({ tool: 'claudeDesktop', installed: true, running: true, version: 'v2.0', configurationSource: 'other', configurationReady: true, routePending: true }))
      .toMatchObject({ configurationStatus: 'ready', action: 'launch', detail: 'v2.0 · 运行中 · 连接线路暂未变更，请完全退出后点击「重新检测」' })
    expect(present({ installed: true, running: false, version: 'v2.0', model: 'gpt-5.4', configurationSource: 'other', routePending: true }).detail)
      .toBe('v2.0 · gpt-5.4')
  })

  it('says the route will move by itself once the client quits when the main process rechecks it', () => {
    // xm 三线路 C11：星芒账号的那几行，关掉客户端后星芒自己会换，不用再点「重新检测」。
    expect(present({ installed: true, running: true, version: 'v2.0', model: 'gpt-5.4', configurationSource: 'other', routePending: true, routeRecheck: true }).detail)
      .toBe('v2.0 · 运行中 · 正在运行，完全退出后将自动切换到当前线路')
  })

  it('says a running client will take the new key by itself once it quits', () => {
    // #1113：借的那个工具换了 Key，客户端开着，退出后星芒自己换。
    for (const tool of ['claudeDesktop', 'workbuddy'] as const) {
      expect(present({ tool, installed: true, running: true, version: 'v2.0', model: 'gpt-5.4', configured: true, configurationSource: 'xingmang', keyPending: true }))
        .toMatchObject({ action: 'launch', detail: 'v2.0 · 运行中 · 正在运行，完全退出后将自动更换为新密钥' })
    }
    expect(present({ installed: true, running: false, version: 'v2.0', model: 'gpt-5.4', configured: true, configurationSource: 'xingmang', keyPending: true }).detail)
      .toBe('v2.0 · gpt-5.4')
    // A pending route says it first: the route moves in the same pass before the key does.
    expect(present({ installed: true, running: true, version: 'v2.0', model: 'gpt-5.4', configurationSource: 'other', routePending: true, routeRecheck: true, keyPending: true }).detail)
      .toBe('v2.0 · 运行中 · 正在运行，完全退出后将自动切换到当前线路')
  })
})

// yoyo 2026-12-13「桌面端接管」：只认 CC Switch 加的那份（主进程按它固定的编号标 ccSwitchProfile）。
describe('Claude Desktop taken over by CC Switch', () => {
  const takenOver: Partial<ExternalClientStatus> = { tool: 'claudeDesktop', installed: true, version: '1.2.3', configurationSource: 'other', configurationReady: true, model: 'claude-sonnet-other', ccSwitchProfile: true }

  it('says CC Switch took it over instead of showing a green ready row with another model', () => {
    const value = present(takenOver)
    expect(value).toMatchObject({ ready: true, action: 'launch', configurationStatus: 'ccSwitch', detail: '正在使用 CC Switch 中的设置，未使用当前账号' })
  })

  it('goes back to the plain row once the customer kept it, or when the profile is the current account\'s', () => {
    expect(presentExternalClients([{ ...status, ...takenOver }], { ccSwitchKept: true })[0].configurationStatus).toBe('ready')
    expect(present({ ...takenOver, configured: true, configurationSource: 'xingmang' }).configurationStatus).toBe('ready')
  })

  it('lets an unreadable configuration or the official login speak first', () => {
    expect(present({ ...takenOver, configurationError: 'config denied' }).configurationStatus).toBe('unconfigured')
    expect(present({ ...takenOver, officialAccount: true }).configurationStatus).toBe('official')
  })

  it('remembers keeping the profile and forgets it once a real scan shows another profile in use', () => {
    const map = new Map<string, string>()
    const storage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value) }, removeItem: (key: string) => { map.delete(key) } }
    expect(readExternalCcSwitchKept(storage)).toBe(false)
    writeExternalCcSwitchKept(storage, true)
    expect(readExternalCcSwitchKept(storage)).toBe(true)
    writeExternalCcSwitchKept(storage, false)
    expect(readExternalCcSwitchKept(storage)).toBe(false)
    expect(readExternalCcSwitchKept(null)).toBe(false)

    const desktop = { ...status, ...takenOver } as ExternalClientStatus
    expect(externalCcSwitchKeptExpired([desktop])).toBe(false)
    expect(externalCcSwitchKeptExpired([{ ...desktop, ccSwitchProfile: undefined }])).toBe(true)
    expect(externalCcSwitchKeptExpired([{ ...desktop, ccSwitchProfile: undefined, cachedAt: '2026-12-13T00:00:00.000Z' }])).toBe(false)
    expect(externalCcSwitchKeptExpired([{ ...desktop, ccSwitchProfile: undefined, detectionError: '检测超时' }])).toBe(false)
    expect(externalCcSwitchKeptExpired([{ ...desktop, ccSwitchProfile: undefined, configurationError: 'config denied' }])).toBe(false)
    expect(externalCcSwitchKeptExpired([status])).toBe(false)
  })
})

describe('visibleExternalClients', () => {
  it('drops the desktop-client rows on Linux, where none of them can be installed or opened', () => {
    const statuses = [status, { ...status, tool: 'claudeDesktop' as const }]
    expect(visibleExternalClients('linux', statuses)).toEqual([])
    expect(visibleExternalClients('linux', [])).toBe(visibleExternalClients('linux', statuses))
  })

  it('keeps every row on Windows and macOS', () => {
    const statuses = [status]
    expect(visibleExternalClients('win', statuses)).toBe(statuses)
    expect(visibleExternalClients('mac', statuses)).toBe(statuses)
  })
})

it('only offers a manual download for the exact approved Claude Desktop URL', () => {
  const client = { ...status, tool: 'claudeDesktop' as const, installSupported: false, officialDownloadUrl: 'https://claude.com/download' }
  expect(externalSetupAction(client, false)).toBe('download')
  expect(externalSetupAction({ ...client, officialDownloadUrl: client.officialDownloadUrl + '?next=other' }, false)).toBe('unavailable')
  expect(externalSetupAction({ ...client, detectionError: 'unconfirmed' }, true)).toBe('scan')
  expect(externalSetupAction({ ...client, tool: 'workbuddy', installSupported: true }, false)).toBe('scan')
})

it('requires current client ownership and complete settings, withholding old models and raw diagnostics', () => {
  const client = { tool: 'claudeDesktop' as const, installed: true, configured: true, configurationReady: true,
    configurationSource: 'xingmang' as const, model: 'claude-opus-5', version: 'v2.4.3' }
  const details = (change: Partial<ExternalClientStatus>) => describeConnection(present({ ...client, ...change }), { account: '星芒账号' })
  expect(details({}).source).toContain('当前账号')
  expect(details({ officialAccount: true }).source).toContain('官方')
  for (const change of [{ keyPending: true }, { routePending: true }, { configured: false }, { configurationReady: false },
    { configurationError: 'C:/Fixture/example' }, { detectionError: 'sk-not-a-real-key' }]) {
    const report = details(change)
    expect(report.source).not.toContain('当前账号')
    expect(JSON.stringify(report)).not.toMatch(/sk-|Fixture|claude-opus/)
  }
  expect(details({ detectionError: 'Claude Desktop 安装在 F 盘，星芒无法识别，需移回 E 盘才能使用。C:/Fixture' }).note).not.toContain('Fixture')
})
