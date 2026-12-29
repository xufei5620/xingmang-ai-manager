import { describe, expect, it } from 'vitest'
import { problemReportingBrief, problemReportingExplanation } from './problem-reporting-copy'

describe('problem reporting notice', () => {
  it('promises nothing in its one line that the full text does not say', () => {
    for (const kept of ['对话', '文件', '账号', 'API Key']) {
      expect(problemReportingBrief).toContain(kept)
      expect(problemReportingExplanation.split('不发送')[1]).toContain(kept)
    }
    // 只有一行的位置，长了在小窗口里会折行，往上压着页面。
    expect(Array.from(problemReportingBrief).length).toBeLessThanOrEqual(40)
  })
})
