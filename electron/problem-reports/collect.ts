import fs from 'node:fs'
import path from 'node:path'
import { installMinimumFreeBytes, paidGenerationMinimumFreeBytes, readDiskSpace } from '../disk-space'
import { installReasonCodes, type InstallFailureReason } from '../install-failure-codes'
import type { NetworkFailureReason } from '../network-failure'
import type { SystemSnapshot, ToolStatus } from '../system-service'
import type { UpdateSnapshot } from '../updater'
import type { UsageUpdateState } from '../usage-stats'
import { buildProblemCode, problemPlans } from './codes'
import type { ProblemCheck, ProblemCheckResult, ProblemIdentity, ProblemKind, ProblemReport } from './types'

type Reason = Exclude<ProblemIdentity['reason'], 'cancelled'>
type Collection = Pick<ProblemReport, 'code' | 'checks'>
type Runtime = keyof SystemSnapshot['runtime']
type Detection = Pick<ToolStatus, 'installed' | 'detectionFailed' | 'tooOld' | 'unrecognizedInstall'>

interface Scan extends Pick<SystemSnapshot, 'checkedAt' | 'cachedAt'> {
  readonly runtime?: Partial<Record<Runtime, Detection>>
  readonly clis?: Partial<Record<keyof SystemSnapshot['clis'], Detection>>
  readonly desktopApps?: { readonly codex?: Detection }
}

/** 只接收本次操作已有的结论，不接收报错正文。没有做过的检查留空。 */
export interface ProblemEvidence {
  readonly osSupported?: boolean
  /** 传 systemService.recentScan，不回退到启动一次新扫描。只指定本次操作确实需要的运行环境。 */
  readonly recentScan?: (maxAgeMs: number) => Promise<Scan> | null
  readonly requiredRuntime?: Runtime
  readonly configValid?: boolean
  readonly network?: 'ok' | NetworkFailureReason
  readonly route?: 'ok' | NetworkFailureReason
  readonly authenticated?: boolean
  readonly storeAvailable?: boolean
  readonly languageApplied?: boolean
  readonly write?: 'ok' | 'failed' | 'permission' | 'blocked' | 'busy' | 'disk-full'
  readonly exit?: 'clean' | 'crash' | 'hang'
  readonly update?: Pick<UpdateSnapshot, 'phase' | 'failedStep'> | UsageUpdateState
  /** 只传主进程已确认的本次操作所在的本地目录。动态门槛由原操作提供。 */
  readonly disk?: { readonly directory: string; readonly minimumBytes?: number }
}

interface Finding {
  readonly result: ProblemCheckResult
  readonly reason?: Reason
}

function networkFinding(result: ProblemEvidence['network']): Finding {
  switch (result) {
    case 'ok': return { result: 'ok' }
    case 'offline':
    case 'dns':
    case 'refused': return { result: 'bad', reason: 'unreachable' }
    case 'tls':
    case 'certDate': return { result: 'bad', reason: 'certificate' }
    case 'proxy': return { result: 'bad', reason: 'proxy' }
    case 'timeout': return { result: 'bad', reason: 'timeout' }
    // 已确认网络有另一种故障，不能因没有对应的编号就只归因于认证等其他检查。
    case 'intercepted':
    case 'serviceUnavailable': return { result: 'bad', reason: 'unknown' }
    default: return { result: 'na' }
  }
}

function flag(value: boolean | undefined, reason: Reason): Finding {
  if (value === false) return { result: 'bad', reason }
  return { result: value === true ? 'ok' : 'na' }
}

// 与 diagnosticsScanReuseMs 相同。避免为读这个常量把整套诊断、命令执行和配置模块载入。
const maxScanAgeMs = 60_000

async function readScan(evidence: ProblemEvidence): Promise<Scan | null> {
  const scan = await evidence.recentScan?.(maxScanAgeMs)
  if (!scan || scan.cachedAt !== undefined || typeof scan.checkedAt !== 'string') return null
  const age = Date.now() - Date.parse(scan.checkedAt)
  return age >= 0 && age <= maxScanAgeMs ? scan : null
}

