import type { DiagnosticsReport } from '../diagnostics'
import { redactDiagnosticsReport } from '../diagnostics-redaction'
import { isRecord } from '../input-guards'
import { formatLogMessage, type RuntimeLogEntry } from '../runtime-log'
import { bundleRedactorVersion, canIncludeLogMessage, redactReportFields, type BundleRedactor } from './redactor'
import { cutAtBreak } from '../wrapped-secrets'
import { buildZip } from './zip'

// 一键导出的诊断包（docs/1.0/06-mcp-and-remote-control.md 第 6 节，M1-17a）。
//
// 去掉密钥和用户名靠的是两层：收的时候只拿写死的那几样（下面各个 pick*），认不出的一律不收；
// 收进来的文字再整个过一遍 redactor。聊天内容、提示词、代码、截图、素材、凭据文件从来不读，
// 不是读了再删。

export const diagnosticBundleFormatVersion = 1

export const bundleHardExclusions = [
  'chat-content', 'prompts', 'source-code', 'screenshots', 'imported-media', 'generated-media',
  'api-keys', 'account-credentials', 'cookies', 'browser-history', 'file-contents',
] as const

/** 各块自己的一行状态：只有编号、状态、错误码和次数，没有能写一整句话的地方。 */
export interface BundleHealthItem {
  readonly id: string
  readonly state: string
  readonly code?: string | null
  readonly count?: number
  readonly durationMs?: number
  readonly at?: string
  readonly version?: string | null
}

export interface BundleEnvironment {
  readonly appVersion: string
  readonly site: 'xm' | 'api' | null
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly osRelease: string
  /** Linux 才有：发行版名字、桌面协议、托盘能不能用。 */
  readonly linux?: { readonly distribution: string | null; readonly session: string | null; readonly trayAvailable: boolean | null }
}

type HealthReader = () => Promise<readonly BundleHealthItem[]>

export interface DiagnosticBundleSources {
  readonly environment: () => Promise<BundleEnvironment>
  /** 没检测过回 null；不为了导出一份包去重新检测。 */
  readonly diagnostics: () => Promise<DiagnosticsReport | null>
  /** 近期日志，新旧都行，写进包里时按时间排。 */
  readonly logs: () => Promise<readonly RuntimeLogEntry[]>
  // 下面几样由各块自己给。没接的写明“没有接通”，客服看得出是没有，不是读丢了。
  readonly billing?: HealthReader
  readonly daemon?: HealthReader
  readonly mcpRelay?: HealthReader
  readonly eventLoop?: HealthReader
  readonly canvasConfig?: HealthReader
  readonly speechAndUpscale?: HealthReader
}

export interface DiagnosticBundle {
  readonly fileName: string
  readonly content: Buffer
  /** 没收全的几份，给界面说一句“有几项没有读到”。 */
  readonly missing: readonly string[]
}

const logEntryLimit = 2_000
const logLineLimit = 600
const healthItemLimit = 200
const sourceTimeoutMs = 8_000

// 日志细节里只留说明“发生了什么”的几个键，而且值得是编号样子的短串、数字或真假。
const plainDetailKeys: ReadonlySet<string> = new Set([
  'code', 'status', 'statusCode', 'httpStatus', 'errorCode', 'exitCode', 'signal', 'durationMs', 'elapsedMs', 'timeoutMs',
  'attempt', 'attempts', 'retries', 'count', 'total', 'provider', 'tool', 'line', 'phase', 'stage', 'state', 'reason',
  'version', 'fromVersion', 'toVersion', 'platform', 'arch', 'packaged', 'sizeBytes', 'percent', 'channel', 'kind', 'ok',
])

const token = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,63}$/
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/

function plainToken(value: unknown): string | null {
  return typeof value === 'string' && token.test(value) ? value : null
}

function plainNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function pickHealthItem(item: BundleHealthItem, redactor: BundleRedactor): Record<string, unknown> {
  const count = plainNumber(item.count)
  const durationMs = plainNumber(item.durationMs)
  const id = plainToken(item.id)
  return {
    // 编号只留最后八位，够跟后台对上，又还原不出整个编号。
    id: id && redactor.text(id) === id ? id.slice(-8) : '[INVALID]',
    state: plainToken(item.state) ?? '[INVALID]',
    ...(item.code === undefined ? {} : { code: plainToken(item.code) }),
    ...(item.version === undefined ? {} : { version: plainToken(item.version) }),
    ...(count === undefined ? {} : { count }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(typeof item.at === 'string' && isoTime.test(item.at) ? { at: item.at } : {}),
  }
}

function pickLogDetail(detail: RuntimeLogEntry['detail']): Record<string, string | number | boolean> | null {
  if (!isRecord(detail)) return null
  const picked: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(detail)) {
    if (!plainDetailKeys.has(key)) continue
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) picked[key] = value
    else if (typeof value === 'string' && token.test(value)) picked[key] = value
  }
  return Object.keys(picked).length ? picked : null
}

/** 一条日志变成一行。聊天、画布这几处只写“略去多少字”，不写内容。 */
export function describeBundleLogEntry(entry: RuntimeLogEntry, redactor: BundleRedactor): string {
  const source = redactor.text(plainToken(entry.source) ?? 'unknown')
  const event = redactor.text(plainToken(entry.event) ?? 'unknown')
  const repeated = entry.occurrences && Number.isSafeInteger(entry.occurrences) && entry.occurrences > 1
    ? `（共 ${entry.occurrences} 次）` : ''
  const omitted = entry.message.startsWith(repeated) ? entry.message.length - repeated.length : entry.message.length
  const time = isoTime.test(entry.timestamp) ? entry.timestamp : '-'
  const header = `${time} ${entry.level.toUpperCase()} ${source}/${event}`
  const message = canIncludeLogMessage(entry.source)
    ? formatLogMessage(entry.message, redactor, logLineLimit - header.length - 1)
    : `${repeated}[略去 ${omitted} 字]`
  const detail = pickLogDetail(entry.detail)
  const line = `${header} ${message}${detail ? ` ${redactor.text(JSON.stringify(detail))}` : ''}`
  const shown = line.length > logLineLimit ? `${cutAtBreak(line, logLineLimit)}…` : line
  if (redactor.isClean(shown, logReportFields(shown))) return shown
  // A broken header cannot be repaired by hiding the message. Leave the
  // complete record to the mandatory final check rather than hiding the failure.
  const hidden = `${header} 已隐去`
  return redactor.isClean(hidden, logReportFields(hidden)) ? hidden : shown
}

/** Only the timestamp, log level and an omitted message's length belong to
 * the formatter. Check the source, event and any remaining text as usual. */
export function logReportFields(text: string): string[] {
  return text.split('\n').map((line) => {
    const body = line.replace(/^(?:-|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)) (?:INFO|WARN|ERROR|DEBUG) /, '')
    return body === line ? line : body.replace(/^(\S+\/\S+) \[略去 \d+ 字\](?= |$)/, '$1')
  })
}

export function diagnosticBundleFileName(at: Date): string {
  const stamp = at.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '').replace('T', '-')
  return `xingmang-diagnostics-${stamp}.zip`
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('读取超时')), sourceTimeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

type SourceResult<T> = { readonly status: 'ready'; readonly data: T } | { readonly status: 'failed' | 'not-connected' }

/** 一块读不到只少这一块，原因不写进包里：报错原文可能带路径。 */
async function readSource<T>(read: (() => Promise<T>) | undefined): Promise<SourceResult<T>> {
  if (!read) return { status: 'not-connected' }
  try {
    return { status: 'ready', data: await withTimeout(Promise.resolve().then(read)) }
  } catch {
    return { status: 'failed' }
  }
}

function sortedLogs(entries: readonly RuntimeLogEntry[]): RuntimeLogEntry[] {
  return entries
    .filter(({ level }) => level !== 'debug')
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
    .slice(-logEntryLimit)
}

