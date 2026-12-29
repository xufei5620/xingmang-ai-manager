import { installMinimumFreeBytes, type DiskSpaceReading } from '../disk-space'
import type { InstallAccountGateError } from '../install-account-gate'
import type { InstallFailureReason } from '../install-failure-codes'
import { classifyNetworkFailure, networkFailureMessages, officialRegistryUnreachableMarker } from '../network-failure'
import { npmDownloadTimedOutReason, npmFailureReasonFor } from '../npm-failure-reasons'
import type { FirstRunDiskSpace, FirstRunInstallFailureKind } from '../ui-bridge/core/first-run-contract'
import type { AgentToolFailure } from '../ui-bridge/core/agents-contract'

export function describeInstallAccountFailure(error: InstallAccountGateError, task: AgentToolFailure['task']): AgentToolFailure {
  const login = error.gate === 'login'
  const title = login ? '请先登录' : '余额不足'
  return { kind: 'failed', task, title, shortLabel: title, detail: error.message, actionHint: login ? 'sign-in' : 'topup' }
}

export type FirstRunInstallFailure = { readonly restart: true } | {
  readonly restart: false
  readonly kind: FirstRunInstallFailureKind
  /** 归在同一类里、但下一步不一样的，换成这一句。 */
  readonly message?: string
  /** 只有「这个 Windows 账号自己授不了权」给 false：重新授权一百次也没用，界面据此换一套说法。 */
  readonly retryable?: false
}

/** 客户看到的原因只从这里出：安装服务的原话可能带路径和错误码，只进本机日志。 */
export const installFailureMessages: Readonly<Record<FirstRunInstallFailureKind, string>> = {
  network: '网络连接中断，恢复连接后可继续安装。',
  'antivirus-or-permission': '安装文件被安全软件拦截，请检查拦截记录后重试。',
  'file-busy': '安装文件被占用，请关闭正在使用它的程序后重试。',
  'file-access': '无法访问安装文件，请检查文件夹权限后重试。',
  'permission-check': '无法确认安装目录权限，请检查文件夹权限后重试。',
  'permission-timeout': '核对安装权限超时，请稍后重试。',
  'runtime-timeout': '检查运行环境超时，请稍后重试。',
  'disk-space': '磁盘空间不足，清理后重试。',
  'elevation-declined': '未获得系统授权，运行环境尚未安装。',
  'integrity-or-trust': '安装文件不完整，已清理，请重试。',
  unknown: '安装未完成，请重试。',
}

export const restartMessage = '运行环境需要重启电脑后生效。'

export const administratorRequiredMessage = '此 Windows 账号没有管理员权限，请使用管理员账号登录 Windows 安装一次。公司电脑请联系 IT。'

const maxCauseDepth = 5

/** 同一层的命令错误常把具体原因放在 stderr。不同层分开读，免得旧下载源的错误码盖过最后的结论。 */
function* failureTexts(error: unknown): Iterable<string> {
  let current = error
  for (let depth = 0; depth < maxCauseDepth && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'string') {
      yield current.slice(0, 4_000)
      break
    }
    if (typeof current !== 'object') break
    const record = current as { message?: unknown; code?: unknown; errno?: unknown; stderr?: unknown; cause?: unknown }
    const parts: string[] = []
    for (const value of [record.code, record.errno, record.message, record.stderr]) {
      if (typeof value === 'string') parts.push(value.slice(0, 4_000))
    }
    yield parts.join('\n')
    current = record.cause
  }
}

/**
 * 现成的安装服务只抛一句中文，没有错误码可认，所以按句子归类；认不出的归 unknown，不硬猜。
 * 先判本机的授权、目录和运行环境；同一个超时码放在下载阶段才是网络问题。
 * 占用、访问失败、校验失败都不能证明安全软件拦截过文件。
 */
