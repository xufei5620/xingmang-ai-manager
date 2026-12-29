import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { commandRequest, teamworkSamples } from '../../fixtures/teamwork'
import { groupEntries } from './TeamworkLog'
import { TeamworkPage, type TeamworkPageProps } from './TeamworkPage'
import type { Teamwork } from './types'

function doNothing() {}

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
