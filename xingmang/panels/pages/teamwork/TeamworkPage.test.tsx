import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { commandRequest, teamworkSamples } from '../../fixtures/teamwork'
import * as controls from '../../ui/controls'
import { groupEntries } from './TeamworkLog'
import { TeamworkPage, type TeamworkPageProps } from './TeamworkPage'
import { TextFileResult } from './TextResult'
import type { Teamwork, TeamworkTask } from './types'

function doNothing() {}

function textDelivery(change: Partial<TeamworkTask> = {}): Teamwork {
  const draft: TeamworkTask = { id: 'draft', title: '起草', providerId: 'codex', stage: 1, steps: [], reviews: [], status: 'completed', resultSummary: '初稿已写好', resultText: '第一份草稿' }
  const final = { ...draft, id: 'final', title: '定稿', stage: 2, resultSummary: '已经定稿', resultText: '最终文案\n\n第二段', ...change }
  return {
    ...teamworkSamples.finished, primaryTaskId: 'final', tasks: [final, draft], changes: [], summary: ['文案已备好'],
    entries: [{ id: '1', kind: 'task-completed', taskId: 'draft' }, { id: '2', kind: 'task-completed', taskId: 'final' }],
  }
}

function render(teamwork: Teamwork, props: Partial<TeamworkPageProps> = {}): string {
  return renderToStaticMarkup(
    <TeamworkPage
      teamwork={teamwork}
      tab="graph"
      composer={<div data-testid="composer" />}
      back={{ label: '首页', onBack: doNothing }}
      onNewConversation={doNothing}
      onTabChange={doNothing}
      onSelectTask={doNothing}
      onOpenChange={doNothing}
      onResume={doNothing}
      onPlanAgain={doNothing}
      onChangeProvider={doNothing}
      onRemoveTask={doNothing}
      onReviewChange={doNothing}
      onStart={doNothing}
      onReviewAgain={doNothing}
      onOpenArtifact={doNothing}
      onOpenConversation={doNothing}
      onRespond={doNothing}
      onOpenFolder={doNothing}
      onSaveAsBot={doNothing}
      onUndo={doNothing}
      onRestore={doNothing}
      {...props}
    />,
  )
}