export function classifyInstallFailure(error: unknown): FirstRunInstallFailure {
  let fetchFailed = false
  for (const text of failureTexts(error)) {
    // fetch 的这一层只有笼统的失败，具体的证书错误由 cause 带回来。
    if (/^fetch failed$/i.test(text.trim())) {
      fetchFailed = true
      continue
    }
    const failure = classifyFailureText(text)
    if (failure.restart || failure.kind !== 'unknown' || failure.message) return failure
  }
  return { restart: false, kind: fetchFailed || classifyNetworkFailure(error) ? 'network' : 'unknown' }
}

function classifyFailureText(text: string): FirstRunInstallFailure {
  if (/请重启电脑后再(?:安装|次检查)/.test(text)) return { restart: true }
  if (/此 Windows 账号没有管理员权限/.test(text)) {
    return { restart: false, kind: 'elevation-declined', message: administratorRequiredMessage, retryable: false }
  }
  if (/已取消管理员授权|未获得管理员权限|管理员授权使用了另一个|错误 1925/.test(text)) return { restart: false, kind: 'elevation-declined' }
  if (text.includes('旧版本回滚失败')) {
    return { restart: false, kind: 'unknown', message: '未能恢复旧版本，工具可能无法打开。请重新安装，如仍失败，请联系客服。' }
  }
  if (/\bENOSPC\b|空间不足/.test(text)) return { restart: false, kind: 'disk-space' }
  if (text.trim() === '安装文件被安全软件拦截') return { restart: false, kind: 'antivirus-or-permission' }
  if (/安装目录权限核对超时|无法确认受保护目录.*的所有者.*\bETIMEDOUT\b/.test(text)) return { restart: false, kind: 'permission-timeout' }
  if (/运行环境版本检查超时/.test(text)) return { restart: false, kind: 'runtime-timeout' }
  if (/安装(?:位置安全|目录权限)|受保护目录.*(?:ACL|所有者|管理权限|非管理员身份写入)/.test(text)) return { restart: false, kind: 'permission-check' }
  if (/\b(?:EBUSY|ETXTBSY)\b|文件被占用/.test(text)) return { restart: false, kind: 'file-busy' }
  if (/\b(?:EPERM|EACCES)\b|拒绝访问/.test(text)) return { restart: false, kind: 'file-access' }
  if (/未找到可用的 Node\.js/.test(text)) return { restart: false, kind: 'unknown', message: '未检测到可用的运行环境，请重试。' }
  if (text === '安装后仍未检测到工具') return { restart: false, kind: 'unknown', message: '安装后仍未检测到工具，请重试。' }
  // 证书校验发生在获取安装包之前，不能说安装包已损坏或已清理。
  const connection = classifyNetworkFailure(text)
  if (connection === 'certDate') return { restart: false, kind: 'unknown', message: networkFailureMessages.certDate }
  if (connection === 'tls' || text.includes('安全证书未通过校验')) {
    return { restart: false, kind: 'unknown', message: '下载时安全证书未通过校验，已停止安装。请更换网络后重试，或联系网络管理员。' }
  }
  // 连不上官方源时还没核对安装清单，不能凭这句里的“安装清单”判定文件损坏。
  if (text.includes(officialRegistryUnreachableMarker)) return { restart: false, kind: 'network' }
  if (/\bEINTEGRITY\b|校验失败|未通过校验|安装清单|安装信息不符|数字签名|SHA-256/.test(text)) {
    return { restart: false, kind: 'integrity-or-trust' }
  }
  // 排在断网前面：几个下载源轮着试，前一个断了网、后一个已经装到系统安装程序那一步，要看后一个。
  if (/错误 1618/.test(text)) return { restart: false, kind: 'unknown', message: 'Windows 正在安装其他程序，请在其完成后重试。' }
  if (/错误 1603/.test(text)) return { restart: false, kind: 'unknown', message: '请重启电脑后重试。' }
  if (/请重启本程序/.test(text)) return { restart: false, kind: 'unknown', message: '请重启星芒 AI 后重试。' }
  const npm = npmFailureReasonFor(text)?.kind
  if (npm === 'network' || npm === 'source') return { restart: false, kind: 'network' }
  if (connection || /网络不通|下载源出错|fetch failed|请求超时|下载长时间未完成/.test(text)) {
    return { restart: false, kind: 'network' }
  }
  return { restart: false, kind: 'unknown' }
}