function detected(status: Detection | undefined, reason?: Reason): Finding {
  if (!status || status.detectionFailed || typeof status.installed !== 'boolean') return { result: 'na' }
  if (!status.installed) return { result: 'bad', reason }
  return { result: status.tooOld || status.unrecognizedInstall ? 'bad' : 'ok' }
}

async function toolFinding(problem: ProblemIdentity, scan: () => Promise<Scan | null>): Promise<Finding> {
  // 首装前没装是正常的，写配置也不要求已安装。只在操作依赖这个工具时归因。
  const reason = isInstallation(problem) || problem.kind === 'configure' ? undefined : 'missing'
  switch (problem.target) {
    case 'codexDesktop': return detected((await scan())?.desktopApps?.codex, reason)
    case 'claude':
    case 'codex':
    case 'grok': return detected((await scan())?.clis?.[problem.target], reason)
    case 'node':
    case 'python':
    case 'git': return detected((await scan())?.runtime?.[problem.target], reason)
    // 其他工具没有带独立探测时间和成功标志的条目，不把页面的刷新时间当成扫描时间。
    default: return { result: 'na' }
  }
}

async function diskFinding(kind: ProblemKind, disk: ProblemEvidence['disk'], stopped: () => boolean): Promise<Finding> {
  if (!disk || typeof disk.directory !== 'string' || !path.isAbsolute(disk.directory)
    || /^[\\/]{2}/.test(disk.directory) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(disk.directory))) return { result: 'na' }
  const minimum = disk.minimumBytes ?? (kind === 'install' || kind === 'toolUpdate' ? installMinimumFreeBytes
    : kind === 'image' || kind === 'video' ? paidGenerationMinimumFreeBytes : undefined)
  if (minimum === undefined || !Number.isSafeInteger(minimum) || minimum <= 0) return { result: 'na' }
  // 余量查询可能逐级回退，再查设备号。外层竞速只丢弃结果，每次实际读取前还要核对本轮是否结束。
  function ensureActive() {
    if (stopped()) throw new Error('本次自查已结束')
  }
  const reading = await readDiskSpace(disk.directory, {
    statfs(target) {
      ensureActive()
      return fs.promises.statfs(target)
    },
    stat(target) {
      ensureActive()
      return fs.promises.stat(target)
    },
  })
  if (!reading || !Number.isFinite(reading.availableBytes) || reading.availableBytes < 0) return { result: 'na' }
  return flag(reading.availableBytes >= minimum, 'disk-full')
}

function updateFinding(update: ProblemEvidence['update']): Finding {
  if (!update) return { result: 'na' }
  // 安装失败也会保留已下载状态。仅有版本变化或正在下载，不能证明升级出了问题。
  if ('state' in update) {
    if (update.state === 'install-failed') return { result: 'bad' }
    return { result: update.state === 'current' || update.state === 'downloaded' ? 'ok' : 'na' }
  }
  if (update.failedStep || update.phase === 'error') return { result: 'bad' }
  switch (update.phase) {
    case 'available':
    case 'downloaded':
    case 'not-available': return { result: 'ok' }
    default: return { result: 'na' }
  }
}

