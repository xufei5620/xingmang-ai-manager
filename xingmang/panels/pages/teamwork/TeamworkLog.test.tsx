import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { teamworkSamples } from '../../fixtures/teamwork'
import { ChangeActions } from './TeamworkLog'

const team = {
  ...teamworkSamples.undone,
  undoFailures: [{ id: 'a', name: '旧版.txt', reason: '没有权限' }],
  restoreFailures: [
    { id: 'b', name: '甲/材料.txt', reason: '文件正在使用中', retryable: true },
    { id: 'c', name: '乙/材料.txt', reason: '请从回收站找回。', retryable: false },
  ],
}

describe('teamwork restore details', () => {
  it('lists unattempted files separately and counts only the work that can continue', () => {
    const pendingRestores = [{ id: 'd', name: '丙/材料.txt' }, { id: 'e', name: '丁/材料.txt' }]
    const current = { ...team, pendingRestores }
    const html = renderToStaticMarkup(<ChangeActions teamwork={current} onRestore={() => {}} />)
    expect(html).toMatch(/以下文件未能恢复.*甲\/材料.txt.*乙\/材料.txt.*以下文件尚未尝试恢复.*丙\/材料.txt.*丁\/材料.txt/)
    expect(html).toContain('继续恢复 3 项')
    expect(html).not.toContain('重试恢复')
    for (const restoreFailures of [team.restoreFailures.slice(1), []]) {
      expect(renderToStaticMarkup(<ChangeActions teamwork={{ ...current, restoreFailures }} onRestore={() => {}} />)).toContain('继续恢复 2 项')
    }
    expect(renderToStaticMarkup(<ChangeActions teamwork={current} />)).not.toMatch(/继续恢复|重试恢复/)
  })

  it('lists both kinds of failure and replaces the general restore button with a targeted retry', () => {
    const html = renderToStaticMarkup(<ChangeActions teamwork={team} onRestore={() => {}} />)
    expect(html).toMatch(/以下文件未能撤销.*旧版.txt.*没有权限.*以下文件未能恢复.*甲\/材料.txt.*文件正在使用中.*乙\/材料.txt.*请从回收站找回/)
    expect(html).toContain('重试恢复 1 项')
    expect(html).not.toContain('>恢复</button>')
  })

  it('keeps the reasons visible without suggesting a retry when there is no retryable file or action', () => {
    const blocked = { ...team, restoreFailures: team.restoreFailures.slice(1) }
    for (const html of [
      renderToStaticMarkup(<ChangeActions teamwork={blocked} onRestore={() => {}} />),
      renderToStaticMarkup(<ChangeActions teamwork={team} />),
    ]) {
      expect(html).toContain('以下文件未能恢复')
      expect(html).toContain('请从回收站找回。')
      expect(html).not.toMatch(/重试恢复|>恢复<\/button>/)
    }
  })
})
