import { describe, expect, it } from 'vitest'
import { allowedDraft, mailBot, newsBot, newsFewBot, newsLateBot, newsSetupBot, salesAskingBot, salesDoneBot, salesDraft, salesFailedBot, salesNewFilesBot, salesNoBalanceBot, salesPausedBot, salesRunningBot, salesSkippedBot, salesStoppedBot, salesTooLongBot, tidyBot, tidyPlan } from '../../fixtures/bots'
import { addTopic, changeFrequency, countTidyFiles, describeFrequency, formatRunTime, formatTime, groupTidyFiles, limits, normalizeSiteAddress, resolveHeaderActions, resolveNotice, resolvePose, resolveSteps, resolveTag, resolveTone, resolveTrialReadiness, shiftTime, summarizeFiles } from './bot-state'

describe('bot status', () => {
  it('shows a bird that matches what the bot is doing', () => {
    expect(resolvePose(resolveTone(salesRunningBot))).toBe('fly')
    expect(resolvePose(resolveTone(salesAskingBot))).toBe('hold')
    expect(resolvePose(resolveTone(salesDoneBot))).toBe('rest')
    expect(resolveTone(salesNoBalanceBot)).toBe('failed')
    expect(resolveTone(salesTooLongBot)).toBe('waiting')
    expect(mailBot.tone).toBe('waiting')
  })

  it('names what the customer has to do only when it is known', () => {
    expect(resolveTag(salesAskingBot)).toBe('待回答')
    expect(resolveTag(tidyBot)).toBe('待确认')
    expect(resolveTag(salesNewFilesBot)).toBe('待确认')
    expect(resolveTag(salesFailedBot)).toBeNull()
    expect(resolveTag(salesRunningBot)).toBeNull()
  })

  it('never offers another run while something is running or waiting', () => {
    for (const bot of [salesRunningBot, salesAskingBot, tidyBot, salesNewFilesBot, salesTooLongBot]) expect(resolveHeaderActions(bot)).toEqual({ run: false, pause: true, resume: false })
    for (const bot of [salesNoBalanceBot, salesFailedBot, newsSetupBot]) expect(resolveHeaderActions(bot)).toEqual({ run: false, pause: false, resume: false })
    for (const bot of [salesDoneBot, salesStoppedBot, newsFewBot]) expect(resolveHeaderActions(bot)).toEqual({ run: true, pause: true, resume: false })
    expect(resolveHeaderActions(salesPausedBot)).toEqual({ run: false, pause: false, resume: true })
  })
})

describe('notices', () => {
  it('keeps the subscription reason visible without a recharge button', () => {
    const notice = resolveNotice({ ...salesNoBalanceBot, stopReason: 'subscription-limit', stopDetail: '订阅额度暂不可用，请检查订阅或调整扣费顺序' })
    expect(notice).toMatchObject({ title: '订阅额度暂不可用，已暂停', actions: ['continue'] })
    expect(notice?.detail).toContain('请检查订阅或调整扣费顺序')
    expect(notice?.actions).not.toContain('recharge')
  })

  it('suggests changing the model first while keeping completed work', () => {
    expect(resolveNotice({ ...salesFailedBot, stopReason: 'ai-unavailable' })).toMatchObject({
      title: '这个模型暂时用不了，换一个模型试试', detail: expect.stringContaining('已完成的结果保留'), actions: ['change-ai', 'continue'],
    })
  })

  it('says why the bot stopped and what can be done', () => {
    expect(resolveNotice(salesNoBalanceBot)).toMatchObject({ title: '余额不足，已暂停', actions: ['recharge', 'continue'] })
    expect(resolveNotice(salesTooLongBot)).toMatchObject({ detail: '已核对 5 张表中的 3 张，已完成的结果保留。', actions: ['continue', 'stop'] })
    expect(resolveNotice(salesFailedBot)).toMatchObject({ title: '“读取市集销售表”连续 3 次未完成，已暂停', actions: ['continue', 'change-ai'] })
    expect(resolveNotice(salesNewFilesBot)).toMatchObject({ detail: '批发_12月.xlsx、退货登记.xlsx', actions: ['allow-files', 'ignore-files'] })
    expect(resolveNotice(salesSkippedBot)).toMatchObject({ title: '上次任务仍在运行，本次已跳过', actions: ['stop'] })
  })

  it('warns that continuing after an unknown result may charge again', () => {
    const notice = resolveNotice({ ...salesFailedBot, stopReason: 'result-unknown', stopDetail: null })
    expect(notice?.detail).toContain('可能已经扣费')
    expect(notice?.primary).toBe(false)
  })

  it('stays quiet when nothing is wrong', () => {
    for (const bot of [salesDoneBot, salesAskingBot, salesStoppedBot, newsBot, newsLateBot]) expect(resolveNotice(bot)).toBeNull()
  })
})

