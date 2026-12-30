import { describe, expect, it } from 'vitest'
import { problemReportingBrief, problemReportingExplanation } from './problem-reporting-copy'

describe('problem reporting notice', () => {
  it('promises nothing in its one line that the full text does not say', () => {
    expect(problemReportingBrief).toContain('出错时自动发送错误报告')
    for (const copy of [problemReportingBrief, problemReportingExplanation]) {
      expect(copy).toContain('不含对话、文件、账号和 API Key')
    }
    expect(problemReportingExplanation).toContain('哪一步没成、日期和次数、星芒版本和系统')
    expect(problemReportingExplanation).toContain('每天的匿名使用统计也会带上问题编号和次数')
    // 只有一行的位置，长了在小窗口里会折行，往上压着页面。
    expect(Array.from(problemReportingBrief).length).toBeLessThanOrEqual(40)
  })
})