describe('teamwork page', () => {
  it('formats a read-only Markdown file like a chat message without loading images or running HTML', () => {
    const text = '# 周报\n\n| 进度 | 计划 |\n| --- | --- |\n| **完成** | 核对 |\n\n- [x] 整理\n\n[网址](https://example.invalid/)\n\n[本地](file:///report.md)\n\n![图片](https://example.invalid/photo.png)\n\n<script>hello()</script>'
    const onCopy = vi.fn()
    const html = render(teamworkSamples.finished, {
      tab: 'result',
      result: <TextFileResult preview={{ name: '周报.md', format: 'markdown', text }} onCopy={onCopy} />,
    })
    const panel = html.slice(html.indexOf('teamwork-panel-body result'))
    expect(html).toContain('打开文件夹')
    expect(panel).toContain('周报.md')
    expect(panel).toContain('<h1>周报</h1>')
    expect(panel).toContain('<table>')
    expect(panel).toContain('<strong>完成</strong>')
    expect(panel).toContain('disabled=""')
    expect(panel).toContain('href="https://example.invalid/"')
    expect(panel).toContain('来自 example.invalid，未加载')
    expect(panel).toContain('&lt;script&gt;hello()&lt;/script&gt;')
    expect(panel).not.toMatch(/<img|<script|contenteditable|file:\/\/|请在文件夹中打开/i)
    expect(onCopy).not.toHaveBeenCalled()
  })

  it('shows a plain text file literally with its original whitespace', () => {
    const text = '  **原文**\n\n\t[一](https://example.invalid/)\n<script>hello()</script>'
    const html = renderToStaticMarkup(<TextFileResult preview={{ name: '说明.txt', format: 'text', text }} onCopy={doNothing} />)
    expect(html).toContain('  **原文**\n\n\t[一](https://example.invalid/)\n&lt;script&gt;hello()&lt;/script&gt;')
    expect(html).not.toMatch(/<strong|<script|<a |<textarea/)
  })

  it('keeps unsaved results readable and offers to save them without announcing completion', () => {
    const teamwork = { ...textDelivery(), savePending: true }
    const props = { tab: 'result' as const, onRetrySave: doNothing, onCopyResult: doNothing }
    const html = render(teamwork, props)
    expect(html).toContain('重新保存')
    expect(html).toContain('磁盘空间')
    expect(html).toMatch(/退出.*丢失/)
    expect(html).toContain('最终文案\n\n第二段')
    expect(html).toContain('复制原文')
    expect(html).not.toMatch(/文案已备好|设为 Bot/)
  })

  it('leaves approvals and the composer available without promising a handoff during a failed save', () => {
    const pending = { ...teamworkSamples.running, requests: [commandRequest], savePending: true }
    const html = render(pending, { onRetrySave: doNothing })
    expect(html).toContain('允许一次')
    expect(html).toContain('data-testid="composer"')
    expect(html).toContain('保存后会继续分派尚未发出的任务')
    expect(html).toContain('3 项任务进行中')
    const waiting = render({ ...textDelivery(), phase: 'running', savePending: true }, { selectedTaskId: 'final' })
    expect(waiting).toContain('最终文案')
    expect(waiting).not.toMatch(/正在交接结果|正在分配任务|由其他 AI 检查/)
    const interrupted = render({ ...teamworkSamples.interrupted, requests: [], savePending: true }, { selectedTaskId: 'prices' })
    expect(interrupted).not.toContain('更换 AI')
  })

  it('does not resume stopped work or restart planning while a save is pending', () => {
    const stopped = render({ ...teamworkSamples.stopped, savePending: true }, { onRetrySave: doNothing })
    expect(stopped).toContain('已停止')
    expect(stopped).toContain('重新保存')
    expect(stopped).not.toMatch(/继续分派|继续<\/button>/)
    for (const sample of [teamworkSamples.planned, teamworkSamples.planFailed]) {
      const html = render({ ...sample, savePending: true }, { onRetrySave: doNothing })
      expect(html).toMatch(/<fieldset[^>]*disabled=""/)
      expect(html).toContain('重新保存')
      expect(html).not.toContain('继续分派')
    }
  })

  it('opens the completed step text while other steps are still running and copies it verbatim', () => {
    const resultText = '  第一行\n\n  <img src=x onerror=alert(1)>\n| 时间 | 项目 |\n| --- | --- |\n| 周一 | 写作 |\n'
    const copy = vi.fn()
    const buttons = vi.spyOn(controls, 'Button')
    try {
      const html = render({ ...textDelivery({ resultText }), phase: 'running' }, { selectedTaskId: 'final', onCopyResult: copy })
      expect(html).toContain('  第一行\n\n  &lt;img src=x onerror=alert(1)&gt;')
      expect(html).not.toContain('<img src=x')
      expect(html).toContain('aria-label="表格"')
      expect(html).toContain('周一')
      expect(html).not.toContain('第一份草稿')
      const copyButton = buttons.mock.calls.find(([props]) => props['aria-label'] === '复制原文')?.[0]
      expect(copy).not.toHaveBeenCalled()
      if (!copyButton?.onClick) throw new Error('missing copy action')
      Reflect.apply(copyButton.onClick, undefined, [])
      expect(copy).toHaveBeenCalledExactlyOnceWith(resultText)
    } finally {
      buttons.mockRestore()
    }
  })

  it('shows the primary text once in the result panel without asking for a file preview', () => {
    const html = render(textDelivery(), { tab: 'result', result: <div>文件预览</div>, onCopyResult: doNothing })
    const panel = html.slice(html.indexOf('teamwork-panel-body result'))
    expect(panel).toContain('最终文案\n\n第二段')
    expect(panel).toContain('复制原文')
    expect(html.match(/最终文案/g)).toHaveLength(1)
    expect(html).not.toMatch(/第一份草稿|文件预览|已保存到|请在文件夹中打开/)
  })

  it('opens a text delivery by default, respects a chosen tab and avoids repeating identical short answers', () => {
    const text = '这是最终答复'
    const teamwork = { ...textDelivery({ resultText: text, resultSummary: text }), summary: [text, '另一个提示'] }
    const html = render(teamwork, { tab: undefined })
    expect(html).toContain('teamwork-panel-body result')
    expect(html.match(/这是最终答复/g)).toHaveLength(1)
    expect(html).toContain('另一个提示')
    expect(render(teamwork, { tab: 'graph' })).toContain('teamwork-graph')
    expect(render(teamworkSamples.finished, { tab: undefined })).toContain('teamwork-graph')
  })

  it.each(['checking', 'needs-decision', 'interrupted'] as const)('shows the current text before acceptance during a %s review', (status) => {
    const teamwork = textDelivery({ status, phase: 'review' })
    const html = render({ ...teamwork, phase: 'running', entries: [] }, { selectedTaskId: 'final', onCopyResult: doNothing })
    expect(html).toContain('最终文案\n\n第二段')
    expect(html).toContain('复制原文')
    expect(html).toContain('完成后可查看')
  })

  it.each(['skipped', 'reworking', 'needs-decision', 'interrupted'] as const)('hides stale text from a %s work step', (status) => {
    const teamwork = textDelivery({ status, phase: 'work' })
    const html = render({ ...teamwork, phase: 'running', entries: [] }, { selectedTaskId: 'final', onCopyResult: doNothing })
    expect(html).not.toMatch(/最终文案|复制原文/)
  })

  it('keeps a long answer and the truncation notice intact without opening links or images', () => {
    const body = '长文'.repeat(1400) + '\n[原文](https://example.invalid)\n![图](https://example.invalid/pic)\n内容过长，已截断'
    const panel = render(textDelivery({ resultText: body }), { tab: 'result' }).split('teamwork-panel-body result').at(-1)
    expect(panel).toContain(body)
    expect(panel).not.toMatch(/<a\b|<img\b/)
  })

  it('resolves a missing or skipped primary by stage and respects a chosen primary', () => {
    const result = (teamwork: Teamwork) => render(teamwork, { tab: 'result' }).split('teamwork-panel-body result').at(-1)
    expect(result({ ...textDelivery(), primaryTaskId: 'missing' })).toContain('最终文案')
    expect(result({ ...textDelivery(), primaryTaskId: 'draft' })).toContain('第一份草稿')
    expect(result(textDelivery({ status: 'skipped' }))).toContain('第一份草稿')
  })

  it('does not announce a saved file when a lone writer returned only a summary', () => {
    const teamwork = textDelivery({ resultText: undefined, resultSummary: '只有摘要' })
    const single = { ...teamwork, tasks: teamwork.tasks.slice(0, 1) }
    const html = render(single, { tab: undefined, onCopyResult: doNothing })
    expect(html).toContain('只有摘要')
    expect(html).not.toMatch(/已保存到|请在文件夹中打开|复制原文|查看写手原稿/)
    expect(html).toContain('teamwork-panel-body result')
    expect(html.split('teamwork-panel-body result')[1]).toContain('未收到定稿正文')
  })

  it.each([undefined, ' \n '])('keeps an earlier draft in its own step when the final body is %j', (resultText) => {
    const teamwork = textDelivery({ resultText })
    const props = { result: <div>文件预览</div>, onCopyResult: doNothing }
    for (const tab of [undefined, 'result', 'graph'] as const) {
      const html = render(teamwork, { ...props, tab })
      expect(html).toContain('未收到定稿正文')
      expect(html).not.toMatch(/第一份草稿|复制原文|文件预览|已保存到|请在文件夹中打开/)
      if (tab !== 'graph') expect(html.split('teamwork-panel-body result')[1]).toContain('未收到定稿正文')
    }
    const draft = render(teamwork, { ...props, selectedTaskId: 'draft' })
    expect(draft).toContain('第一份草稿')
    expect(draft).toContain('复制原文')
  })

  it('keeps a repeated draft out of the final summary without hiding unrelated notices', () => {
    const teamwork = { ...textDelivery({ resultText: undefined }), summary: ['第一份草稿', '另有说明'] }
    const html = render(teamwork, { tab: 'result' })
    expect(html).not.toContain('第一份草稿')
    expect(html).toContain('另有说明')
  })

  it.each([
    { executionNotice: '您未同意运行命令，已跳过这一步。', reviews: [{ id: '1', providerId: 'claude', verdict: 'failed', summary: '有检查命令未获同意，未能完整检查。' }] },
    { executionNotice: '未同意修改「另存.md」。', reviews: [] },
  ] as const)('offers the original separately from the verified outcome after $executionNotice', ({ executionNotice, reviews }) => {
    const teamwork = textDelivery({ executionNotice, reviews })
    for (const view of [{ tab: undefined }, { tab: 'result' as const }, { selectedTaskId: 'final' }]) {
      const html = render(teamwork, { onCopyResult: doNothing, ...view })
      const panel = html.slice(html.indexOf('teamwork-panel-body'))
      expect(panel).toContain(executionNotice)
      expect(panel).toContain('查看写手原稿')
      if (reviews.length) expect(panel).toContain('未能完整检查')
      expect(html).not.toMatch(/最终文案|第一份草稿|复制原文|全部通过|已保存到/)
    }
  })

  it('shows only the verified notice when no writer text was saved', () => {
    const teamwork = textDelivery({ executionNotice: '未同意运行命令', resultText: undefined })
    const html = render(teamwork, { tab: 'result', onCopyResult: doNothing })
    expect(html.split('teamwork-panel-body result')[1]).toContain('未同意运行命令')
    expect(html).not.toMatch(/查看写手原稿|复制原文|第一份草稿/)
  })

  it('puts verified execution ahead of a contradictory text and preserves legacy and file results', () => {
    const props = { result: <div>文件预览</div>, onCopyResult: doNothing }
    const denied = textDelivery({ executionNotice: '未同意运行命令', resultText: '命令已执行' })
    for (const view of [{ tab: 'result' as const }, { selectedTaskId: 'final' }]) {
      const html = render(denied, { ...props, ...view })
      expect(html.slice(html.indexOf('teamwork-panel-body'))).toContain('未同意运行命令')
      expect(html).not.toMatch(/命令已执行|复制原文/)
    }
    const file = textDelivery({ artifact: { name: '成稿.md', icon: 'file-text', exists: true } })
    const old = textDelivery()
    const blank = textDelivery({ resultText: undefined })
    const mixed = { ...blank, tasks: [...blank.tasks, { ...file.tasks[0], id: 'attachment', resultText: undefined }] }
    for (const teamwork of [file, mixed, { ...old, tasks: old.tasks.map((task) => ({ ...task, resultText: undefined })) }]) {
      const html = render(teamwork, { ...props, tab: 'result' })
      expect(html).toContain('文件预览')
      expect(html).not.toMatch(/最终文案|第一份草稿|复制原文/)
    }
  })

  it('shows only the plan before the customer starts, and always the composer', () => {
    const html = render(teamworkSamples.planned)
    expect(html).toContain('任务清单')
    expect(html).toContain('第 1 步，同时进行')
    expect(html).toContain('data-testid="composer"')
    expect(html).not.toContain('teamwork-graph')
  })

  it('names every file that starting agrees to, and says what still asks', () => {
    const html = render(teamworkSamples.consenting)
    expect(html).toContain('将修改 2026 年汇总.xlsx，并新建以上 4 个文件')
    expect(html).toContain('写入其他文件、删除文件和运行命令前，仍需您确认')
    expect(render(teamworkSamples.planned)).not.toContain('teamwork-plan-consent')
  })

  it.each(['accept-edits', 'auto', 'full-access'] as const)('does not promise approval for other writes in %s mode', (permissionMode) => {
    const html = render({ ...teamworkSamples.consenting, permissionMode })
    expect(html).toContain('将修改 2026 年汇总.xlsx，并新建以上 4 个文件')
    expect(html).toContain('<p>删除文件和运行命令前，仍需您确认</p>')
    expect(html).not.toContain('写入其他文件')
  })

  it('cannot start while something is missing, and says what', () => {
    const html = render({ ...teamworkSamples.planned, startBlockedReason: '请为“核对同行价格”选择 AI' })
    expect(html).toContain('请为“核对同行价格”选择 AI')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>开始<\/button>/)
  })

  it('does not promise a check when only one AI can be used', () => {
    const html = render({ ...teamworkSamples.planned, reviewAvailable: false })
    expect(html).toContain('仅一个 AI 可用，无法互相检查')
    expect(html).not.toContain('role="switch"')
  })

  it('offers to plan again only when planning failed', () => {
    expect(render(teamworkSamples.planFailed)).toContain('重新生成')
    expect(render(teamworkSamples.planning)).not.toContain('重新生成')
  })

  it('names the failed AI, gives the reason and only warns of a possible charge when flagged', () => {
    const failed = { ...teamworkSamples.planFailed, startBlockedReason: '网络已断开，请检查网络。' }
    const html = render(failed)
    expect(html).toContain('DeepSeek 未能生成任务清单')
    expect(html).toContain('网络已断开，请检查网络。')
    expect(html).toContain('用 DeepSeek 重新生成')
    expect(html).not.toContain('可能已扣费')
    expect(render({ ...failed, planMayHaveCharged: false })).not.toContain('可能已扣费')
    expect(render({ ...failed, planMayHaveCharged: true })).toContain('可能已扣费')
    expect(render({ ...failed, phase: 'planning', planMayHaveCharged: true })).not.toContain('可能已扣费')
  })

  it('does not silently pick another AI when the failed one is unavailable', () => {
    const failed = { ...teamworkSamples.planFailed, coordinatorId: 'antigravity', startBlockedReason: '这个模型用不了。' }
    const html = render(failed)
    expect(html).toContain('Antigravity 未能生成任务清单')
    expect(html).toContain('选择 AI')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>重新生成<\/button>/)
    expect(render({ ...failed, providers: [] })).toContain('当前没有可用的 AI')
  })

  it('requires a choice after a refusal even if the catalog still says the coordinator is ready', () => {
    const html = render({ ...teamworkSamples.planFailed, coordinatorRejected: true })
    expect(html).toContain('选择 AI')
    expect(html).not.toContain('用 DeepSeek 重新生成')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>重新生成<\/button>/)
  })

  it('shows exactly the choices it was given for a request', () => {
    const html = render(teamworkSamples.interrupted)
    expect(html).toContain('由 DeepSeek 继续')
    expect(html).not.toContain('>重试<')
    const denyOnly = render({ ...teamworkSamples.approving, requests: [{ ...commandRequest, actions: commandRequest.actions.filter(({ id }) => id === 'deny') }] })
    expect(denyOnly).toContain('拒绝')
    expect(denyOnly).not.toContain('允许一次')
  })

  it('escapes file names and commands instead of rendering them', () => {
    const html = render({ ...teamworkSamples.approving, requests: [{ ...commandRequest, command: '<img src=x onerror=alert(1)>' }] })
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<img src=x')
  })

  it('keeps the result closed until everything is done', () => {
    expect(render(teamworkSamples.running)).toContain('title="完成后可查看"')
    expect(render(teamworkSamples.finished)).not.toContain('title="完成后可查看"')
  })

  it('offers undo after stopping without resuming or claiming completion', () => {
    const { stopped, running, finished } = teamworkSamples
    const html = render({ ...stopped, changes: finished.changes })
    expect(html).toContain('已停止')
    expect(html).toContain('继续</button>')
    expect(html).toContain('撤销本次修改</button>')
    expect(html).toContain('title="完成后可查看"')
    expect(html).not.toContain('已保存到')
    expect(html).not.toContain('设为 Bot')
    expect(render({ ...stopped, changes: [] })).not.toContain('撤销本次修改</button>')
    expect(render({ ...running, changes: finished.changes })).not.toContain('撤销本次修改</button>')
    expect(render({ ...stopped, changes: finished.changes }, { onUndo: undefined })).not.toContain('撤销本次修改</button>')
  })

  it.each(['stopped', 'finished'] as const)('keeps remaining changes reachable after a partial undo on a %s team', (sample) => {
    const { finished, undone } = teamworkSamples
    const team = teamworkSamples[sample]
    const partial = render({ ...team, changes: [undone.changes[0], finished.changes[1]] })
    expect(partial).toContain('已撤销 1 项修改')
    expect(partial).toContain('恢复</button>')
    expect(partial).toContain('撤销本次修改</button>')
    expect(partial).not.toContain('设为 Bot')
    const all = render({ ...team, changes: undone.changes })
    expect(all).toContain('恢复</button>')
    expect(all).not.toContain('撤销本次修改</button>')
    expect(render({ ...team, changes: [] })).not.toContain('撤销本次修改</button>')
  })

  it('also shows the command warning inside the result tab without changing the delivered text', () => {
    const output = render({ ...textDelivery(), hasUntrackedCommandChanges: true }, { tab: 'result' })
    const result = output.split('teamwork-panel-body result')[1]
    expect(result).toContain('这几处由命令改动，撤销不了')
    expect(result).toContain('最终文案')
    expect(output).not.toContain('撤销本次修改</button>')
  })

  it.each(['stopped', 'finished'] as const)('names the command changes that cannot be undone on a %s team and offers only usable actions', (sample) => {
    const { finished, undone } = teamworkSamples
    const team = teamworkSamples[sample]
    const blocked = { ...finished.changes[2], name: '报表/命令修改.csv', blockedByCommand: true, blockedReason: '这条命令改的文件撤销不了' }
    const only = render({ ...team, changes: [blocked] })
    expect(only).toContain('这几处由命令改动，撤销不了')
    expect(only).toContain('报表/命令修改.csv')
    expect(only).not.toContain('撤销本次修改</button>')
    const mixed = render({ ...team, changes: [blocked, finished.changes[0]] })
    expect(mixed).toContain('这几处由命令改动，撤销不了')
    expect(mixed).toContain('撤销本次修改</button>')
    const partial = render({ ...team, changes: [blocked, undone.changes[0]], restoreCount: 1 })
    expect(partial).toContain('这几处由命令改动，撤销不了')
    expect(partial).toContain('已撤销 1 项修改')
    expect(partial).toContain('恢复</button>')
    expect(partial).not.toContain('撤销本次修改</button>')
  })

  it('explains an unavailable undo even without a file list and does not blame a command for other blocks', () => {
    const { finished } = teamworkSamples
    const summary = render({ ...finished, changes: [], hasUntrackedCommandChanges: true })
    expect(summary).toContain('这几处由命令改动，撤销不了')
    expect(summary).not.toContain('撤销本次修改</button>')
    const other = render({ ...finished, changes: [{ ...finished.changes[0], blockedReason: '原文件备份已过期' }] })
    expect(other).toContain('原文件备份已过期')
    expect(other).not.toMatch(/由命令改动|撤销本次修改<\/button>/)
  })

  it('does not say every check passed when one task was never checked', () => {
    const { finished } = teamworkSamples
    expect(render(finished)).toContain('4 项检查全部通过')
    const html = render({ ...finished, tasks: finished.tasks.map((task) => task.id === 'orders' ? { ...task, reviews: [] } : task) })
    expect(html).toContain('3 项检查通过，1 项未检查')
    expect(html).not.toContain('全部通过')
  })

  it('offers a folder action in the result tab when a picture is unavailable', () => {
    const html = render(teamworkSamples.finished, { tab: 'result' })
    expect(html).toContain('请在文件夹中打开')
    expect(html).toMatch(/<button[^>]*>打开文件夹<\/button>/)
    expect(html).not.toContain('此文件暂不支持预览')
  })

  it('does not count a denied check as passed or repeat a conflicting model answer', () => {
    const { finished } = teamworkSamples
    const tasks = finished.tasks.map((task) => task.id === 'orders'
      ? { ...task, resultSummary: '尚未完成', executionNotice: '已修改 style.css。未同意运行命令。' }
      : task)
    const html = render({ ...finished, tasks })
    expect(html).toContain('已修改 style.css')
    expect(html).not.toContain('尚未完成')
    expect(html).not.toContain('全部通过')
    expect(html).toContain('3 项检查通过')
  })

  it('offers to restore instead of undo after an undo', () => {
    const html = render(teamworkSamples.undone)
    expect(html).toContain('恢复')
    expect(html).not.toContain('撤销本次修改</button>')
  })

  it('keeps failure details visible without making older changes restorable or hiding save as bot', () => {
    const { finished, undone } = teamworkSamples
    const team = { ...finished, changes: [undone.changes[0], finished.changes[1]], undoFailures: [
      { id: 'a', name: '甲/材料.txt', reason: '文件正在使用中' },
      { id: 'b', name: '乙/材料.txt', reason: '没有权限' },
    ] }
    const html = render(team, { onRestore: undefined })
    expect(html).toContain('甲/材料.txt')
    expect(html).toContain('文件正在使用中')
    expect(html).toContain('乙/材料.txt')
    expect(html).toContain('没有权限')
    expect(html).not.toContain('teamwork-undone')
    expect(html).not.toContain('恢复</button>')
    expect(html).toContain('设为 Bot')
    expect(html).toContain('撤销本次修改</button>')
    expect(render({ ...team, changes: undone.changes, restoreCount: 1 })).toContain('已撤销 1 项修改')
  })

  it('never shows the text of a secret answer', () => {
    const html = render({ ...teamworkSamples.answered, entries: [{ id: 'secret', kind: 'question-answered', skipped: false, answers: [{ question: '平台密码', answer: 'hunter2', secret: true }] }] })
    expect(html).toContain('已填写')
    expect(html).not.toContain('hunter2')
  })

  it('puts consecutive coordinator entries under one avatar', () => {
    expect(groupEntries(teamworkSamples.noted.entries).map(({ kind }) => kind)).toEqual(['customer', 'coordinator'])
    expect(groupEntries(teamworkSamples.finished.entries)).toHaveLength(1)
  })
})
