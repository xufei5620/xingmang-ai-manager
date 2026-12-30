import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createSampleActions, emptyOverview, everythingAvailable, sampleNow, sampleOverview, waitingAnswerOverview } from '../../fixtures/automations'
import { nextRunAt } from '../../../../electron/automations/schedule'
import { AutomationsPage } from './AutomationsPage'
import { AiInstallItem } from './TaskEditor'
import type { AutomationsPageProps } from './types'

function doNothing() {}

function render(change: Partial<AutomationsPageProps> = {}): string {
  return renderToStaticMarkup(
    <AutomationsPage
      overview={sampleOverview}
      now={sampleNow}
      available={everythingAvailable}
      actions={createSampleActions(() => sampleOverview, doNothing)}
      unfinished={null}
      onUnfinishedChange={doNothing}
      onReload={doNothing}
      onOpenConversation={doNothing}
      onNotify={doNothing}
      {...change}
    />,
  )
}

describe('automations page', () => {
  it('offers installation inside the AI menu before typing, only for a missing tool and a reachable tools page', () => {
    const missing = { providerId: 'codex', displayName: 'Codex', available: false, unavailableReason: '当前对话工具尚未安装或缺少运行文件，请先完成安装。' }
    const menu = renderToStaticMarkup(<AiInstallItem options={[missing]} busy={false} onOpenAgents={doNothing} />)
    expect(menu).toContain('role="menuitem"')
    expect(menu).toContain('去安装')
    expect(renderToStaticMarkup(<AiInstallItem options={[missing]} busy onOpenAgents={doNothing} />)).toContain('aria-disabled="true"')
    expect(renderToStaticMarkup(<AiInstallItem options={[missing]} busy={false} />)).toBe('')
    for (const options of [[], sampleOverview.aiOptions, [{ ...missing, unavailableReason: '网络中断' }]]) {
      expect(renderToStaticMarkup(<AiInstallItem options={options} busy={false} onOpenAgents={doNothing} />)).toBe('')
    }
  })

  it('does not show a past or just reached slot as upcoming while waiting for the scheduler', () => {
    const now = new Date(2027, 0, 31, 20)
    const schedule = { frequency: 'monthly', day: 31, time: '20:00' } as const
    const task = { ...sampleOverview.tasks[0], schedule }
    for (const date of [now, new Date(2026, 11, 31, 20)]) {
      const html = render({ now, overview: { ...emptyOverview, tasks: [{ ...task, nextRunAt: date.toISOString() }] } })
      expect(html).not.toContain('下次计划')
      expect(html).toContain('下次时间待确认')
    }
    const next = nextRunAt(schedule, '2026-12-31 20:00', now)
    const refreshed = render({ now, overview: { ...emptyOverview, tasks: [{ ...task, nextRunAt: next }] } })
    expect(refreshed).toContain('下次计划 2 月 28 日 20:00')
  })

  it('does not promise a future run after an unsaved, disabled or separately paused task times out in a trial', () => {
    const task = { ...sampleOverview.tasks[0], enabled: false, nextRunAt: null, attentionRunId: null }
    const trial = {
      ...sampleOverview.runs[0], taskId: task.taskId, trigger: 'trial', status: 'unconfirmed', pauseReason: 'ran-too-long', resume: null,
    } as const
    const paused = { ...task, enabled: true, pause: { id: 'p', reason: 'failed-repeatedly' } } as const
    for (const tasks of [[], [task], [paused]]) {
      const html = render({ overview: { ...sampleOverview, tasks, runs: [{ ...trial, taskId: tasks.length ? task.taskId : null }] } })
      expect(html).toContain('试运行结果未确认')
      expect(html).not.toContain('计划照常执行')
      expect(html.includes('已暂停')).toBe(tasks[0] === paused)
      expect(html.includes('继续计划')).toBe(tasks[0] === paused)
    }
  })

  it('separates continuing the schedule from retrying a run with no known result', () => {
    const task = { ...sampleOverview.tasks[0], enabled: true, attentionRunId: 'r', pause: { id: 'p', reason: 'ran-too-long' } } as const
    const run = { ...sampleOverview.runs[0], taskId: task.taskId, runId: 'r', title: task.title, status: 'unconfirmed', pauseReason: 'ran-too-long', resume: null } as const
    const html = render({ overview: { ...sampleOverview, tasks: [task], runs: [run] } })
    expect(html).toContain('继续计划')
    expect(html).toContain('>已暂停</button>')
    expect(html).toContain('结果未确认，运行满 1 小时，已暂停')
    expect(html).toContain(`aria-label="查看 ${task.title}"`)
    expect(html).not.toContain(`aria-label="继续 ${task.title}"`)
    expect(html).not.toContain(`aria-label="重试 ${task.title}"`)
    const waiting = { ...run, status: 'awaiting-answer', pauseReason: null } as const
    expect(render({ overview: { ...sampleOverview, tasks: [task], runs: [waiting] } })).not.toContain('继续计划')
    const missing = render({ overview: { ...sampleOverview, tasks: [task], runs: [{ ...run, conversationId: null }] } })
    expect(missing).toContain('>已暂停</span>')
    expect(missing).not.toContain('>已暂停</button>')
  })

  it('shows the model reason on the paused task and its run without suggesting a change for a network failure', () => {
    const task = { ...sampleOverview.tasks[0], enabled: true, attentionRunId: 'r', pause: { id: 'p', reason: 'failed-repeatedly' } } as const
    const run = {
      ...sampleOverview.runs[0], taskId: task.taskId, runId: 'r', trigger: 'schedule', status: 'paused',
      failureReason: 'model-unavailable', pauseReason: 'failed-repeatedly', resume: 'continue',
    } as const
    const overview = { ...sampleOverview, tasks: [task], runs: [run] }
    const html = render({ overview })
    expect(html.split('</article>')[0]).toContain('>这个模型暂时用不了，换一个模型试试<')
    expect(html).toContain('>连续 3 次未完成，已暂停。这个模型暂时用不了，换一个模型试试<')
    expect(html).toContain('继续计划')
    const network = render({ overview: { ...overview, runs: [{ ...run, failureReason: 'network' }] } })
    expect(network).toContain('连续 3 次未完成，已暂停')
    expect(network).not.toContain('换一个模型')
  })

  it('shows the next run only for the active schedule alongside a paused one', () => {
    const task = sampleOverview.tasks[0]
    const html = render({ overview: { ...emptyOverview, tasks: [
      { ...task, nextRunAt: new Date(2026, 11, 24, 8, 5).toISOString() },
      { ...task, taskId: 'paused', nextRunAt: null, pause: { id: 'p', reason: 'ran-too-long' } },
    ] } })
    expect(html).toContain('下次计划 12 月 24 日 8:05')
    expect(html).toContain('继续计划')
    expect(html).not.toContain('下次时间待确认')
  })

  it('shows the next local date and time from the scheduler, including the year when it changes', () => {
    const task = sampleOverview.tasks[0]
    const html = render({ overview: { ...emptyOverview, tasks: [
      { ...task, nextRunAt: new Date(2026, 11, 24, 8, 5).toISOString() },
      { ...task, taskId: 'jan', nextRunAt: new Date(2027, 0, 1, 0, 30).toISOString() },
      { ...task, taskId: 'off', enabled: false, nextRunAt: null },
    ] } })
    expect(html).toContain('下次计划 12 月 24 日 8:05')
    expect(html).toContain('下次计划 2027 年 1 月 1 日 0:30')
    expect(html).toContain('已停用')
    expect(html).not.toContain('1970')
  })

  it('makes the new task text in the empty state a button', () => {
    const empty = render({ overview: emptyOverview }).split('class="automations-empty"')[1]?.split('</div>')[0]
    expect(empty).toMatch(/<button [^>]*>新建任务<\/button>/)
  })

  it('lists tasks, recommendations and runs', () => {
    const html = render()
    for (const text of ['昨日订单检查', '每日单词', '执行记录', '2 笔订单待退款', '运行满 1 小时，已暂停']) expect(html).toContain(text)
    expect(html).toContain('aria-label="拒绝 每周壁纸"')
    expect(html).not.toContain('>确认<')
  })

  it('offers no way to allow a deletion, and says which file it is about', () => {
    const [waiting, ...rest] = sampleOverview.runs
    const html = render({ overview: { ...sampleOverview, runs: [{ ...waiting, pendingChange: { action: 'delete', fileName: '旧壁纸.png', fileCount: 1 }, declineOnly: true }, ...rest] } })
    expect(html).toContain('只能拒绝：删除 旧壁纸.png')
    expect(html).toContain('aria-label="拒绝 每周壁纸"')
    expect(html).not.toContain('允许')
  })

  it('keeps a separate stop on the active task card even when its schedule is off', () => {
    const [task, other] = sampleOverview.tasks
    const run = { ...sampleOverview.runs[0], taskId: task.taskId, title: task.title, status: 'running' } as const
    for (const enabled of [true, false]) {
      const overview = { ...sampleOverview, tasks: [{ ...task, enabled }, other], runs: [run] }
      const html = render({ overview })
      expect(html).toContain(`aria-label="停止本次 ${task.title}"`)
      expect(html).not.toContain(`aria-label="停止本次 ${other.title}"`)
      expect(html.match(/>停止本次<\/button>/g)).toHaveLength(2)
    }
    expect(render()).not.toContain('停止本次')
  })

  it('marks the task that is waiting for an answer', () => {
    expect(render()).not.toContain('automations-attention')
    expect(render({ overview: waitingAnswerOverview })).toContain('automations-attention')
  })

  it('still allows stopping this run after it pauses to ask a question', () => {
    const html = render({ overview: waitingAnswerOverview })
    expect(html).toContain('aria-label="停止本次 每日销售报表"')
    expect(html).toContain('aria-label="回答 每日销售报表"')
  })

  it.each(['insufficient-balance', 'network'] as const)('keeps view and retry without a second charge warning for a confirmed unbilled %s failure', failureReason => {
    const failed = {
      ...sampleOverview.runs[0], title: '日报', status: 'failed', resume: 'retry', requestCount: 1, failureReason, mayHaveCharged: false,
    } as const
    const html = render({ overview: { ...emptyOverview, runs: [failed] } })
    expect(html).toContain('aria-label="查看 日报"')
    expect(html).toContain('aria-label="重试 日报"')
    expect(html).not.toContain('重试可能再次扣费')
  })

  it('warns before sending again but not before the first send or just viewing', () => {
    const failed = { ...sampleOverview.runs[0], title: '日报', status: 'failed', failureReason: 'network', resume: 'retry' } as const
    const retry = render({ overview: { ...emptyOverview, runs: [failed] } })
    expect(retry).toContain('重试可能再次扣费')
    expect(retry).toContain('aria-label="查看 日报"')
    expect(retry).toContain('aria-label="重试 日报"')
    const unsent = render({ overview: { ...emptyOverview, runs: [{ ...failed, requestCount: 0, conversationId: null }] } })
    expect(unsent).toContain('aria-label="重试 日报"')
    expect(unsent).not.toContain('aria-label="查看 日报"')
    expect(unsent).not.toContain('重试可能再次扣费')
    const viewOnly = render({ overview: { ...emptyOverview, runs: [{ ...failed, resume: null }] } })
    expect(viewOnly).toContain('aria-label="查看 日报"')
    expect(viewOnly).not.toContain('重试可能再次扣费')
  })

  it('explains an unfinished update and offers to continue even when the task had not sent yet', () => {
    const stopped = { ...sampleOverview.runs[0], status: 'stopped', failureReason: 'app-restarted', summary: '', resume: 'continue' } as const
    const interrupted = { ...stopped, title: '日报', updateInterrupted: true } as const
    const queued = { ...interrupted, runId: 'queued', title: '周报', requestCount: 0, conversationId: null, resume: 'retry' } as const
    const html = render({ overview: { ...sampleOverview, runs: [interrupted, queued] } })
    expect(html).toContain('软件更新没装完，这个任务先停了')
    expect(html).toContain('aria-label="查看 日报"')
    expect(html).toContain('aria-label="继续 日报"')
    expect(html.match(/重试可能再次扣费/g)).toHaveLength(1)
    expect(html).toContain('aria-label="继续 周报"')
    expect(html).not.toContain('aria-label="重试 周报"')
    expect(html).not.toContain('aria-label="查看 周报"')
    const ordinary = render({ overview: { ...sampleOverview, runs: [stopped] } })
    expect(ordinary).toContain('已停止')
    expect(ordinary).not.toContain('软件更新没装完')
  })

  it('leaves out categories and the whole section when nothing in them works yet', () => {
    const html = render({ available: new Set() })
    expect(html).not.toContain('>生活<')
    expect(html).not.toContain('每日资讯')
    expect(html).toContain('文件整理')
  })

  it('separates still reading, could not read, and nothing there', () => {
    expect(render({ overview: null })).toContain('正在读取')
    const failed = render({ overview: null, loadError: { text: '自动任务暂时无法读取', damaged: false } })
    expect(failed).toContain('自动任务暂时无法读取')
    expect(failed).toContain('重新读取')
    expect(failed).not.toContain('重新开始')
    expect(render({ overview: emptyOverview })).toContain('暂无自动任务')
    expect(render({ overview: emptyOverview })).not.toContain('执行记录')
  })

  it('says what is lost before it offers to start over with a damaged file', () => {
    const html = render({ overview: null, loadError: { text: '自动任务读取失败，原有内容未修改。', damaged: true } })
    expect(html).toContain('系统账号')
    expect(html).toContain('文件损坏')
    expect(html).toContain('之前的自动任务和执行记录会看不到')
    expect(html).toContain('重新开始')
    expect(html).not.toContain('重新读取')
  })

  it('points out each folder that needs a new choice without hiding the other tasks', () => {
    const [first, second] = sampleOverview.tasks
    const folder = { folderId: 'lost', displayName: '订单' }
    const html = render({ overview: { ...sampleOverview, tasks: [{ ...first, folder, folderUnavailable: true }, second] } })
    expect(html.match(/请重新选择文件夹/g)).toHaveLength(1)
    expect(html).toContain(second.title)
    expect(html).not.toContain('重新开始')
  })

  it('offers neither to start over nor to read again what a newer version wrote, only the update', () => {
    const loadError = { text: '由新版本保存，请更新星芒 AI。', damaged: false, newer: true }
    const html = render({ overview: null, loadError, onOpenUpdates: doNothing })
    expect(html).toContain('由新版本保存，请更新星芒 AI。')
    expect(html).toContain('前往更新')
    for (const text of ['重新开始', '重新读取', '损坏']) expect(html).not.toContain(text)
    // 设置里的「版本更新」没开放时，不放点了没反应的按钮。
    expect(render({ overview: null, loadError })).not.toContain('前往更新')
  })
})
