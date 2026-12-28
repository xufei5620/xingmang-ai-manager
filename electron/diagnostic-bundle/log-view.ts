import type { RuntimeLogEntry } from '../runtime-log'
import type { DiagnosticsLogEntry, DiagnosticsLogSourceId } from '../ui-bridge/core/diagnostics-contract'
import { describeBundleLogEntry } from './bundle'
import type { BundleRedactor } from './redactor'
import { cutAtBreak } from '../wrapped-secrets'

/** 页面一次最多画这么多条，导出也只到这里。 */
export const logViewLimit = 500
const messageLimit = 300
const detailLineLimit = 12
const detailValueLimit = 300

const sources: Readonly<Record<string, DiagnosticsLogSourceId>> = {
  chat: 'chat',
  canvas: 'chat',
  sessions: 'chat',
  network: 'network',
  account: 'account',
  payment: 'account',
  invoice: 'account',
  security: 'account',
  install: 'install',
  updater: 'install',
  maintenance: 'install',
}

/** 不认识的来源都算“AI 工具”，不会少一条。 */
export function logSourceId(source: string): DiagnosticsLogSourceId {
  return Object.hasOwn(sources, source) ? sources[source] : 'tools'
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${cutAtBreak(value, limit)}…` : value
}

function describeDetail(detail: Record<string, unknown> | null, redactor: BundleRedactor): string | undefined {
  if (!detail) return undefined
  const safe = redactor.value(detail) as Record<string, unknown>
  const lines = Object.entries(safe).flatMap(([key, value]) => {
    // 调用栈是给开发看的，在日志文件和诊断包里，不摆到客户眼前。
    if (value === null || value === '' || /stack/i.test(key)) return []
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return [`${key}: ${clip(text.replace(/\s+/g, ' ').trim(), detailValueLimit)}`]
  })
  return lines.length ? lines.slice(0, detailLineLimit).join('\n') : undefined
}

export function presentLogEntries(entries: readonly RuntimeLogEntry[], redactor: BundleRedactor): DiagnosticsLogEntry[] {
  const canHide = redactor.isClean('已隐去')
  return entries
    .filter(({ level }) => level !== 'debug')
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp))
    .slice(0, logViewLimit)
    .map((entry) => {
      const detail = describeDetail(entry.detail, redactor)
      const message = clip(redactor.text(entry.message).replace(/\s+/g, ' ').trim(), messageLimit)
      const body = detail === undefined ? { message } : { message, detail }
      return {
        id: entry.id,
        at: entry.timestamp,
        level: entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warning' : 'info',
        sourceId: logSourceId(entry.source),
        ...(canHide && !redactor.isClean(JSON.stringify(body), Object.values(body)) ? { message: '已隐去' } : body),
      }
    })
}

/**
 * 导出、复制的日志是要发给别人的，跟诊断包一个写法：聊天、画布这几处只写略去多少字，细节只留那几个键。
 * 页面上自己看的那份（上面）还照原样。
 */
export function buildLogExport(entries: readonly RuntimeLogEntry[], redactor: BundleRedactor): string {
  return `${entries
    .filter(({ level }) => level !== 'debug')
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp))
    .map((entry) => describeBundleLogEntry(entry, redactor))
    .join('\n')}\n`
}
