import type { LogEntry, LogLevel, LogSource } from './types'

export interface LogFilter {
  readonly level: LogLevel | 'all'
  /** null 是全部来源。 */
  readonly sourceId: string | null
  readonly query: string
}

export const everyLog: LogFilter = { level: 'all', sourceId: null, query: '' }

/** 细节里的字也搜得到：客户手里往往只有一个请求编号。 */
export function filterLogs(entries: ReadonlyArray<LogEntry>, filter: LogFilter): ReadonlyArray<LogEntry> {
  const query = filter.query.trim().toLowerCase()
  return entries.filter((entry) => (filter.level === 'all' || entry.level === filter.level)
    && (filter.sourceId === null || entry.sourceId === filter.sourceId)
    && (!query || `${entry.message}\n${entry.detail ?? ''}`.toLowerCase().includes(query)))
}

/** 来源不在列表里（新版本加的、旧日志留下的）写“其他”，不能空着。 */
export function sourceLabel(sources: ReadonlyArray<LogSource>, sourceId: string): string {
  return sources.find(({ id }) => id === sourceId)?.label ?? '其他'
}
