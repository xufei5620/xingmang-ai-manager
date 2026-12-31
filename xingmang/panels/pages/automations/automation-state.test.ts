import { describe, expect, it } from 'vitest'
import type { AutomationRunStatus, AutomationRunView } from '../../../core/automation-contract'
import { sampleNow, sampleOverview, skippedOverview } from '../../fixtures/automations'
import {
  changeFrequency,
  createBlankDraft,
  describeMoment,
  describeRun,
  describeRunNote,
  describeSchedule,
  describeStop,
  describeTrial,
  describeWaiting,
  draftFromTask,
  draftFromTemplate,
  findDraftProblem,
  isUnderway,
  keepUnfinished,
  latestTrial,
  resolveAiLogo,
  resolveTaskLook,
  runActions,
  shiftDay,
  shiftTime,
  visibleTemplates,
} from './automation-state'
import { automationTemplates } from './templates'

const base = sampleOverview.runs.find(({ status }) => status === 'completed') as AutomationRunView

function run(status: AutomationRunStatus, change: Partial<AutomationRunView> = {}): AutomationRunView {
  return { ...base, status, ...change }
}

describe('automation schedule wording', () => {
  it('writes every frequency the way customers read it', () => {
    expect(describeSchedule({ frequency: 'daily', time: '08:30' })).toBe('每天 8:30')
    expect(describeSchedule({ frequency: 'workdays', time: '00:00' })).toBe('工作日 0:00')
    expect(describeSchedule({ frequency: 'weekly', weekday: 7, time: '21:00' })).toBe('每周日 21:00')
    expect(describeSchedule({ frequency: 'monthly', day: 31, time: '20:00' })).toBe('每月 31 日 20:00')
  })

  it('keeps the time when the frequency changes and the weekday when it does not', () => {
    expect(changeFrequency({ frequency: 'daily', time: '08:30' }, 'weekly')).toEqual({ frequency: 'weekly', weekday: 1, time: '08:30' })
    expect(changeFrequency({ frequency: 'weekly', weekday: 5, time: '08:30' }, 'weekly')).toEqual({ frequency: 'weekly', weekday: 5, time: '08:30' })
    expect(changeFrequency({ frequency: 'weekly', weekday: 5, time: '08:30' }, 'daily')).toEqual({ frequency: 'daily', time: '08:30' })
  })

  it('steps time across midnight and days across the month', () => {
    expect(shiftTime('23:45', 30)).toBe('00:15')
    expect(shiftTime('00:00', -30)).toBe('23:30')
    expect(shiftDay(31, 1)).toBe(1)
    expect(shiftDay(1, -1)).toBe(31)
  })

  it('names today and yesterday, then only the date', () => {
    expect(describeMoment(new Date(2026, 11, 23, 9, 5).toISOString(), sampleNow)).toBe('今天 9:05')
    expect(describeMoment(new Date(2026, 11, 22, 23, 59).toISOString(), sampleNow)).toBe('昨天 23:59')
    expect(describeMoment(new Date(2026, 11, 18, 9, 0).toISOString(), sampleNow)).toBe('12 月 18 日')
    expect(describeMoment(new Date(2025, 11, 31, 9, 0).toISOString(), new Date(2026, 0, 2))).toBe('2025 年 12 月 31 日')
    expect(describeMoment('not a date', sampleNow)).toBe('')
  })
})