async function inspectCheck(
  check: ProblemCheck, problem: ProblemIdentity, evidence: ProblemEvidence, scan: () => Promise<Scan | null>,
  stopped: () => boolean,
): Promise<Finding> {
  switch (check) {
    case 'os': return flag(evidence.osSupported, 'unsupported-os')
    case 'runtime': {
      const runtime = evidence.requiredRuntime
      if (!runtime) return { result: 'na' }
      return detected((await scan())?.runtime?.[runtime], runtime === 'node' ? 'missing-node' : 'missing')
    }
    case 'tool': return toolFinding(problem, scan)
    case 'disk': return diskFinding(problem.kind, evidence.disk, stopped)
    case 'config': return flag(evidence.configValid, 'configuration')
    case 'network': return networkFinding(evidence.network)
    case 'route': return networkFinding(evidence.route)
    case 'auth': return flag(evidence.authenticated, 'authentication')
    case 'store': return flag(evidence.storeAvailable, 'store')
    case 'language': return flag(evidence.languageApplied, 'language')
    case 'update': return updateFinding(evidence.update)
    case 'exit':
      if (evidence.exit === 'crash' || evidence.exit === 'hang') return { result: 'bad', reason: evidence.exit }
      if (evidence.exit !== 'clean') return { result: 'na' }
      return { result: 'ok', reason: problem.reason === 'crash' || problem.reason === 'hang' ? 'unknown' : undefined }
    case 'write':
      switch (evidence.write) {
        case 'ok': return { result: 'ok' }
        case 'failed': return { result: 'bad', reason: 'write' }
        case 'permission':
        case 'blocked':
        case 'busy':
        case 'disk-full': return { result: 'bad', reason: evidence.write }
        default: return { result: 'na' }
      }
  }
}

function isInstallationReason(reason: Reason): reason is Exclude<InstallFailureReason, 'cancelled'> {
  return Object.hasOwn(installReasonCodes, reason)
}

function isInstallation(problem: ProblemIdentity): problem is Extract<ProblemIdentity, { step: string }> {
  return problem.kind === 'install' || problem.kind === 'toolUpdate'
}

/** 所有检查共用一次截止时间。用竞速的返回值组装结果，迟到的检查没有回写的地方。 */
async function collectChecks(problem: ProblemIdentity, evidence: ProblemEvidence, signal?: AbortSignal): Promise<Finding[]> {
  const { checks, timeoutMs } = problemPlans[problem.kind]
  const deadline = performance.now() + timeoutMs
  let closed = false
  function stopped() {
    return closed || signal?.aborted === true || performance.now() >= deadline
  }
  let recent: Promise<Scan | null> | undefined
  function scan() {
    return recent ??= readScan(evidence)
  }
  const timedOut: Finding = { result: 'time' }
  let timer: NodeJS.Timeout | undefined
  let stop: () => void = () => undefined
  const limit = new Promise<Finding>((resolve) => {
    stop = () => {
      closed = true
      resolve(timedOut)
    }
    timer = setTimeout(stop, timeoutMs)
    timer.unref()
    signal?.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.all(checks.map(async (check): Promise<Finding> => {
      if (stopped()) return timedOut
      const result = inspectCheck(check, problem, evidence, scan, stopped).catch((): Finding => ({ result: 'na' }))
      const finding = await Promise.race([limit, result])
      return stopped() ? timedOut : finding
    }))
  } finally {
    closed = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

/** 由主进程在允许采集、操作已经失败后异步调用。关掉开关时取消本轮，不排队、不发送。 */
export async function collectProblem(input: ProblemIdentity, evidence: ProblemEvidence = {}, signal?: AbortSignal): Promise<Collection | null> {
  if (signal?.aborted) return null
  // 操作对象还可能带有日志、路径等内容，只在开始时取一次编号需要的字段。
  const problem: ProblemIdentity = isInstallation(input)
    ? { kind: input.kind, target: input.target, step: input.step, reason: input.reason }
    : { kind: input.kind, target: input.target, reason: input.reason }
  if (!buildProblemCode(problem) || problem.reason === 'cancelled') return null
  const findings = await collectChecks(problem, evidence, signal)
  if (signal?.aborted) return null

  const checks: Partial<Record<ProblemCheck, ProblemCheckResult>> = {}
  const causes = new Set<Reason>()
  if (problem.reason !== 'unknown') causes.add(problem.reason)
  problemPlans[problem.kind].checks.forEach((check, index) => {
    const finding = findings[index]
    checks[check] = finding.result
    if (finding.reason) causes.add(finding.reason)
  })
  const [only] = causes
  const reason = causes.size === 1 ? only : 'unknown'
  const code = isInstallation(problem)
    ? buildProblemCode({ ...problem, reason: isInstallationReason(reason) ? reason : 'unknown' })
    : buildProblemCode({ ...problem, reason })
  return code ? { code, checks } : null
}
