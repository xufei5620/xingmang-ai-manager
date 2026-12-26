import { describe, expect, it } from 'vitest'
import { describeCrash, needsClassicConfirmation, startCrashProgress, type CrashProgress, type CrashSituation } from './crash-state'

const release: CrashSituation = { failedAgain: false, canReturnToClassic: false, runningTasks: 2, hasSupportQr: true }
const trial: CrashSituation = { ...release, canReturnToClassic: true }

function labels(situation: CrashSituation, progress: CrashProgress = startCrashProgress(situation)): string[] {
  return describeCrash(situation, progress).actions.map(({ label, variant }) => (variant === 'primary' ? `[${label}]` : label))
}

describe('crash page', () => {
  it('starts with reloading, and keeps support one step away', () => {
    expect(labels(release)).toEqual(['[重新加载]', '联系客服'])
    expect(describeCrash(release, startCrashProgress(release))).toMatchObject({ title: '界面加载失败', detail: '正在进行的任务不受影响', showSupportQr: false })
  })

  it('puts the support code on the page the second time, because the usual support window cannot open', () => {
    const again = { ...release, failedAgain: true }
    expect(describeCrash(again, startCrashProgress(again))).toMatchObject({ title: '界面仍无法加载', showSupportQr: true })
    expect(labels(again)).toEqual(['[导出诊断报告]', '重新加载'])
  })

  it('offers the classic interface in trial builds only, and first once reloading has not helped', () => {
    expect(labels(release).join()).not.toContain('经典')
    expect(labels({ ...release, failedAgain: true }).join()).not.toContain('经典')
    expect(labels(trial)).toEqual(['[重新加载]', '切回经典界面', '联系客服'])
    expect(labels({ ...trial, failedAgain: true })).toEqual(['[切回经典界面]', '重新加载', '联系客服'])
  })

  it('only claims that tasks go on when it knows there are some', () => {
    for (const runningTasks of [undefined, 0]) {
      expect(describeCrash({ ...release, runningTasks }, { stage: 'start' }).detail).toBeUndefined()
    }
  })

  it('asks before a restart stops tasks, also when it cannot tell how many there are', () => {
    expect(needsClassicConfirmation(trial)).toBe(true)
    expect(needsClassicConfirmation({ ...trial, runningTasks: undefined })).toBe(true)
    expect(needsClassicConfirmation({ ...trial, runningTasks: 0 })).toBe(false)
    expect(describeCrash(trial, { stage: 'confirm-classic' }).detail).toBe('需要重新启动，2 个正在进行的任务将停止')
    expect(describeCrash({ ...trial, runningTasks: undefined }, { stage: 'confirm-classic' }).detail).toBe('需要重新启动，正在进行的任务将停止')
  })

  it('says where the report really went', () => {
    const saved = describeCrash(release, { stage: 'support', reportFolder: '桌面' })
    expect(saved.detail).toBe('诊断报告已保存到“桌面”文件夹，扫码后发送给客服')
    expect(saved.actions[0]).toMatchObject({ id: 'open-folder', variant: 'primary' })
  })

  it('still lets the report be exported when there is no support code to show', () => {
    const withoutCode = { ...release, failedAgain: true, hasSupportQr: false }
    expect(describeCrash(withoutCode, startCrashProgress(withoutCode)).showSupportQr).toBe(false)
    expect(labels(withoutCode)).toEqual(['[重新加载]', '导出诊断报告'])
  })

  it('puts a failed step where the customer is already looking', () => {
    for (const stage of ['start', 'support', 'confirm-classic'] as const) {
      expect(describeCrash(trial, { stage, problem: '切换失败，请重试' }).detail).toBe('切换失败，请重试')
    }
  })
})
