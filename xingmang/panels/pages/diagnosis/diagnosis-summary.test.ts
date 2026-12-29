import { describe, expect, it } from 'vitest'
import { diagnosisIssues } from '../../fixtures/help'
import { describeDiagnosis, describeFixes, runningPercent } from './diagnosis-summary'

describe('describeDiagnosis', () => {
  it('names the item being checked and how far it got', () => {
    expect(describeDiagnosis({ status: 'running', completed: 9, total: 17, currentName: 'Git' }, 0)).toEqual({ title: '正在检测 Git', detail: '9 / 17' })
  })

  it('never says no problems after an unfinished check', () => {
    expect(describeDiagnosis({ status: 'idle' }, 0).title).toBe('尚未检测')
    expect(describeDiagnosis({ status: 'stopped', completed: 4, total: 17 }, 0)).toEqual({ title: '检测已停止', detail: '已检测 4 / 17 项' })
    expect(describeDiagnosis({ status: 'failed' }, 0).title).toBe('检测未完成')
  })

  it('counts what is left after a finished check', () => {
    expect(describeDiagnosis({ status: 'done', total: 17, finishedLabel: '刚刚' }, 2)).toEqual({ title: '2 项需要处理', detail: '共检测 17 项，刚刚' })
    expect(describeDiagnosis({ status: 'done', total: 17, finishedLabel: '刚刚' }, 0).title).toBe('未发现问题')
  })
})

describe('runningPercent', () => {
  it('stays between 0 and 100 even with odd numbers from the host', () => {
    expect(runningPercent(0, 0)).toBe(0)
    expect(runningPercent(1, 4)).toBe(25)
    expect(runningPercent(9, 4)).toBe(100)
  })
})

describe('describeFixes', () => {
  const none = new Set<string>()
  const [first] = diagnosisIssues
  if (!first) throw new Error('missing fixture')

  it('claims everything is fixed only when nothing is left', () => {
    expect(describeFixes(diagnosisIssues, diagnosisIssues, none)).toBe('已全部修复')
    expect(describeFixes([first], [first], none)).toBe('已全部修复')
    expect(describeFixes(diagnosisIssues, [first], none)).toBe('已清除当前用户失效的代理设置')
    expect(describeFixes([...diagnosisIssues, { ...first, id: 'manual', fixable: false }], diagnosisIssues, none)).toBe('已修复 2 项')
  })

  it('counts the ones that failed', () => {
    expect(describeFixes(diagnosisIssues, diagnosisIssues, new Set(['key']))).toBe('已修复 1 项，1 项没能修复')
    expect(describeFixes(diagnosisIssues, diagnosisIssues, new Set(['key', 'proxy']))).toBe('2 项没能修复')
    expect(describeFixes(diagnosisIssues, [first], new Set(['proxy']))).toBeNull()
  })
})
