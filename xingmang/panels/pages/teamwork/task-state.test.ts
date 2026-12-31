import { describe, expect, it } from 'vitest'
import { teamworkProviders, teamworkSamples, undoAll } from '../../fixtures/teamwork'
import { countReturns, describeConsent, describeProgress, describeTask, describeUndone, findPrimaryTask, groupByStage, hasFileResult, listReviewers, planUndo } from './task-state'
import type { TeamworkTask } from './types'

function labels(tasks: ReadonlyArray<TeamworkTask>, reviewEnabled = true): ReadonlyArray<string> {
  const stages = groupByStage(tasks)
  return tasks.map((task) => describeTask(task, stages, reviewEnabled).label)
}

describe('teamwork task state', () => {
  it('groups tasks by stage and leaves skipped tasks and empty stages out', () => {
    const [first, second, third, last] = teamworkSamples.planned.tasks
    if (!first || !second || !third || !last) throw new Error('missing sample tasks')
    const stages = groupByStage([{ ...last, stage: 7 }, { ...first, status: 'skipped' }, second, third])
    expect(stages.map((stage) => stage.map(({ id }) => id))).toEqual([[second.id, third.id], [last.id]])
  })

  it('names every existing file that starting will change, and every new one the list does not show', () => {
    const { tasks } = teamworkSamples.planned
    const create = (location: string) => ({ location, change: 'create' as const })
    expect(describeConsent({ tasks })).toBeNull()
    expect(describeConsent({ tasks, consentedFiles: [create('订单汇总.xlsx'), create('经营周报.docx')] })).toBe('将新建以上 2 个文件')
    expect(describeConsent({ tasks, consentedFiles: [create('订单汇总.xlsx'), create('明细.xlsx')] })).toBe('将新建 订单汇总.xlsx、明细.xlsx')
    expect(describeConsent({ tasks, consentedFiles: [{ location: '旧账.xlsx', change: 'modify' }] })).toBe('将修改 旧账.xlsx')
    expect(describeConsent({ tasks: tasks.map((task) => ({ ...task, status: 'skipped' as const })), consentedFiles: [create('订单汇总.xlsx')] })).toBe('将新建 订单汇总.xlsx')
    expect(describeConsent({ tasks, consentedFiles: [create('订单汇总.xlsx'), { location: '旧账.xlsx' }] })).toBe('开始后将写入：订单汇总.xlsx、旧账.xlsx')
  })

  it('names the current step, the check, and the stage being waited for', () => {
    expect(labels(teamworkSamples.running.tasks)).toEqual(['按商品和日期汇总', '检查中', '匹配 12 款商品规格', '等待第 1 步'])
    expect(labels(teamworkSamples.returned.tasks)[2]).toBe('已退回，修改中')
    expect(labels(teamworkSamples.approving.tasks)[0]).toBe('待确认')
    expect(labels(teamworkSamples.questioned.tasks)[1]).toBe('待回答')
    const [task] = teamworkSamples.running.tasks
    expect(labels([{ ...task!, status: 'interrupted', phase: 'work' }, { ...task!, status: 'interrupted', phase: 'review' }])).toEqual(['连接中断', '检查未完成'])
  })

  it('never says a result passed the check when checking was turned off', () => {
    expect(labels(teamworkSamples.finished.tasks, false)).toEqual(['已完成', '已完成', '已完成', '已完成'])
  })

  it('requires an actual check before marking a completed node as passed', () => {
    const [task] = teamworkSamples.finished.tasks
    expect(labels([{ ...task, reviews: [] }])).not.toContain('检查通过')
    expect(labels([{ ...task, executionNotice: '未同意运行命令' }])).not.toContain('检查通过')
  })

  it('does not claim that work is going on while everything left waits for the customer', () => {
    expect(describeProgress(teamworkSamples.running)).toBe('3 项任务进行中')
    expect(describeProgress(teamworkSamples.assigning)).toBe('正在分配任务')
    expect(describeProgress(teamworkSamples.handingOver)).toBe('正在交接结果')
    expect(describeProgress(teamworkSamples.oversized)).toBeNull()
    expect(describeProgress(teamworkSamples.stopped)).toBeNull()
    expect(describeProgress(teamworkSamples.finished)).toBeNull()
  })

  it('uses the last task as the result when the named one was skipped', () => {
    const { webFinished } = teamworkSamples
    expect(findPrimaryTask(webFinished)?.id).toBe('page')
    expect(findPrimaryTask({ ...webFinished, tasks: webFinished.tasks.map((task) => task.id === 'page' ? { ...task, status: 'skipped' } : task) })?.id).toBe('test')
  })

  it('offers a file preview only for a completed file task or a recorded change', () => {
    const { finished } = teamworkSamples
    const [file] = finished.tasks
    expect(hasFileResult({ tasks: [file], changes: [] })).toBe(true)
    expect(hasFileResult({ tasks: [], changes: finished.changes })).toBe(true)
    const summary = { ...file, artifact: undefined, resultSummary: '仅有摘要' }
    expect(hasFileResult({ tasks: [summary, { ...file, status: 'skipped' }], changes: [] })).toBe(false)
    expect(hasFileResult({ tasks: [{ ...summary, resultText: '原稿' }], changes: [] })).toBe(false)
  })

  it('never offers the worker or a tool that is not installed as the checker', () => {
    const task = teamworkSamples.finished.tasks[0]
    if (!task) throw new Error('missing sample task')
    expect(listReviewers(task, teamworkProviders).map(({ id }) => id)).toEqual(['codex', 'claude', 'grok'])
  })

  it('leaves files the customer edited later unselected and keeps blocked ones apart', () => {
    const plan = planUndo(teamworkSamples.undoing.changes)
    expect(plan.blocked.map(({ name }) => name)).toEqual(['2026 年汇总.xlsx'])
    expect(plan.selectedIds).toEqual(['c1', 'c2', 'c3', 'c6', 'c7', 'c8'])
    expect(plan.available.map(({ id }) => id)).toContain('c4')
  })

  it('does not offer files that are already undone again', () => {
    expect(planUndo(teamworkSamples.undone.changes)).toEqual({ available: [], blocked: [], selectedIds: [] })
  })

  it('tells a partial undo from a full one', () => {
    expect(describeUndone(teamworkSamples.finished.changes)).toBeNull()
    expect(describeUndone(undoAll(teamworkSamples.finished, ['c1', 'c2']).changes)).toBe('已撤销 2 项修改')
    expect(describeUndone(teamworkSamples.undone.changes)).toBe('已撤销本次修改')
  })

  it('counts how many times work was sent back', () => {
    expect(countReturns(teamworkSamples.finished.tasks)).toBe(1)
    expect(countReturns(teamworkSamples.planned.tasks)).toBe(0)
  })
})