describe('automation run actions', () => {
  it.each([
    ['chat-allowance-limit', '对话密钥额度不足'],
    ['subscription-limit', '订阅额度暂不可用'],
  ] as const)('names %s and keeps the action chosen by the main process', (failureReason, label) => {
    const interrupted = run('failed', { failureReason, resume: 'continue' })
    expect(describeRun(interrupted).label).toBe(label)
    expect(runActions(interrupted)).toEqual(['view', 'continue'])
  })

  it('suggests changing the model and keeps the normal continue action after progress', () => {
    const interrupted = run('failed', { failureReason: 'model-unavailable', resume: 'continue' })
    expect(describeRun(interrupted).label).toBe('这个模型暂时用不了，换一个模型试试')
    expect(runActions(interrupted)).toEqual(['view', 'continue'])
    expect(describeRun(run('failed', { failureReason: 'insufficient-balance' })).label).toBe('余额不足')
  })

  it('explains how to free the Codex conversation and keeps the normal continue action', () => {
    const blocked = run('failed', { failureReason: 'conversation-in-use', resume: 'continue' })
    expect(describeRun(blocked).label).toContain('完全退出 Codex')
    expect(runActions(blocked)).toEqual(['view', 'continue'])
  })

  it('never offers to allow a request from the list, only to decline it or look at it', () => {
    expect(runActions(run('awaiting-confirmation', { pendingRequestId: 'r' }))).toEqual(['decline', 'review'])
    expect(runActions(run('awaiting-confirmation', { pendingRequestId: null }))).toEqual(['review'])
  })

  it('names the file that waits, and puts first that it can only be declined', () => {
    const waiting = (change: Partial<AutomationRunView>) => describeRun(run('awaiting-confirmation', { pendingRequestId: 'r', ...change }))
    expect(waiting({}).detail).toBeUndefined()
    expect(waiting({ pendingChange: { action: 'modify', fileName: '日报.txt', fileCount: 1 } })).toMatchObject({ label: '待确认', detail: '待确认：修改 日报.txt' })
    expect(waiting({ pendingChange: { action: 'several', fileName: '日报.txt', fileCount: 3 } }).detail).toBe('待确认：改动 日报.txt 等 3 个文件')
    expect(waiting({ pendingChange: { action: 'delete', fileName: '旧的.txt', fileCount: 1 }, declineOnly: true }).detail).toBe('只能拒绝：删除 旧的.txt')
    expect(waiting({ pendingChange: { action: 'move', fileName: '旧的.txt', fileCount: 2 }, declineOnly: true }).detail).toBe('只能拒绝：移动 旧的.txt 等 2 个文件')
    expect(waiting({ declineOnly: true }).detail).toBe('只能拒绝')
  })

  it('includes file reads as well as writes for Codex on Windows', () => {
    expect(describeWaiting('windows', 'codex')).toBe('在 Windows 上，读取文件、修改文件、运行命令前会先询问，无人确认时会停下等待。')
  })

  it.each(['windows', 'macos', 'linux'] as const)('warns about unattended writes and commands on %s', (platform) => {
    for (const providerId of ['claude', 'dsh', 'codex']) {
      if (platform === 'windows' && providerId === 'codex') continue
      const warning = describeWaiting(platform, providerId)
      expect(warning).toContain('修改文件、运行命令前会先询问，无人确认时会停下等待')
      expect(warning).not.toMatch(/Windows|读取文件/)
    }
  })

  it('waits for a platform and a chosen AI before showing the warning', () => {
    expect(describeWaiting('windows', '')).toBeNull()
    expect(describeWaiting('macos', '')).toBeNull()
    expect(describeWaiting(undefined, 'codex')).toBeNull()
  })

  it('never offers to run again when the result is unknown', () => {
    expect(runActions(run('unconfirmed'))).toEqual(['view'])
    const paused = run('unconfirmed', { pauseReason: 'failed-repeatedly' })
    expect(describeRun(paused).label).toContain('结果未确认')
    expect(describeRun(paused).label).toContain('已暂停')
    expect(runActions(paused)).toEqual(['view'])
  })

  it.each(['failed', 'paused', 'stopped'] as const)('keeps the conversation alongside only the permitted resume action for a %s run', (status) => {
    expect(runActions(run(status, { resume: 'continue' }))).toEqual(['view', 'continue'])
    expect(runActions(run(status, { resume: 'retry' }))).toEqual(['view', 'retry'])
    expect(runActions(run(status, { resume: null }))).toEqual(['view'])
    expect(runActions(run(status, { resume: 'retry', conversationId: null }))).toEqual(['retry'])
    expect(runActions(run(status, { resume: null, conversationId: null }))).toEqual([])
  })

  it('keeps the update interruption wording without granting permission to send', () => {
    const stopped = run('stopped', { updateInterrupted: true })
    expect(runActions({ ...stopped, resume: 'retry' })).toEqual(['view', 'continue'])
    expect(runActions({ ...stopped, resume: null })).toEqual(['view'])
    expect(runActions({ ...stopped, resume: 'retry', conversationId: null, requestCount: 0 })).toEqual(['continue'])
  })

  it('does not show queued and skipped runs as if they had run', () => {
    expect(describeRun(run('queued')).label).toBe('等待执行')
    expect(runActions(run('queued', { conversationId: null }))).toEqual(['stop'])
    expect(describeRun(run('skipped', { skipReason: 'still-running' })).label).toBe('未运行，上次仍在进行')
    expect(runActions(run('skipped'))).toEqual([])
  })

  it('says what the previous run was waiting for only while it is still known', () => {
    const skipped = skippedOverview.runs.find(({ status }) => status === 'skipped') as AutomationRunView
    expect(describeRun(skipped, run('awaiting-answer')).label).toBe('未运行，上次待回答')
    expect(describeRun(skipped).label).toBe('未运行，上次待处理')
  })

  it('tracks the accepted trial through late snapshots without mistaking an unconfirmed stop for success', () => {
    const trial = run('running', { trigger: 'trial', requestCount: 1 })
    const stopped = { ...trial, status: 'unconfirmed' as const }
    const other = { ...trial, runId: 'other' }
    expect(latestTrial(trial, [other])).toBe(trial)
    expect(latestTrial(trial, [other, stopped])).toBe(stopped)
    expect(latestTrial(stopped, [trial])).toBe(stopped)
    expect(describeTrial(stopped).label).toContain('结果未确认')
    const resumed = { ...trial, requestCount: 2 }
    expect(latestTrial(stopped, [resumed])).toBe(resumed)
    expect(latestTrial(resumed, [stopped])).toBe(resumed)
  })

  it('accepts a confirmed unsent trial even after a duplicate click saw the provisional send', () => {
    const sending = run('running', { trigger: 'trial', requestCount: 1 })
    const failed = run('failed', { trigger: 'trial', failureReason: 'network', requestCount: 0, mayHaveCharged: false, resume: 'retry' })
    expect(latestTrial(sending, [failed])).toBe(failed)
    expect(isUnderway(failed)).toBe(false)
  })

  it('keeps a newer trial receipt when an older entry has fewer sends', () => {
    const sending = run('running', { trigger: 'trial', requestCount: 1 })
    const unsent = run('failed', { trigger: 'trial', requestCount: 0, mayHaveCharged: false })
    const stopped = { ...sending, status: 'stopped' as const }
    const resumed = { ...sending, requestCount: 2 }
    expect(latestTrial(sending, [{ ...unsent, runId: 'other' }])).toBe(sending)
    expect(latestTrial(sending, [{ ...unsent, status: 'queued' }])).toBe(sending)
    expect(latestTrial(stopped, [unsent])).toBe(stopped)
    expect(latestTrial(resumed, [{ ...unsent, requestCount: 1 }])).toBe(resumed)
  })

  it('keeps a trial summary or reason in the editor without duplicating the outcome', () => {
    expect(describeTrial(run('completed', { summary: '订单已整理' })).label).toBe('试运行已完成，订单已整理')
    expect(describeTrial(run('completed', { summary: '' })).label).toBe('试运行已完成')
    expect(describeTrial(run('failed', { failureReason: 'network' })).label).toBe('试运行未完成，网络中断')
    expect(describeTrial(run('stopped')).label).toBe('试运行已停止')
    expect(describeTrial(run('paused', { trigger: 'trial', pauseReason: 'ran-too-long' })).label).toBe('试运行已停止')
  })

  it('tells the customer which folder was used and that every extra send is counted', () => {
    expect(describeRunNote(run('completed'))).toBe('')
    expect(describeRunNote(run('completed', { folderName: '店铺资料', requestCount: 2 }))).toBe('店铺资料，已发送 2 次')
  })
})