/** 只在已确认的类别里细分。比如这一层说校验失败，前一个源即使超时也不能改判。 */
export function resolveInstallFailureReason(kind: FirstRunInstallFailureKind, error: unknown): InstallFailureReason {
  if (kind === 'disk-space') return 'disk-full'
  if (kind === 'integrity-or-trust') return 'integrity'
  if (kind === 'file-busy') return 'busy'
  if (kind === 'file-access' || kind === 'permission-check') return 'permission'
  if (kind === 'permission-timeout' || kind === 'runtime-timeout') return 'timeout'
  if (kind !== 'network' && kind !== 'antivirus-or-permission') return 'unknown'
  for (const text of failureTexts(error)) {
    const npm = npmFailureReasonFor(text)
    if (kind === 'antivirus-or-permission') {
      if (npm?.code === 'EPERM' || npm?.code === 'EACCES' || text.includes('拒绝访问')) return 'permission'
      if (npm?.code === 'EBUSY' || npm?.code === 'ETXTBSY' || text.includes('文件被占用')) return 'busy'
      continue
    }
    const network = classifyNetworkFailure(text)
    if (network === 'timeout' || npm?.reason === npmDownloadTimedOutReason || text.includes('请求超时')) return 'timeout'
    if (network === 'dns' || network === 'offline' || /\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED)\b/.test(text)) return 'unreachable'
    // refused 还包括握手失败，只有明确的中断才给 cut。
    if (npm?.code === 'ECONNRESET' || /\b(?:ECONNABORTED|EPIPE|ERR_STREAM_PREMATURE_CLOSE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_ABORTED)\b/.test(text)) {
      return 'interrupted'
    }
    // 下载源已经回了错误、或已确认是另外一种网络故障，不能再拿前一次的超时凑编号。
    if (network || npm?.kind === 'source' || text.includes('下载源出错')) return 'unknown'
  }
  return 'unknown'
}

/** 预检拦下时只保留那次的数字和盘符，不能把本机目录带到日志或界面。 */
export class InstallDiskSpaceError extends Error {
  readonly diskSpace: FirstRunDiskSpace

  constructor(message: string, reading: DiskSpaceReading) {
    super(message)
    this.diskSpace = describeDiskSpace(reading, installMinimumFreeBytes)
  }
}

/** DeepSeek 的私有安装盘与通用临时盘可能不同。只有用通用目录的安装器才传复测函数。 */
export async function resolveInstallDiskShortage(error: unknown, recheck?: () => Promise<DiskSpaceReading | null>): Promise<FirstRunDiskSpace | null> {
  if (error instanceof InstallDiskSpaceError) return error.diskSpace
  return recheck ? measureDiskShortage(recheck) : null
}

/** 现在确实不够才给数字：装到一半没了空间、清掉临时文件又有了的，写「剩余」反而对不上。 */
export async function measureDiskShortage(read: () => Promise<DiskSpaceReading | null>): Promise<FirstRunDiskSpace | null> {
  const reading = await read().catch(() => null)
  return reading && reading.availableBytes < installMinimumFreeBytes ? describeDiskSpace(reading, installMinimumFreeBytes) : null
}

/** 只给盘符，不给路径。Mac 和 Linux 上认不出磁盘名就给 null，界面说「磁盘空间不足」。 */
export function describeDiskSpace(reading: DiskSpaceReading, requiredBytes: number): FirstRunDiskSpace {
  const drive = /^([A-Za-z]):(?:[\\/]|$)/.exec(reading.measuredPath)?.[1]?.toUpperCase()
  return { requiredBytes, availableBytes: reading.availableBytes, volumeLabel: drive ? `${drive} 盘` : null }
}
