import { formatLogMessage, type RuntimeLogEntry } from '../runtime-log'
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

function describeDetail(detail: Record<string, unknown> | null, redactor: BundleRedactor, fields: unknown[]): string | undefined {
  if (!detail) return undefined
  const safe = redactor.value(detail) as Record<string, unknown>
  const lines: string[] = []
  for (const [key, value] of Object.entries(safe)) {
    // 调用栈是给开发看的，在日志文件和诊断包里，不摆到客户眼前。
    if (value === null || value === '' || /stack/i.test(key)) continue
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    const shown = clip(text.replace(/\s+/g, ' ').trim(), detailValueLimit)
    // 留下数值和布尔值的类型。拼成「status: 500」后就分不清数字和电脑名了。
    fields.push(key, shown === text ? value : shown)
    lines.push(`${key}: ${shown}`)
    if (lines.length === detailLineLimit) break
  }
  return lines.length ? lines.join('\n') : undefined
}

export function presentLogEntries(entries: readonly RuntimeLogEntry[], redactor: BundleRedactor, fields: unknown[] = []): DiagnosticsLogEntry[] {
  const canHide = redactor.isClean('已隐去')
  return entries
    .filter(({ level }) => level !== 'debug')
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp))
    .slice(0, logViewLimit)
    .map((entry) => {
      const detailFields: unknown[] = []
      const detail = describeDetail(entry.detail, redactor, detailFields)
      const message = clip(formatLogMessage(entry.message, redactor, messageLimit), messageLimit)
      const body = detail === undefined ? { message } : { message, detail }
      const content = [message, ...detailFields]
      const hide = canHide && !redactor.isClean(JSON.stringify(body), content)
      fields.push(entry.id, entry.timestamp, ...(hide ? ['已隐去'] : content))
      return {
        id: entry.id,
        at: entry.timestamp,
        level: entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warning' : 'info',
        sourceId: logSourceId(entry.source),
        ...(hide ? { message: '已隐去' } : body),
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
