import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { codeProjects, codeScenarios, codeTools } from '../../fixtures/code'
import { CodePreview } from '../../fixtures/CodePreview'
import { allFeatures } from '../../fixtures/open-features'
import { ChangesPanel, type ChangesState } from './ChangesPanel'
import type { CodeFrameProps } from './CodeColumn'
import { ToolsPage } from './ToolsPage'
import type { CodeCapabilities } from './types'
import { WorkspacePage } from './WorkspacePage'

const back = { label: '首页', onBack: () => undefined }

function doNothing() {}

function frame(capabilities: CodeCapabilities): CodeFrameProps {
  return {
    back, capabilities, tools: codeTools, projects: codeProjects, defaultView: 'chat',
    onNewWindow: doNothing, onMoreTools: doNothing, onOpenSection: doNothing, onOpenProject: doNothing, onOpenConversation: doNothing,
  }
}

function workspace(capabilities: CodeCapabilities, windowIds = ['pottery-page', 'pottery-booking']): string {
  return renderToStaticMarkup(
    <WorkspacePage
      {...frame(capabilities)}
      project={codeProjects[0]}
      workspace={{ windowIds, views: { 'pottery-page': 'terminal' } }}
      columnCollapsed={false}
      panels={['changes']}
      renderWindow={(conversation, view) => <i data-view={view}>{conversation.title}</i>}
      renderPanel={() => null}
      onWorkspaceChange={doNothing}
      onColumnCollapsedChange={doNothing}
      onOpenFolder={doNothing}
      onHandOff={doNothing}
    />,
  )
}

function changes(state: ChangesState, onRevert?: () => void): string {
  return renderToStaticMarkup(<ChangesPanel state={state} onReload={doNothing} onRevert={onRevert} onViewedChange={doNothing} />)
}

describe('the coding pages', () => {
  it('draws every screen without an undefined value', () => {
    for (const [name, scenario] of Object.entries(codeScenarios)) {
      const html = renderToStaticMarkup(<CodePreview scenario={scenario} openFeatures={allFeatures} back={back} onNotify={doNothing} />)
      expect(html, name).toContain('code-app')
      expect(html, name).not.toMatch(/undefined|NaN|\[object/)
    }
  })

  it('shows no entry for anything that has not been switched on from outside', () => {
    const html = workspace({}) + renderToStaticMarkup(
      <ToolsPage {...frame({})} devices={[{ id: 'local', name: '本机' }]} deviceId="local" view="chat" moreToolIcons={[]} recents={[]} onProjectChange={doNothing} onAddFolder={doNothing} onDeviceChange={doNothing} onViewChange={doNothing} onOpenTool={doNothing} onOpenDesktopApp={doNothing} onOpenRecent={doNothing} />,
    )
    for (const hidden of ['合并请求', '远程电脑', '打开方式', '命令行', '转交其他 AI', '更多工具', '桌面端', '选择设备']) expect(html, hidden).not.toContain(hidden)
    for (const shown of ['编程工具', '正在运行', '任务清单', '新建窗口']) expect(html, shown).toContain(shown)
  })

  it('shows them once they are switched on', () => {
    const html = workspace({ mergeRequests: true, remote: true, terminal: true, handoff: true })
    for (const shown of ['合并请求', '远程电脑', '打开方式', '转交其他 AI']) expect(html, shown).toContain(shown)
  })

  it('never draws a terminal while terminals are off, even if a saved layout asks for one', () => {
    expect(workspace({})).not.toContain('data-view="terminal"')
    expect(workspace({ terminal: true })).toContain('data-view="terminal"')
  })

  it('leaves out a window whose conversation is gone and offers the tools when none is left', () => {
    expect(workspace({}, ['gone', 'pottery-booking']).match(/data-window-id/g)).toHaveLength(1)
    expect(workspace({}, ['gone'])).toContain('选择 AI 开始')
  })

  it('explains why there are no changes and only offers to undo when that is possible', () => {
    expect(changes({ status: 'unsupported', reason: 'no-history' })).toContain('未启用版本记录')
    expect(changes({ status: 'unsupported', reason: 'git-missing' })).toContain('未安装 Git')
    expect(changes({ status: 'failed' })).toContain('重新读取')
    expect(changes({ status: 'ready', files: [] })).toContain('暂无改动')
    const files = [{ id: 'a', name: 'a.ts', added: 1, removed: 0, lines: [], notice: '文件过大，无法显示改动' }]
    expect(changes({ status: 'ready', files })).toContain('文件过大')
    expect(changes({ status: 'ready', files })).not.toContain('还原此处')
    expect(changes({ status: 'ready', files }, doNothing)).toContain('还原此处')
  })
})
