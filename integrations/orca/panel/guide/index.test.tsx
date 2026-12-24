import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { platformCapabilitiesFor } from '../../../../electron/platform-capabilities'
import { createPreviewApi } from '../../preview/fixtures'
import type { SetupBridge } from '../../setup'
import { createCliController, type CliId, type CliRow } from '../cli/controller'
import { account } from '../connect/fixtures.test-support'
import { createDesktopController } from '../desktop/controller'
import { createSetupBatch } from './batch'
import { CommandPanel, SetupRowView } from './index'

const options = { api: createPreviewApi(), session: account(), capabilities: platformCapabilitiesFor('win32', 'x64') }

function commands(codex: CliRow, only?: CliId) {
  const rows = { codex, claude: { installed: true, configured: true }, grok: { pending: true } }
  return renderToStaticMarkup(<CommandPanel cli={createCliController(options)} rows={rows}
    jobs={{}} windows only={only} onRecharge={vi.fn()} />)
}

it('renders one command under its agent with a scoped retry and no extra heading or install action', () => {
  const html = commands({ installed: true, version: '1.2.3', preserveConfig: true, configUnknown: true,
    detail: '已安装，暂时无法确认配置，请重新检测。' }, 'codex')
  expect(html).toContain('data-only="codex"')
  expect(html).toContain('data-command="codex"')
  expect(html).toContain('已安装 · v1.2.3')
  expect(html).toContain('暂时无法确认配置')
  expect(html).not.toContain('已安装，暂时无法确认配置')
  expect(html).toContain('aria-label="重新检测 Codex CLI"')
  expect(html.match(/<button /g)).toHaveLength(1)
  expect(html).not.toMatch(/xm-desktop-heading|命令行工具|Claude Code|Grok Build|连接星芒|>安装<|保留已有配置/)
  expect(commands({ installed: true, configured: true }, 'codex')).toContain('aria-label="重新检测 Codex CLI"')
  expect(commands({ error: '无法确认安装状态。' }, 'codex').match(/>重新检测<\/button>/g)).toHaveLength(1)
})

it('distinguishes a missing standalone CLI from the editor or embedded runtime', () => {
  const missing = { installed: false, canInstall: true }
  const row = commands(missing, 'codex')
  expect(row).toContain('未检测到独立命令行')
  expect(row).not.toContain('未安装')
  expect(commands(missing)).toContain('未安装')
  expect(commands({ pending: true }, 'codex')).not.toContain('未检测到独立命令行')
})

it('separates the local sign-in from workbench configuration and reuses a local CLI', () => {
  const base: CliRow = { installed: true, localCli: { found: true, version: '0.179.0', login: 'official' } }
  const html = commands({ ...base, canConnect: true }, 'codex')
  expect(html).toContain('本机已安装 · v0.179.0 · ChatGPT 官方登录记录')
  expect(html).toContain('工作台待配置')
  expect(html).toContain('配置星芒</button>')
  expect(html).not.toMatch(/>安装<|星芒环境未检测到|订阅有效|已连接星芒/)
  const ready = commands({ ...base, configured: true }, 'codex')
  expect(ready).toContain('工作台已配置星芒')
  expect(ready).toContain('ChatGPT 官方登录记录')
  expect(ready).not.toMatch(/>安装<|>配置星芒</)
  const kept = commands({ ...base, preserveConfig: true }, 'codex')
  expect(kept).toContain('工作台保留已有配置')
  expect(kept).not.toContain('配置星芒</button>')
})

it('makes no official login claim for a key, custom configuration, or inconclusive read', () => {
  for (const [login, label] of [['api', 'API Key 配置'], ['custom', '自定义配置'],
    ['unknown', '登录方式暂时无法确认'], ['none', '未发现登录记录']] as const) {
    const html = commands({ installed: true, localCli: { found: true, login } }, 'codex')
    expect(html).toContain(label)
    expect(html).not.toMatch(/官方登录记录|已注销|未登录/)
  }
})

it('keeps installation, connection and progress controls without allowing refresh during an operation', () => {
  expect(commands({ installed: false, canInstall: true }, 'codex')).toContain('安装</button>')
  expect(commands({ installed: true, canConnect: true }, 'codex')).toContain('连接星芒</button>')
  const busy = commands({ progress: { label: '正在安装', percent: 37, cancellable: true } }, 'codex')
  expect(busy).toContain('正在安装 · 37%')
  expect(busy).toContain('取消</button>')
  expect(busy).not.toContain('重新检测')
  expect(commands({ pending: true }, 'codex')).not.toContain('<button ')
  expect(commands({ canInstall: false }, 'codex')).toBe('')
  const notice = commands({ installed: false, notice: { text: '需要充值后才能继续。'.repeat(6), recharge: true } }, 'codex')
  expect(notice).toContain('展开详情')
  expect(notice).toContain('去充值')
  expect(commands({ installed: true })).toContain('<h2>命令行工具</h2>')
  expect(commands({ installed: true })).toContain('Claude Code')
})

it('shows a configuration warning while offering only the missing companion in the inline guide', () => {
  const cli = createCliController(options)
  const desktop = createDesktopController(options)
  const view = { tool: 'codex', revision: 1, dark: false } as const
  const setup: SetupBridge = {
    read: async () => view, subscribe: () => () => {}, rendered: vi.fn(), report: vi.fn(), measured: vi.fn(),
    scroll: vi.fn(), recharge: vi.fn(), readBalance: async () => null, onBalance: () => () => {},
  }
  const commands = { codex: { installed: true, configUnknown: true, preserveConfig: true,
    detail: '已安装，暂时无法确认配置，请重新检测。' } }
  const apps = { codexDesktop: { device: { installed: false, canInstall: true } } }
  const html = renderToStaticMarkup(<SetupRowView cli={cli} desktop={desktop} setup={setup} view={view}
    batch={createSetupBatch(cli, desktop)} jobs={{}} commands={commands} apps={apps} tool="codex"
    windows onConnected={vi.fn()} />)
  expect(html).toContain('命令行已安装')
  expect(html).toContain('补装桌面端')
  expect(html).toContain('暂时无法确认配置')
  expect(html).not.toMatch(/保留已有|连接星芒|补装命令行/)
})
