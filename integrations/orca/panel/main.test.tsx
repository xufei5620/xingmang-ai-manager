import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { platformCapabilitiesFor } from '../../../electron/platform-capabilities'
import { createPreviewApi } from '../preview/fixtures'
import type { agentSections } from '../setup'
import { createCliController, type CliRow } from './cli/controller'
import { account } from './connect/fixtures.test-support'
import { createDesktopController } from './desktop/controller'
import { createSetupBatch } from './guide/batch'
import { AgentRows, createAgentControllers } from './main'

const options = { api: createPreviewApi(), session: account(), capabilities: platformCapabilitiesFor('win32', 'x64') }
const cli = createCliController(options)
const desktop = createDesktopController(options)
const batch = createSetupBatch(cli, desktop)
const installed = { device: { installed: true, canOpen: true } }
const apps = {
  claudeDesktop: installed, codexDesktop: { device: { ...installed.device, canConnect: true } },
  antigravity: installed, workbuddy: installed,
}

function render(section: typeof agentSections[number], codex: CliRow = { installed: true },
  devices: ReturnType<typeof desktop.snapshot> = apps) {
  const ready = { installed: true, configured: true }
  const commands = { claude: ready, codex, grok: ready, antigravity: ready }
  return renderToStaticMarkup(<AgentRows {...options} section={section} cli={cli} desktop={desktop}
    commands={commands} apps={devices} jobs={{}} batch={batch} versions={{}}
    onConnected={vi.fn()} onRecharge={vi.fn()} />)
}

it('shows only the selected agent and its own actions, without another page in settings', () => {
  for (const [section, command, app] of [
    ['agent-claude', 'claude', 'claudeDesktop'],
    ['agent-codex', 'codex', 'codexDesktop'],
    ['agent-antigravity', 'antigravity', 'antigravity'],
    ['agent-grok', 'grok', null],
    ['agent-workbuddy', null, 'workbuddy'],
  ] as const) {
    const html = render(section)
    expect(html.match(/data-command="[^"]+"/g) ?? []).toEqual(command ? ['data-command="' + command + '"'] : [])
    expect(html.match(/data-tool="[^"]+"/g) ?? []).toEqual(app ? ['data-tool="' + app + '"'] : [])
    expect(html).not.toMatch(/<h[12]|<nav|工具管理|用量与充值|本机应用|连接状态|账户余额|xm-desktop-heading/)
    if (app) expect(html).toContain('打开')
  }
})

it('reflects shared Codex configuration and never offers to replace protected or uncertain settings', () => {
  for (const state of ['ready', 'preserved', 'blocked'] as const) {
    expect(render('agent-codex', { installed: true, codexDesktopStatus: state })).not.toContain('接入当前账号')
  }
  expect(render('agent-codex', { configUnknown: true, preserveConfig: true })).not.toContain('接入当前账号')
  expect(render('agent-codex', { error: '检测异常', codexDesktopStatus: 'connect' })).not.toContain('接入当前账号')
  expect(render('agent-codex', { pending: true })).not.toContain('接入当前账号')
  expect(render('agent-codex', { installed: false, codexDesktopStatus: 'connect' })).toContain('接入当前账号')
  expect(render('agent-codex', { installed: false, codexDesktopStatus: 'ready' })).toContain('已连接星芒')
  expect(render('agent-codex', { installed: true, preserveConfig: true }, {
    codexDesktop: { device: { installed: false, canInstall: true } },
  })).toContain('仅安装')
})

it('does not attribute a workbench relay to the system Codex desktop app', () => {
  const pending = render('agent-codex', {
    installed: true, localCli: { found: true, login: 'official' }, canConnect: true, codexDesktopStatus: 'connect',
  })
  expect(pending).toContain('配置星芒</button>')
  expect(pending).not.toContain('接入当前账号')
  expect(pending).toContain('打开')
  const standalone = render('agent-codex', {
    installed: true, localCli: { found: true, login: 'official' }, configured: true, codexDesktopStatus: 'ready',
  })
  expect(standalone).toContain('工作台已配置星芒')
  expect(standalone).not.toContain('已连接星芒')
  const desktopOnly = render('agent-codex', {
    installed: false, canInstall: true, localCli: { found: false, login: 'official' }, codexDesktopStatus: 'ready',
  })
  expect(desktopOnly).toContain('ChatGPT 官方登录记录')
  expect(desktopOnly).not.toMatch(/本机已安装|已连接星芒/)
})

it('shares one initial Antigravity inspection and performs a fresh inspection on a later retry', async () => {
  const api = createPreviewApi()
  const inspect = vi.spyOn(api, 'inspectAntigravity')
  const controllers = createAgentControllers(api, options.session, options.capabilities)
  const stopDesktop = controllers.desktop.start()
  const stopCli = controllers.cli.start()
  try {
    expect(inspect).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await controllers.desktop.refresh('antigravity')
    expect(inspect).toHaveBeenCalledTimes(2)
    expect(controllers.desktop.snapshot().antigravity?.device?.installed).toBe(true)
    expect(controllers.cli.snapshot().antigravity?.installed).toBe(false)
  } finally {
    stopCli()
    stopDesktop()
  }
})

it('offers only the missing Antigravity companion without changing an existing sign-in', () => {
  const html = renderToStaticMarkup(<AgentRows {...options} section="agent-antigravity" cli={cli} desktop={desktop}
    commands={{ antigravity: { installed: true, preserveConfig: true } }}
    apps={{ antigravity: { device: { installed: false, canInstall: true } } }}
    jobs={{}} batch={batch} versions={{}} onConnected={vi.fn()} onRecharge={vi.fn()} />)
  expect(html).toContain('保留 Google 账号登录')
  expect(html).toContain('仅安装</button>')
  expect(html).not.toContain('接入当前账号')
})

it('keeps scoped retries, real progress, cancellation and actionable folded errors', () => {
  const text = '本次安装未完成，请检查连接后再试。'.repeat(4)
  const failed = render('agent-workbuddy', {}, { workbuddy: { error: text } })
  expect(failed).toContain('<details')
  expect(failed).toContain(text)
  expect(failed).toContain('重新检测')
  const active = render('agent-claude', {}, { claudeDesktop: {
    progress: { label: '正在下载', percent: 68, cancel: vi.fn() },
    notice: { text, error: true, recharge: true },
  } })
  expect(active).toContain('正在下载 · 68%')
  expect(active).toContain('value="68"')
  expect(active).toContain('取消</button>')
  expect(active).toContain('去充值</button>')
  expect(active).not.toContain('重新检测 Claude Desktop')
})