describe('stopping a run', () => {
  it('says stopped only when the main process has confirmed it', () => {
    expect(describeStop(run('stopped'))).toBe('已停止')
    expect(describeStop(run('unconfirmed'))).toBe('结果未确认，请查看对话')
    expect(describeStop(run('completed', { summary: '共 41 单' }))).toBe('已完成')
  })
})

describe('the new task that was left unfinished', () => {
  const blank = createBlankDraft(sampleOverview)
  const template = draftFromTemplate(automationTemplates[0]!, sampleOverview)
  const kept = { ...blank, content: '每天整理订单' }

  it('keeps the selected folder with its label even before typing, until explicitly removed', () => {
    const folder = { folderId: 'shop', displayName: '店铺资料' }
    const draft = { ...blank, folderId: folder.folderId }
    const selected = { draft, folder, opened: blank, restored: false }
    expect(keepUnfinished(null, selected)).toEqual({ ...draft, folder })
    const typed = { ...kept, folderId: folder.folderId }
    const unfinished = keepUnfinished(null, { ...selected, draft: typed })
    expect(unfinished).toEqual({ ...typed, folder })
    expect(keepUnfinished(unfinished, { draft: kept, opened: typed, restored: true })).toEqual(kept)
    expect(keepUnfinished(unfinished, { draft: blank, opened: typed, restored: true })).toBeNull()
  })

  it('is not touched by a recommended task that was only looked at', () => {
    expect(keepUnfinished(kept, { draft: template, opened: template, restored: false })).toBe(kept)
    expect(keepUnfinished(kept, { draft: { ...template, folderId: 'folder' }, opened: template, restored: false })).toBe(kept)
    expect(keepUnfinished(kept, { draft: { ...template, title: '', content: ' ' }, opened: template, restored: false })).toBe(kept)
  })

  it('keeps the previous draft when only a folder was picked for a recommendation', () => {
    const handwritten = { ...kept, title: '订单', folderId: 'shop' }
    const original = { ...handwritten, folder: { folderId: 'shop', displayName: '店铺资料' } }
    const folder = { folderId: 'downloads', displayName: '下载' }
    const draft = { ...template, folderId: folder.folderId }
    const selection = { draft, folder, opened: template, restored: false }
    expect(keepUnfinished(kept, selection)).toBe(kept)
    expect(keepUnfinished(original, selection)).toBe(original)
    expect(keepUnfinished(null, selection)).toEqual({ ...draft, folder })
    const changed = { ...handwritten, folderId: folder.folderId }
    expect(keepUnfinished(original, { draft: changed, folder, opened: handwritten, restored: true })).toEqual({ ...changed, folder })
  })

  it('is replaced by a recommended task that was changed, also when only the time was', () => {
    const changed = { ...template, schedule: { frequency: 'daily', time: '06:30' } } as const
    expect(keepUnfinished(kept, { draft: { ...changed, folderId: 'folder' }, opened: template, restored: false })).toEqual(changed)
  })

  it('goes on with what was typed, keeps it when nothing was added, and is gone once it is emptied', () => {
    expect(keepUnfinished(null, { draft: kept, opened: blank, restored: false })).toEqual(kept)
    expect(keepUnfinished(null, { draft: blank, opened: blank, restored: false })).toBeNull()
    expect(keepUnfinished(kept, { draft: kept, opened: kept, restored: true })).toEqual(kept)
    expect(keepUnfinished(kept, { draft: blank, opened: kept, restored: true })).toBeNull()
  })
})

