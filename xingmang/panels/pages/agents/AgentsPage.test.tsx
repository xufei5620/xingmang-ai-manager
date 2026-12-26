import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { agentMoreTools, agentTools, withStatus } from '../../fixtures/agents'
import { AgentsPage } from './AgentsPage'
import type { AgentsPageProps } from './types'

function doNothing() {}

const base: AgentsPageProps = {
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
  it('offers open for installed tools and update only when there is one', () => {
    const html = renderToStaticMarkup(<AgentsPage {...base} />)
    expect(card(html, 'Codex')).toContain('更新')
    expect(card(html, 'Claude Code')).toContain('打开')
    expect(card(html, 'Claude Code')).not.toContain('更新')
  })

  it('does not offer to install a tool it failed to detect', () => {
    const html = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: { kind: 'unknown' } })} />)
    expect(card(html, 'Grok')).toContain('重新检测')
    expect(card(html, 'Grok')).not.toContain('安装</button>')
  })

  it('hides cancel once the system installer has taken over', () => {
    const running = { kind: 'running', percent: null, step: 'install' } as const
    const cancellable = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: running })} />)
    const committed = renderToStaticMarkup(<AgentsPage {...base} tools={withStatus(agentTools, 'grok', { status: { ...running, uncancellable: true } })} />)
    expect(card(cancellable, 'Grok')).toContain('取消安装 Grok')
    expect(card(committed, 'Grok')).not.toContain('取消安装')
    expect(card(committed, 'Grok')).not.toContain('aria-valuenow')
  })

  it('drops the whole more tools section when nothing is connected yet', () => {
    expect(renderToStaticMarkup(<AgentsPage {...base} moreTools={[]} />)).not.toContain('更多工具')
  })
})
