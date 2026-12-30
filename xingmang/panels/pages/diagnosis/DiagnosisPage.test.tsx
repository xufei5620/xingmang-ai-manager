import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { diagnosisFixed, diagnosisHealthy, diagnosisIssues, diagnosisOptional } from '../../fixtures/help'
import { DiagnosisPage } from './DiagnosisPage'
import type { DiagnosisPageProps } from './types'

function doNothing() {}
function succeed() {
  return { ok: true } as const
}

function render(change: Partial<DiagnosisPageProps> = {}): string {
  return renderToStaticMarkup(
    <DiagnosisPage
      sessionRevision={1}
      run={{ status: 'done', total: 17, finishedLabel: '刚刚' }}
      issues={diagnosisIssues}
      fixed={[]}
      optional={diagnosisOptional}
      healthy={diagnosisHealthy}
      onStart={succeed}
      onStop={succeed}
      onFix={succeed}
      onUndo={succeed}
      onInstall={succeed}
      onNotify={doNothing}
      {...change}
    />,
  )
}

describe('DiagnosisPage', () => {
  it('does not announce a zero item count while the list of checks is still being prepared', () => {
    const html = render({ run: { status: 'running', completed: 0, total: 0, currentName: '' } })
    expect(html).not.toContain('0 / 0')
    expect(html).not.toContain('aria-valuemax="0"')
    expect(html).toContain('正在检测')
  })

  it('lets the customer fix one problem or all of them', () => {
    const html = render()
    expect(html).toContain('修复：另行设置的本机代理无法连接')
    expect(html).toContain('当前 Windows 用户')
    expect(html).toContain('清除后不能撤销')
    expect(html).toContain('aria-label="修复：Codex 的 API Key 已失效"')
    expect(html).toContain('全部修复')
    expect(html).toContain('13 项正常')
    expect(html).not.toContain('126 GB')
  })

  it('only shows what was found so far while it runs, with nothing to press but stop', () => {
    const html = render({ run: { status: 'running', completed: 9, total: 17, currentName: '域名解析' } })
    expect(html).toContain('正在检测域名解析')
    expect(html).toContain('aria-valuenow="9"')
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).toContain('停止')
  })

  it('does not offer to repair what it cannot repair', () => {
    const html = render({ issues: diagnosisIssues.map((issue) => ({ ...issue, fixable: false })) })
    expect(html).toContain('重新获取 API Key 并更新配置')
    expect(html).not.toContain('全部修复')
    expect(html).not.toContain('aria-label="修复')
  })

  it('offers undo only while the backup still exists', () => {
    const [first, second] = diagnosisFixed
    if (!first || !second) throw new Error('missing fixture')
    const html = render({ issues: [], fixed: [first, second] })
    expect(first.id).toBe('proxy')
    expect(html).not.toContain(`aria-label="撤销：${first.label}"`)
    expect(html).toContain(`aria-label="撤销：${second.label}"`)
  })

  it('does not invent a percentage the host has not reported', () => {
    const [python] = diagnosisOptional
    if (!python) throw new Error('missing fixture')
    const unknown = render({ optional: [{ ...python, status: { kind: 'installing', percent: null } }] })
    expect(unknown).toContain('正在安装')
    expect(unknown).not.toContain('%</span>')
    expect(render({ optional: [{ ...python, status: { kind: 'installing', percent: 39.6 } }] })).toContain('40%')
    expect(render({ optional: [{ ...python, status: { kind: 'installed' } }] })).toContain('已安装')
  })

  it('shows no results before the first check or after a failed one', () => {
    for (const run of [{ status: 'idle' }, { status: 'failed', message: '检测程序没有响应' }] as const) {
      const html = render({ run })
      expect(html).not.toContain('需要处理')
      expect(html).not.toContain('项正常')
    }
    expect(render({ run: { status: 'idle' } })).toContain('开始检测')
    expect(render({ run: { status: 'failed', message: '检测程序没有响应' } })).toContain('检测程序没有响应')
  })
})