export async function buildDiagnosticBundle(
  sources: DiagnosticBundleSources,
  redactor: BundleRedactor,
  now: Date = new Date(),
): Promise<DiagnosticBundle> {
  const [environment, diagnostics, logs, billing, daemon, mcpRelay, eventLoop, canvasConfig, speechAndUpscale] = await Promise.all([
    readSource(sources.environment), readSource(sources.diagnostics), readSource(sources.logs), readSource(sources.billing),
    readSource(sources.daemon), readSource(sources.mcpRelay), readSource(sources.eventLoop),
    readSource(sources.canvasConfig), readSource(sources.speechAndUpscale),
  ])
  const missing: string[] = []
  if (environment.status !== 'ready') missing.push('manifest.json')
  const files: { name: string; content: Buffer }[] = []

  function withhold(name: string): void {
    missing.push(name)
    files.push({ name, content: Buffer.from(name.endsWith('.json') ? '{"status":"withheld"}\n' : 'withheld\n', 'utf8') })
  }

  function add(name: string, content: string, fields: readonly unknown[]): void {
    // 前面都过了还能找到密钥或个人目录，说明有一种写法没认出来：这一份整个不放，不冒险。
    if (redactor.isClean(content, fields)) {
      files.push({ name, content: Buffer.from(content, 'utf8') })
      return
    }
    withhold(name)
  }

  function addJson(name: string, status: SourceResult<unknown>['status'], payload: unknown, fields: readonly unknown[]): void {
    if (status === 'failed') missing.push(name)
    add(name, `${JSON.stringify({ status, ...(payload === undefined ? {} : { data: payload }) }, null, 2)}\n`, fields)
  }

  function addHealth(name: string, result: SourceResult<readonly BundleHealthItem[]>): void {
    const rows = result.status === 'ready'
      ? result.data.slice(-healthItemLimit).map((item) => redactReportFields(redactor, pickHealthItem(item, redactor)))
      : undefined
    addJson(name, result.status, rows, rows?.flatMap((row) => Object.values(row)) ?? [])
  }

  function addLogs(name: string, entries: readonly RuntimeLogEntry[]): void {
    // Logs may repeat the diagnostic report. A failed privacy check on
    // that report is not a single bad log row. Withhold both in that case.
    if (check && missing.includes('01-xingmang-core/system-diagnostics.json')) {
      withhold(name)
      return
    }
    const content = `${entries.map((entry) => describeBundleLogEntry(entry, redactor)).join('\n')}\n`
    add(name, content, logReportFields(content))
  }

  const recentLogs = logs.status === 'ready' ? sortedLogs(logs.data) : []
  if (logs.status !== 'ready') missing.push('01-xingmang-core/main-runtime.log')
  const canvasLogs = recentLogs.filter(({ source, level }) => source === 'canvas' && level !== 'info')

  const check = diagnostics.status !== 'ready' ? undefined : diagnostics.data && redactDiagnosticsReport(diagnostics.data, redactor)
  addJson('01-xingmang-core/system-diagnostics.json', diagnostics.status, check && check.data, check?.fields ?? [])
  addLogs('01-xingmang-core/main-runtime.log', recentLogs)
  addHealth('01-xingmang-core/billing-reconcile-meta.json', billing)
  addHealth('02-orca-daemon-mcp/daemon-lifecycle.json', daemon)
  addHealth('02-orca-daemon-mcp/mcp-relay-health.json', mcpRelay)
  addHealth('02-orca-daemon-mcp/event-loop-stalls.json', eventLoop)
  addHealth('03-canvas-runtime/canvas-config-verdicts.json', canvasConfig)
  addLogs('03-canvas-runtime/canvas-protocol-errors.log', canvasLogs)
  addHealth('03-canvas-runtime/speech-and-upscale-health.json', speechAndUpscale)

  const system = environment.status === 'ready' ? environment.data : null
  const systemFields = system && redactReportFields(redactor, {
    appVersion: system.appVersion,
    site: system.site,
    platform: system.platform,
    arch: system.arch,
    osRelease: system.osRelease,
    ...(system.linux ? { linux: system.linux } : {}),
  })
  const manifest = `${JSON.stringify({
    formatVersion: diagnosticBundleFormatVersion,
    redactorVersion: bundleRedactorVersion,
    generatedAt: now.toISOString(),
    environment: systemFields,
    hardExclusions: bundleHardExclusions,
    missing,
    files: files.map(({ name }) => name),
  }, null, 2)}\n`
  if (!redactor.isClean(manifest, Object.values(systemFields ?? {}))) throw new Error('诊断包没有通过检查，没有生成')

  return {
    fileName: diagnosticBundleFileName(now),
    content: buildZip([{ name: 'manifest.json', content: Buffer.from(manifest, 'utf8') }, ...files], now),
    missing,
  }
}
