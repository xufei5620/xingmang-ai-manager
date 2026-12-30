import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { codeProjects, codeScenarios, codeTasks, codeTools } from '../../fixtures/code'
import { CodePreview } from '../../fixtures/CodePreview'
import { allFeatures } from '../../fixtures/open-features'
import { ChangesPanel, type ChangesState } from './ChangesPanel'
import type { CodeFrameProps } from './CodeColumn'
import { describeProjectActivity } from './code-view'
import { RunningPage } from './RunningPage'
import { TasksPage } from './TasksPage'
import { ToolsPage } from './ToolsPage'
import type { CodeCapabilities, CodeConversationState, RunningWork } from './types'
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

function running(...works: ReadonlyArray<Partial<RunningWork>>): string {
  return renderToStaticMarkup(
    <RunningPage
      {...frame({})}
      works={works.map((work, index) => ({ id: `w${index}`, conversationId: `w${index}`, toolId: 'codex', title: '预约功能', projectName: '陶艺课预约', state: 'approval', ...work }))}
      onOpenWork={doNothing}
      onStop={doNothing}
      onContinue={doNothing}
      onDeny={doNothing}
    />,
  )
}

describe('the coding pages', () => {
  it('explains a disabled tool on its card', () => {
    const reason = '当前账号没有可用模型。'
    const html = renderToStaticMarkup(
      <ToolsPage
        {...frame({})}
        tools={codeTools.map(tool => tool.id === 'codex' ? { ...tool, installed: true, unavailable: true, unavailableReason: reason } : tool)}
        devices={[]} deviceId="" view="chat" moreToolIcons={[]} recents={[]}
        onProjectChange={doNothing} onAddFolder={doNothing} onDeviceChange={doNothing} onViewChange={doNothing}
        onOpenTool={doNothing} onOpenDesktopApp={doNothing} onOpenRecent={doNothing}
      />,
    )
    expect(html).toContain(reason)
    expect(html).toMatch(/<button[^>]*disabled[^>]*>暂不可用<\/button>/)
  })

  it('marks only the requested tool as busy while it is being installed', () => {
    const html = renderToStaticMarkup(
      <ToolsPage
        {...frame({})}
        installing="antigravity"
        devices={[]} deviceId="" view="chat" moreToolIcons={[]} recents={[]}
        onProjectChange={doNothing} onAddFolder={doNothing} onDeviceChange={doNothing} onViewChange={doNothing}
        onOpenTool={doNothing} onOpenDesktopApp={doNothing} onOpenRecent={doNothing}
      />,
    )
    const button = html.match(/<button[^>]*aria-label="正在安装 Antigravity"[^>]*>/)?.[0] ?? ''
    expect(button).toContain('disabled')
    expect(button).toContain('aria-busy="true"')
    expect(html.match(/<button[^>]*aria-label="打开 Codex"[^>]*>/)?.[0]).not.toContain('disabled')
  })

  it('shows pending task actions without disabling typing or assignment of another task', () => {
    const html = renderToStaticMarkup(
      <TasksPage
        {...frame({})}
        tasks={codeTasks}
        addingTask
        assigning={new Set(['reschedule'])}
        onAddTask={async () => false}
        onProjectChange={doNothing}
        onAddFolder={doNothing}
        onDoneChange={doNothing}
        onAssign={doNothing}
        onOpenTask={doNothing}
      />,
    )
    for (const label of ['添加中', '指派中']) {
      const button = html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0]
      expect(button).toContain('disabled')
      expect(button).toContain('aria-busy="true"')
    }
    expect(html).toContain('aria-label="指派中：支持修改预约时间"')
    expect(html).toContain('aria-label="指派：修正周末价格计算"')
    expect(html.match(/<input[^>]*aria-label="输入任务"[^>]*>/)?.[0]).not.toContain('disabled')
  })

  it('only lets a customer refuse from the running page, or look at what is asked', () => {
    const html = running({ approval: { requestId: 'r1', runsCommand: true } })
    expect(html).toContain('Codex 请求运行命令')
    for (const shown of ['拒绝', '查看']) expect(html, shown).toContain(shown)
    expect(html).not.toContain('允许')
    expect(running({ approval: { requestId: 'r1', runsCommand: false } })).toContain('Codex 等待确认')
  })

  it('offers to try again only when nothing had been done before it stopped', () => {
    const again = (work: Partial<RunningWork>) => [...running(work).matchAll(/继续|重试|查看对话/g)].map(([label]) => label)
    expect(again({ state: 'failed', hasProgress: false })).toEqual(['重试'])
    expect(again({ state: 'stopped', hasProgress: true })).toEqual(['继续'])
    expect(again({ state: 'failed' })).toEqual(['查看对话'])
    expect(again({ state: 'stopped' })).toEqual(['查看对话'])
  })

  it('names what keeps a project in the list, what waits for the customer first', () => {
    const activity = (...states: CodeConversationState[]) => describeProjectActivity({ conversations: states.map((state) => ({ id: state, toolId: 'codex', title: state, state })) as never })
    expect(activity('done', 'idle', 'failed')).toBeUndefined()
    expect(activity('done', 'running')).toBe('进行中')
    expect(activity('running', 'approval')).toBe('待处理')
    expect(activity('answer')).toBe('待处理')
  })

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
    expect(changes({ status: 'failed' })).toContain('改动读取失败')
    const message = '不能使用该文件夹，请选择其他文件夹。'
    const failed = changes({ status: 'failed', message })
    expect(failed).toContain(message)
    expect(failed).not.toContain('改动读取失败')
    expect(failed).toContain('重新读取')
    expect(changes({ status: 'ready', files: [] })).toContain('暂无改动')
    const files = [{ id: 'a', name: 'a.ts', added: 1, removed: 0, lines: [], notice: '文件过大，无法显示改动' }]
    expect(changes({ status: 'ready', files })).toContain('文件过大')
    expect(changes({ status: 'ready', files })).not.toContain('还原此处')
    expect(changes({ status: 'ready', files }, doNothing)).toContain('还原此处')
  })

  it.each([
    ['git-access', '访问权限', '所有者'],
    ['git-license', 'Xcode', '许可协议'],
    ['git-error', 'Git', '出错'],
  ] as const)('explains %s without mistaking it for a missing repository', (reason, first, second) => {
    const html = changes({ status: 'unsupported', reason })
    expect(html).toContain(first)
    expect(html).toContain(second)
    expect(html).toContain('重新读取')
    expect(html).not.toContain('未启用版本记录')
  })

  it.each([
    ['added', '新增', '新增了一个空文件'],
    ['deleted', '删除', '删除了一个空文件'],
    ['modified', '修改', '文件属性'],
  ] as const)('explains a file with no changed lines (%s)', (kind, label, message) => {
    const file = { id: 'a', name: 'a.txt', added: 0, removed: 0, kind, lines: [] }
    const html = changes({ status: 'ready', files: [file] })
    expect(html).toContain(`>${label}<`)
    expect(html).toContain(message)
    expect(html).not.toContain('暂无改动')
    const hidden = changes({ status: 'ready', files: [{ ...file, notice: '无法预览' }] })
    expect(hidden).toContain('无法预览')
    expect(hidden).not.toContain(message)
  })

  it('never calls a truncated preview an empty file', () => {
    const file = { id: 'a', name: 'a.txt', added: 1, removed: 0, kind: 'added', lines: [], truncated: true } as const
    const html = changes({ status: 'ready', files: [file] })
    expect(html).toContain('无法预览')
    expect(html).not.toContain('空文件')
    expect(html).not.toContain('前 0 行')
  })

  it('labels ordinary changes and separates only real hunks without counting the separator as a line', () => {
    const lines = [
      { number: 4, kind: 'removed', text: 'before' }, { number: 4, kind: 'added', text: 'after' },
      { number: 45, kind: 'context', text: 'surrounding', hunkStart: true }, { number: 46, kind: 'added', text: 'later' },
    ] as const
    const html = changes({ status: 'ready', files: [
      { id: 'a', name: 'a.txt', kind: 'modified', added: 2, removed: 1, lines, truncated: true },
      { id: 'b', name: 'b.txt', kind: 'added', added: 1, removed: 0, lines: [{ number: 1, kind: 'added', text: 'more' }] },
      { id: 'c', name: 'c.txt', kind: 'deleted', added: 0, removed: 1, lines: [{ number: 1, kind: 'removed', text: 'less' }] },
    ] })
    for (const label of ['修改', '新增', '删除']) expect(html).toContain(`>${label}<`)
    expect(html.match(/role="separator"/g)).toHaveLength(1)
    expect(html).toMatch(/before.*after.*下一处改动.*surrounding.*later/)
    expect(html).toContain('仅显示前 4 行')
  })

  it('marks a new file skipped by the preview budget without saying it is too large', () => {
    const file = { id: 'a', name: 'a.ts', added: 0, removed: 0, lines: [], previewLimited: true, notice: '新文件合计超过预览上限，本次未显示这个文件的改动' }
    const html = changes({ status: 'ready', files: [file, { id: 'b', name: 'b.ts', added: 10_240, removed: 0, lines: [] }] })
    expect(html).toContain('>未预览<')
    expect(html).toContain(file.notice)
    expect(html).not.toContain('过大')
    expect(html).toContain('+10240')
  })

  it('offers a refresh with a populated list, labels just the large entry and shows a missing-folder message', () => {
    const file = { id: 'a', name: 'a.ts', added: 1, removed: 0, lines: [] }
    const html = changes({ status: 'ready', files: [file, { ...file, id: 'b', name: 'b.ts', tooLarge: true, notice: '文件过大，无法显示改动' }] })
    expect(html).toContain('重新读取')
    expect(html.match(/>过大</g)).toHaveLength(1)
    expect(html).not.toContain('文件过大，无法显示改动')
    const moved = changes({ status: 'failed', message: '无法使用该文件夹，可能已被移动或删除。' })
    expect(moved).toContain('可能已被移动或删除')
    expect(moved).toContain('重新读取')
  })
})