describe('automation drafts', () => {
  it('starts on the first AI that can be used and leaves it empty when none can', () => {
    const [first, ...rest] = sampleOverview.aiOptions
    expect(createBlankDraft(sampleOverview).providerId).toBe('deepseek')
    expect(createBlankDraft({ aiOptions: first ? [{ ...first, available: false }, ...rest] : [] }).providerId).toBe('codex')
    expect(createBlankDraft({ aiOptions: [] }).providerId).toBe('')
  })

  it('offers installation only for tools known to be missing, never for a failed lookup', () => {
    const draft = { ...createBlankDraft({ aiOptions: [] }), content: '每周检查' }
    const missing = ['DeepSeek', 'Codex', 'Claude Code'].map((displayName) => ({
      displayName, providerId: displayName.toLowerCase(), available: false,
      unavailableReason: '当前对话工具尚未安装或缺少运行文件，请先完成安装。',
    }))
    expect(findDraftProblem(draft, missing)).toEqual({ field: 'install', text: '请先安装 DeepSeek、Codex 或 Claude Code 中的一个' })
    expect(findDraftProblem(draft, [])?.text).not.toContain('安装')
    expect(findDraftProblem(draft, [{ ...missing[0], unavailableReason: '网络中断' }])?.text).not.toContain('安装')
    expect(findDraftProblem(draft, sampleOverview.aiOptions)).toEqual({ field: 'ai', text: '请选择 AI' })
  })

  it('names what is missing instead of swapping in another AI', () => {
    const draft = { ...createBlankDraft(sampleOverview), content: '整理订单' }
    expect(findDraftProblem(draft, sampleOverview.aiOptions)).toBeNull()
    expect(findDraftProblem({ ...draft, content: '  ' }, sampleOverview.aiOptions)).toMatchObject({ field: 'content' })
    expect(findDraftProblem({ ...draft, providerId: 'gone' }, sampleOverview.aiOptions)).toEqual({ field: 'ai', text: '请选择 AI' })
    expect(findDraftProblem({ ...draft, providerId: 'grok' }, sampleOverview.aiOptions)).toEqual({ field: 'ai', text: '未安装' })
  })

  it('offers installation for a missing or broken tool even when another one has no model', () => {
    const noModel = { providerId: 'codex', displayName: 'Codex', available: false, unavailableReason: '当前账号没有可供这个工具使用的模型。' }
    for (const [unavailableReason, expected] of [
      ['未安装', '未安装'],
      ['当前对话工具尚未安装或缺少运行文件，请先完成安装。', '未安装或缺少运行文件'],
      ['请在星芒里重新安装 DeepSeek。', '需要重新安装'],
    ] as const) {
      const aiOptions = [noModel, { providerId: 'dsh', displayName: 'DeepSeek', available: false, unavailableReason }]
      const draft = { ...createBlankDraft({ aiOptions }), content: '整理周报' }
      for (const providerId of [draft.providerId, 'codex']) {
        const problem = findDraftProblem({ ...draft, providerId }, aiOptions)
        expect(problem?.field).toBe('install')
        expect(problem?.text).toContain(`DeepSeek ${expected}`)
        expect(problem?.text).toContain('Codex 在当前账号下没有可用模型')
      }
    }
  })

  it('gives reasons without prescribing installation or a disabled choice for other failures', () => {
    const aiOptions = [
      { providerId: 'codex', displayName: 'Codex', available: false, unavailableReason: '网络中断' },
      { providerId: 'claude', displayName: 'Claude Code', available: false, unavailableReason: null },
    ]
    const draft = { ...createBlankDraft({ aiOptions }), content: '整理周报' }
    const problem = findDraftProblem(draft, aiOptions)
    expect(problem?.text).toContain('Codex 网络中断')
    expect(problem?.text).toContain('Claude Code 暂不可用')
    expect(problem?.text).not.toMatch(/安装|请选择 AI/)
    expect(problem?.field).toBe('tools')
    expect(findDraftProblem({ ...draft, content: ' ' }, aiOptions)?.field).toBe('content')
  })

  it('counts a run as underway until it has ended or been paused', () => {
    const statuses: AutomationRunStatus[] = ['queued', 'running', 'awaiting-answer', 'awaiting-confirmation', 'completed', 'stopped', 'failed', 'paused', 'unconfirmed', 'skipped']
    expect(statuses.filter((status) => isUnderway(run(status)))).toEqual(['queued', 'running', 'awaiting-answer', 'awaiting-confirmation'])
  })

  it('carries a task into its draft unchanged', () => {
    const [task] = sampleOverview.tasks
    expect(task && draftFromTask(task)).toMatchObject({ title: '昨日订单检查', folderId: null, schedule: { frequency: 'workdays', time: '08:30' } })
  })

  it('has a look for tasks without a picture and no logo for an unknown AI', () => {
    expect(resolveTaskLook({ title: '每日销售报表', content: '订单' }).icon).toBe('chart-column')
    expect(resolveTaskLook({ title: '早安', content: '说一句早安' }).icon).toBe('calendar-clock')
    expect(resolveAiLogo('constructor')).toBeNull()
    expect(resolveAiLogo('dsh')).toBe('deepseek')
  })
})

describe('recommended tasks', () => {
  it('hides the ones that need something that is not available yet', () => {
    const shown = visibleTemplates(automationTemplates, new Set()).map(({ id }) => id)
    expect(shown).toEqual(['week', 'stock', 'word', 'tidy', 'clean', 'night'])
    expect(visibleTemplates(automationTemplates, new Set(['web', 'image', 'calendar', 'shop', 'payment']))).toHaveLength(18)
  })
})
