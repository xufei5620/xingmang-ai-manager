import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { logEntries, logSources } from '../../fixtures/help'
import { everyLog, filterLogs, sourceLabel, type LogFilter } from './log-filter'
import { LogsPage } from './LogsPage'
import type { LogsPageProps } from './types'

function doNothing() {}
function succeed() {
  return { ok: true } as const
}

function filter(change: Partial<LogFilter>): ReadonlyArray<string> {
  return filterLogs(logEntries, { ...everyLog, ...change }).map(({ id }) => id)
}

function render(change: Partial<LogsPageProps> = {}): string {
  return renderToStaticMarkup(
    <LogsPage sessionRevision={1} sources={logSources} entries={{ status: 'ready', data: logEntries }} onReload={doNothing} onCopy={succeed} onNotify={doNothing} {...change} />,
  )
}

describe('filterLogs', () => {
  it('combines level, source and text', () => {
    expect(filter({})).toHaveLength(logEntries.length)
    expect(filter({ level: 'error' })).toEqual(['log-3', 'log-9'])
    expect(filter({ level: 'error', sourceId: 'tools' })).toEqual(['log-9'])
    expect(filter({ level: 'warning', query: '代理' })).toEqual(['log-13'])
  })

  it('finds an entry by a request number that only appears in its details', () => {
    expect(filter({ query: ' 20261223192604K3M9AX2P ' })).toEqual(['log-3'])
  })
})

describe('sourceLabel', () => {
  it('names an unknown source instead of leaving it blank', () => {
    expect(sourceLabel(logSources, 'network')).toBe('网络')
    expect(sourceLabel(logSources, 'plugin-from-the-future')).toBe('其他')
  })
})

describe('LogsPage', () => {
  it('makes only entries with details openable', () => {
    expect(render().match(/<button[^>]*class="logs-line"/g)).toHaveLength(2)
  })

  it('reads out the level that is only drawn as an icon', () => {
    const html = render()
    expect(html).toContain('aria-label="错误"')
    expect(html).toContain('aria-label="警告"')
  })

  it('keeps loading, failed and empty apart', () => {
    expect(render({ entries: { status: 'loading' } })).toContain('正在读取日志')
    expect(render({ entries: { status: 'failed' } })).toContain('日志读取失败')
    expect(render({ entries: { status: 'ready', data: [] } })).toContain('暂无日志')
  })

  it('leaves out folder and export when the host cannot do them, and cannot export nothing', () => {
    const bare = render()
    expect(bare).not.toContain('打开文件夹')
    expect(bare).not.toContain('导出')
    const empty = render({ entries: { status: 'ready', data: [] }, onExport: () => ({ ok: true, count: 0, folderLabel: '下载' }) })
    expect(empty).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*导出/)
  })
})
