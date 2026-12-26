import type { DiskSpaceReading } from '../disk-space'
import { classifyNetworkFailure } from '../network-failure'
import { npmFailureReasonFor } from '../npm-failure-reasons'
import type { FirstRunDiskSpace, FirstRunInstallFailureKind } from '../ui-bridge/core/first-run-contract'

export type FirstRunInstallFailure = { readonly restart: true } | { readonly restart: false; readonly kind: FirstRunInstallFailureKind }

/** 客户看到的原因只从这里出：安装服务的原话可能带路径和错误码，只进本机日志。 */
export const installFailureMessages: Readonly<Record<FirstRunInstallFailureKind, string>> = {
  network: '网络连接中断，恢复连接后可继续安装。',
  'antivirus-or-permission': '安装文件被安全软件或系统权限拦截，请允许后重试。',
  'disk-space': '磁盘空间不足，清理后重试。',
  'elevation-declined': '未获得系统授权，运行环境尚未安装。',
  'integrity-or-trust': '安装文件不完整，已清理，请重试。',
  unknown: '安装未完成，请重试。',
}

const maxCauseDepth = 5

function failureText(error: unknown): string {
  const parts: string[] = []
  let current = error
  for (let depth = 0; depth < maxCauseDepth && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'string') {
      parts.push(current)
      break
    }
    if (typeof current !== 'object') break
    const record = current as { message?: unknown; code?: unknown; stderr?: unknown; cause?: unknown }
    for (const value of [record.message, record.code, record.stderr]) {
      if (typeof value === 'string') parts.push(value.slice(0, 4_000))
    }
    current = record.cause
  }
  return parts.join('\n')
}

/**
 * 现成的安装服务只抛一句中文，没有错误码可认，所以按句子归类；认不出的归 unknown，不硬猜。
 * 先后有讲究：授权窗口点了「否」排在网络前面，免得让客户去查网络；主程序装完对不上按被拦截算
 * （文件多半是被安全软件动了），下载下来就对不上的才算安装文件不完整。
 */
export function classifyInstallFailure(error: unknown): FirstRunInstallFailure {
  const text = failureText(error)
  if (/请重启电脑后再安装/.test(text)) return { restart: true }
  if (/已取消管理员授权|未获得管理员权限|管理员授权使用了另一个/.test(text)) return { restart: false, kind: 'elevation-declined' }
  if (/\bENOSPC\b|空间不足/.test(text)) return { restart: false, kind: 'disk-space' }
  if (/\b(?:EPERM|EACCES|EBUSY|ETXTBSY)\b|拒绝访问|文件被占用|(?:主程序|聊天组件)校验失败|安装(?:位置安全|目录权限)|未找到可用的 Node\.js/.test(text)) {
    return { restart: false, kind: 'antivirus-or-permission' }
  }
  if (/\bEINTEGRITY\b|校验失败|未通过校验|安装清单|安装信息不符|数字签名|SHA-256/.test(text)) {
    return { restart: false, kind: 'integrity-or-trust' }
  }
  const npm = npmFailureReasonFor(text)?.kind
  if (npm === 'network' || npm === 'source' || npm === 'certificate') return { restart: false, kind: 'network' }
  if (classifyNetworkFailure(error) || /网络不通|下载源出错|fetch failed|请求超时|下载长时间未完成/.test(text)) {
    return { restart: false, kind: 'network' }
  }
  return { restart: false, kind: 'unknown' }
}

/** 只给盘符，不给路径。Mac 和 Linux 上认不出磁盘名就给 null，界面说「磁盘空间不足」。 */
export function describeDiskSpace(reading: DiskSpaceReading, requiredBytes: number): FirstRunDiskSpace {
  const drive = /^([A-Za-z]):(?:[\\/]|$)/.exec(reading.measuredPath)?.[1]?.toUpperCase()
  return { requiredBytes, availableBytes: reading.availableBytes, volumeLabel: drive ? `${drive} 盘` : null }
}
