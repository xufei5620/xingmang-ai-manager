import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { agentMoreTools, agentTools, withStatus } from '../../fixtures/agents'
import { blankSnapshot, toAgentTools } from '../../host/pages/agents-view'
import { AgentsPage } from './AgentsPage'
import type { AgentsPageProps } from './types'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

function doNothing() {}

const base: AgentsPageProps = {
  platform: 'windows',
  tools: agentTools,
  moreTools: agentMoreTools,
  onOpenTool: doNothing,
  onInstall: doNothing,
  onInstallAll: doNothing,
  onRetry: doNothing,
  onCancel: doNothing,
  onUpdate: doNothing,
  onReinstall: doNothing,
  onUninstall: doNothing,
  onLaunch: doNothing,
  onOpenInTerminal: doNothing,
  onRestart: doNothing,
  onRecheck: doNothing,
  onSourceChange: doNothing,
  onEnterOwnKey: doNothing,
  onModelChange: doNothing,
  onDriveChange: doNothing,
  onOpenLocation: doNothing,
  onShowBackups: doNothing,
  onSupport: doNothing,
}

function card(html: string, name: string): string {
  return html.split('<article').find((part) => part.includes(`aria-label="${name}"`))?.split('</article>')[0] ?? ''
}

describe('AgentsPage', () => {
  it('offers a single shared image skill switch without requiring an installed CLI', () => {
    const props = { ...base, tools: [], moreTools: [], onSwitchImageSkill: doNothing }
    const html = renderToStaticMarkup(<AgentsPage {...props} imageSkillAccount="paused" />)
    expect(html).toContain('画图技能')
    expect(html).toContain('上一个账号')
    expect(html.match(/>换成当前账号<\/button>/g)).toHaveLength(1)
    expect(renderToStaticMarkup(<AgentsPage {...props} />)).not.toContain('换成当前账号')
    const busy = renderToStaticMarkup(<AgentsPage {...props} imageSkillAccount="switching" />)
    expect(busy).toMatch(/<button[^>]+disabled[^>]*>正在切换<\/button>/)
  })

  it('says on the card itself that an open desktop client must be quit before the new account applies', () => {
    const waiting = agentTools.map((tool) => ({ ...tool, status: { kind: 'installed' } as const, needsRestart: true }))
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={waiting} />)
    expect(html.match(/完全退出后重新打开，新设置才生效/g)).toHaveLength(2)
    const closed = waiting.map((tool) => ({ ...tool, needsRestart: false }))
    expect(renderToStaticMarkup(<AgentsPage {...base} tools={closed} />)).not.toContain('完全退出')
  })

  it('keeps the original launch next to a switch only on installed cards using another account', () => {
    const tools = agentTools.map((tool) => tool.id === 'claude' ? tool : { ...tool, sourceId: undefined, usesAnotherAccount: true as const })
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} />)
    for (const name of ['Codex', 'Codex 桌面端']) {
      const shown = card(html, name)
      expect(shown).toContain('正在使用另一个账号')
      expect(shown).toContain('>换成当前账号</button>')
      expect(shown).toContain('>打开原版</button>')
      expect(shown).toContain('>在星芒里用</button>')
      expect(shown).toContain(`管理 ${name}`)
    }
    for (const name of ['Claude Code', 'Antigravity', 'Antigravity 桌面端']) {
      expect(card(html, name)).not.toMatch(/正在使用另一个账号|换成当前账号/)
    }
  })

  it.each(['codex', 'codex-desktop'] as const)('identifies DeepSeek on %s without offering it as an account choice', (id) => {
    const [tool] = blankSnapshot('checking').tools
    const tools = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{
        ...tool, id, status: { kind: 'installed', version: null, updateVersion: null },
        sources: ['account', 'official', 'customer-own-credential'], source: null, modelId: null, codexDeepSeek: true,
      }],
    }, { [id]: ['cached-model'] }, 'windows')
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} moreTools={[]} openToolId={id} />)
    expect(html).toContain('role="status">正在使用 DeepSeek 开放平台（自己的密钥）')
    expect(html.match(/DeepSeek 开放平台/g)).toHaveLength(1)
    expect(html.match(/role="radio"/g)).toHaveLength(3)
    expect(html).toContain('星芒账号')
    expect(html).not.toMatch(/aria-checked="true"|默认模型|cached-model|type="password"/)
  })

  it('offers open for installed tools and update only when there is one', () => {
    const html = renderToStaticMarkup(<AgentsPage {...base} />)
    expect(card(html, 'Codex')).toContain('更新')
    expect(card(html, 'Claude Code')).toContain('在星芒里用')
    expect(card(html, 'Claude Code')).not.toContain('更新')
  })

  it.each(['codex-desktop', 'claude-desktop'] as const)('offers the available update directly on the %s card', (id) => {
    const tools = withStatus(agentTools, id, { status: { kind: 'installed', version: '1.0', updateVersion: '1.1' } })
    const name = tools.find((tool) => tool.id === id)!.name
    const shown = card(renderToStaticMarkup(<AgentsPage {...base} tools={tools} />), name)
    expect(shown).toContain('title="更新到 1.1"')
    expect(shown).toContain('>更新</button>')
    expect(shown).toContain(`管理 ${name}`)
    expect(card(renderToStaticMarkup(<AgentsPage {...base} />), name)).not.toContain('>更新</button>')
  })

  it('offers only real destinations on each installed card', () => {
    const tools = agentTools.map((tool) => ({ ...tool, status: { kind: 'installed' } as const }))
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} />)
    for (const tool of tools) {
      const shown = card(html, tool.name)
      const labels = Array.from(shown.matchAll(/>([^<>]+)<\/button>/g), (match) => match[1])
      const expected = ['deepseek', 'codex', 'claude', 'codex-desktop'].includes(tool.id)
        ? ['在星芒里用', '打开原版']
        : tool.id === 'deepseek-desktop' ? ['打开原版'] : ['打开']
      expect(labels, tool.name).toEqual(expected)
      expect(shown).toContain(`管理 ${tool.name}`)
    }
  })

  // 1.0 全量真测：两台电脑都把「点命令行的卡片，出来一个桌面软件」报成开错了。
  it('says that the DeepSeek command line card opens the desktop app once that is installed', () => {
    const tools = agentTools.map((tool) => ({ ...tool, status: { kind: 'installed' } as const }))
    const both = tools.map((tool) => ({ ...tool, opensDesktopApp: tool.id === 'deepseek' || undefined }))
    const shown = card(renderToStaticMarkup(<AgentsPage {...base} tools={both} />), 'DeepSeek Harness')
    expect(shown).toContain('>打开桌面端</button>')
    expect(shown).not.toContain('打开原版')
    expect(renderToStaticMarkup(<AgentsPage {...base} tools={both} openToolId="deepseek" />)).toContain('「打开桌面端」会打开 DeepSeek 桌面端。')
    expect(renderToStaticMarkup(<AgentsPage {...base} tools={tools} openToolId="deepseek" />)).toContain('「打开原版」会打开终端。')
  })

  it('shows each DeepSeek version on its own card and never invents an unread version', () => {
    const tools = withStatus(agentTools, 'deepseek-desktop', { status: { kind: 'installed', version: '2.7.1' } })
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} />)
    expect(card(html, 'DeepSeek Harness')).toContain('版本 0.8.2')
    expect(card(html, 'DeepSeek Harness')).not.toContain('2.7.1')
    expect(card(html, 'DeepSeek 桌面端')).toContain('版本 2.7.1')
    expect(card(html, 'DeepSeek 桌面端')).not.toContain('0.8.2')
    expect(card(html, 'DeepSeek 桌面端')).not.toMatch(/候选版|更新|重新安装/)
    const unknown = withStatus(tools, 'deepseek-desktop', { status: { kind: 'installed' } })
    expect(card(renderToStaticMarkup(<AgentsPage {...base} tools={unknown} />), 'DeepSeek 桌面端')).not.toContain('版本')
  })

  it('offers an individual DeepSeek desktop install with the release candidate notice', () => {
    const tools = withStatus(agentTools, 'deepseek-desktop', { status: { kind: 'not-installed' } })
    const desktop = card(renderToStaticMarkup(<AgentsPage {...base} tools={tools} />), 'DeepSeek 桌面端')
    expect(desktop).toContain('>安装</button>')
    expect(desktop).toContain('DeepSeek 目前提供的是候选版')
    expect(desktop).not.toMatch(/安装说明|需自行安装|打开原版|重新安装|账号来源|更新|href=/)
    const onlyDesktop = tools.filter(({ id }) => id === 'deepseek-desktop')
    expect(renderToStaticMarkup(<AgentsPage {...base} tools={onlyDesktop} />)).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*全部安装/)
  })

  it('keeps the candidate notice next to resume and retry without offering to update or launch', () => {
    for (const [status, label, reason] of [
      [{ kind: 'not-installed', interrupted: true }, '继续安装', '上次没装完'],
      [{ kind: 'failed', shortLabel: '下载失败', title: '安装未完成', detail: '请重试', retryLabel: '重试' }, '重试', '下载失败'],
    ] as const) {
      const tools = withStatus(agentTools, 'deepseek-desktop', { status })
      const desktop = card(renderToStaticMarkup(<AgentsPage {...base} tools={tools} />), 'DeepSeek 桌面端')
      expect(desktop).toContain('DeepSeek 目前提供的是候选版')
      expect(desktop).toContain(`>${label}</button>`)
      expect(desktop).toContain(reason)
      expect(desktop).not.toMatch(/更新|打开原版|配置 API Key/)
    }
  })

  it('shows real DeepSeek desktop progress and stops offering cancel at handoff', () => {
    const running = { kind: 'running', step: 'download', percent: 37 } as const
    const tools = withStatus(agentTools, 'deepseek-desktop', { status: running })
    const desktop = card(renderToStaticMarkup(<AgentsPage {...base} tools={tools} />), 'DeepSeek 桌面端')
    expect(desktop).toContain('正在下载 37%')
    expect(desktop).toContain('aria-valuenow="37"')
    expect(desktop).toContain('取消安装 DeepSeek 桌面端')
    const installing = withStatus(tools, 'deepseek-desktop', { status: { ...running, step: 'install', percent: null, uncancellable: true } })
    const handedOff = card(renderToStaticMarkup(<AgentsPage {...base} tools={installing} />), 'DeepSeek 桌面端')
    expect(handedOff).toContain('正在安装，请稍等')
    expect(handedOff).not.toMatch(/aria-valuenow|取消安装|打开原版|配置 API Key/)
  })

  it('offers only the CLI on computers without a supported DeepSeek desktop build', () => {
    const tools = withStatus(agentTools, 'deepseek-desktop', { status: { kind: 'not-installed' } })
    const unsupported = withStatus(tools, 'deepseek-desktop', { desktopUnsupported: true })
    const fallback = card(renderToStaticMarkup(<AgentsPage {...base} tools={unsupported} />), 'DeepSeek 桌面端')
    expect(fallback).toContain('DeepSeek 还没有这种电脑的桌面端')
    expect(fallback).toContain('查看命令行版</button>')
    expect(fallback).not.toMatch(/安装|重新检测|打开原版|候选版|href=/)
    const linux = card(renderToStaticMarkup(<AgentsPage {...base} platform="linux" tools={unsupported} />), 'DeepSeek 桌面端')
    expect(linux).toContain('星芒暂不支持在 Linux 上打开 DeepSeek 桌面端')
    expect(linux).toContain('查看命令行版</button>')
    expect(linux).not.toContain('还没有这种电脑的桌面端')
    expect(linux).not.toMatch(/安装|候选版|打开原版|href=/)
  })

  it('keeps both destinations off cards that cannot be opened', () => {
    for (const status of [
      { kind: 'checking' }, { kind: 'not-installed' }, { kind: 'unknown' },
      { kind: 'running', percent: 30, step: 'download' },
      { kind: 'failed', shortLabel: '安装失败', title: '安装失败', detail: '请重试', retryLabel: '重试' },
    ] as const) {
      const tools = agentTools.map((tool) => ({ ...tool, status }))
      const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} moreTools={[]} />)
      expect(html).not.toMatch(/>(在星芒里用|打开原版|打开)<\/button>/)
    }
  })

  it('does not offer to install a tool it failed to detect', () => {
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: { kind: 'unknown' } })} />)
    expect(card(html, 'Grok')).toContain('重新检测')
    expect(card(html, 'Grok')).not.toContain('安装</button>')
  })

  it('shows required free space only before installing DeepSeek, keeping resume actions and reasons', () => {
    for (const [status, label, reason] of [
      [{ kind: 'not-installed' }, '安装', '管理 DeepSeek Harness'],
      [{ kind: 'not-installed', interrupted: true }, '继续安装', '上次没装完'],
      [{ kind: 'not-installed', needsAuthorization: true }, '继续安装', '需要 Windows 授权'],
    ] as const) {
      const tools = agentTools.map((tool) => ({ ...tool, status }))
      const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} moreTools={[]} />)
      const deepSeek = card(html, 'DeepSeek Harness')
      expect(deepSeek).toContain('至少 1 GB 可用空间')
      expect(deepSeek).toContain(`>${label}</button>`)
      expect(deepSeek).toContain(reason)
      expect(html.match(/1 GB/g)).toHaveLength(1)
    }
    expect(renderToStaticMarkup(<AgentsPage {...base} />)).not.toContain('1 GB')
  })

  it('keeps a manual WorkBuddy setup out of bulk installation', () => {
    const tools = withStatus(withStatus(agentTools, 'antigravity', { status: { kind: 'installed' } }), 'workbuddy', { status: { kind: 'not-installed' } })
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} />)
    expect(card(html, 'WorkBuddy')).toContain('安装</button>')
    expect(card(html, 'WorkBuddy')).toContain('需自行安装')
    expect(card(html, 'WorkBuddy')).not.toContain('重试')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*全部安装/)
  })

  it('does not offer to resume a manual WorkBuddy setup after an interrupted install', () => {
    const tools = withStatus(agentTools, 'workbuddy', { status: { kind: 'not-installed', interrupted: true } })
    const shown = card(renderToStaticMarkup(<AgentsPage {...base} tools={tools} />), 'WorkBuddy')
    expect(shown).toContain('需自行安装')
    expect(shown).not.toMatch(/上次没装完|继续安装|打开<\/button>/)
  })

  it.each([['antigravity', 'Antigravity'], ['antigravity-desktop', 'Antigravity 桌面端']] as const)('explains why %s can no longer be cancelled', (id, name) => {
    const tools = withStatus(agentTools, id, { status: { kind: 'running', step: 'install', percent: null, uncancellable: true } })
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} />)
    expect(card(html, name)).toContain('正在安装，请稍等')
    expect(card(html, name)).not.toContain('取消安装')
  })

  it('explains the wait on the card and to screen readers when API Key setup cannot be cancelled', () => {
    const status = { kind: 'running', step: 'configure', percent: null, uncancellable: true } as const
    const tools = withStatus(agentTools, 'grok', { status })
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} />)
    expect(card(html, 'Grok')).toContain('正在配置 API Key，请稍等')
    expect(card(html, 'Grok')).not.toContain('取消安装')
    expect(html).toContain('role="status">Grok 正在配置 API Key，请稍等')
  })

  it('hides cancel once the system installer has taken over', () => {
    const running = { kind: 'running', percent: null, step: 'install' } as const
    const cancellable = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: running })} />)
    const committed = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: { ...running, uncancellable: true } })} />)
    expect(card(cancellable, 'Grok')).toContain('取消安装 Grok')
    expect(card(committed, 'Grok')).not.toContain('取消安装')
    expect(card(committed, 'Grok')).not.toContain('aria-valuenow')
  })

  it('says what a desktop app is doing even when there is no number for it', () => {
    const running = { kind: 'running', percent: null, step: 'install' } as const
    expect(card(renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'codex-desktop', { status: running })} />), 'Codex 桌面端')).toContain('正在安装</span>')
    expect(card(renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'codex-desktop', { status: { ...running, step: 'download', percent: 37 } })} />), 'Codex 桌面端')).toContain('正在下载 37%')
  })

  it('names an install that was cut off by quitting, on both kinds of cards', () => {
    for (const [id, name] of [['grok', 'Grok'], ['codex-desktop', 'Codex 桌面端']] as const) {
      const html = card(renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, id, { status: { kind: 'not-installed', interrupted: true } })} />), name)
      expect(html).toContain('上次没装完')
      expect(html).toContain('继续安装</button>')
    }
  })

  it('reads out which step an install has reached', () => {
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: { kind: 'running', percent: 37, step: 'download' } })} />)
    expect(html).toContain('role="status">Grok 正在下载，')
  })

  it('says that a tool waits for permission, on both kinds of cards', () => {
    for (const [id, name] of [['grok', 'Grok'], ['codex-desktop', 'Codex 桌面端']] as const) {
      const html = card(renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, id, { status: { kind: 'not-installed', needsAuthorization: true } })} />), name)
      expect(html).toContain('需要 Windows 授权')
      expect(html).toContain('继续安装</button>')
      // 窄卡片放不下「…」，点那句话一样能打开详情。
      expect(html).not.toContain('aria-label="管理')
    }
  })

  it('still opens a tool whose update failed, and installs nothing when nothing is missing', () => {
    const failed = { kind: 'failed', installed: true, shortLabel: '下载失败', title: '更新未完成', detail: '原来的版本仍可使用', retryLabel: '重试' } as const
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(withStatus(agentTools, 'codex', { status: failed }), 'antigravity', { status: { kind: 'installed' } })} />)
    expect(card(html, 'Codex')).toContain('在星芒里用')
    expect(card(html, 'Codex')).toContain('打开原版')
    expect(card(html, 'Codex')).toContain('重试')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*全部安装/)
  })

  it('offers to restart the computer instead of a retry that cannot work, and only where the app can do it', () => {
    const status = { kind: 'failed', shortLabel: '需要重启电脑', title: '需要重启电脑', detail: '重启后即可使用。', restartLabel: '立即重启' } as const
    for (const [id, name] of [['grok', 'Grok'], ['codex-desktop', 'Codex 桌面端']] as const) {
      const tools = withStatus(agentTools, id, { status })
      const html = renderToStaticMarkup(<AgentsPage {...base} tools={tools} onRestartComputer={() => undefined} />)
      expect(card(html, name)).toContain('立即重启</button>')
      expect(card(html, name)).not.toContain('重试')
      expect(card(renderToStaticMarkup(<AgentsPage {...base} tools={tools} />), name)).not.toContain('立即重启')
    }
  })

  it('drops the whole more tools section when nothing is connected yet', () => {
    expect(renderToStaticMarkup(<AgentsPage {...base} moreTools={[]} />)).not.toContain('更多工具')
  })
})