describe('schedule', () => {
  it('moves the time in half hours and wraps around midnight', () => {
    expect(shiftTime('08:00', -30)).toBe('07:30')
    expect(shiftTime('23:45', 30)).toBe('00:15')
    expect(shiftTime('00:00', -30)).toBe('23:30')
    expect(formatTime('08:00')).toBe('8:00')
    expect(formatTime('21:30')).toBe('21:30')
  })

  it('keeps the chosen weekday when the same frequency is picked again', () => {
    const weekly = { frequency: 'weekly', weekday: 4, time: '09:00' } as const
    expect(changeFrequency(weekly, 'weekly')).toBe(weekly)
    expect(describeFrequency(weekly)).toBe('每周四')
    expect(describeFrequency(changeFrequency(weekly, 'monthly'))).toBe('每月 1 日')
    expect(changeFrequency(weekly, 'daily')).toEqual({ frequency: 'daily', time: '09:00' })
  })

  it('writes when a run happened relative to today', () => {
    const now = new Date('2026-12-24T00:10:00')
    const run = { runId: '1', companionId: '1', outcome: 'completed', scheduledFor: null, summary: '' } as const
    expect(formatRunTime({ ...run, startedAt: '2026-12-24T00:05:00' }, now)).toBe('0:05')
    expect(formatRunTime({ ...run, startedAt: '2026-12-23T23:50:00' }, now)).toBe('昨天 23:50')
    expect(formatRunTime({ ...run, startedAt: '2026-12-22T23:50:00' }, now)).toBe('12 月 22 日')
    expect(formatRunTime({ ...run, startedAt: null }, now)).toBe('')
  })
})

describe('tidy plan', () => {
  it('counts what will move and what stays', () => {
    expect(countTidyFiles(tidyPlan)).toEqual({ files: 40, folders: 5, left: 2 })
  })

  it('treats a file whose folder is gone as not moving', () => {
    const plan = { ...tidyPlan, folders: tidyPlan.folders.slice(1) }
    expect(countTidyFiles(plan)).toEqual({ files: 34, folders: 4, left: 8 })
    expect(groupTidyFiles(plan).at(-1)?.files).toHaveLength(8)
  })
})

describe('new bot', () => {
  it('says exactly what will be sent before the trial can start', () => {
    expect(resolveTrialReadiness(salesDraft)).toEqual({ ready: false, hint: '请先授权文件夹' })
    expect(resolveTrialReadiness(allowedDraft)).toEqual({ ready: true, hint: '将向 DeepSeek 发送 3 个文件' })
    expect(resolveTrialReadiness({ ...allowedDraft, files: allowedDraft.files.map((file) => ({ ...file, selected: false })) })).toEqual({ ready: false, hint: '请选择文件' })
    expect(resolveTrialReadiness({ ...allowedDraft, webAllowed: true })).toEqual({ ready: false, hint: '请添加网站' })
    expect(resolveTrialReadiness({ ...allowedDraft, ai: 'gemini' }).ready).toBe(false)
    expect(summarizeFiles(allowedDraft.files)).toBe('3 个，96 KB')
  })

  it('marks the finished and current steps', () => {
    expect(resolveSteps({ steps: ['a', 'b', 'c'], completedSteps: 1, currentLabel: 'b' }).map(({ state }) => state)).toEqual(['done', 'current', 'waiting'])
  })

  it('accepts only things that look like a web address', () => {
    expect(normalizeSiteAddress(' https://example.com/clay ')).toBe('example.com/clay')
    for (const value of ['', 'example', 'file:///c:/a', 'user@example.com', 'a b.com']) expect(normalizeSiteAddress(value)).toBeNull()
  })

  it('ignores repeated, empty and excess topics', () => {
    const topics = ['陶艺']
    expect(addTopic(topics, ' 陶艺 ')).toBe(topics)
    expect(addTopic(topics, ' ')).toBe(topics)
    expect(addTopic(topics, '茶')).toEqual(['陶艺', '茶'])
    const full = Array.from({ length: limits.maxTopics }, (_, index) => String(index))
    expect(addTopic(full, '茶')).toBe(full)
  })
})
