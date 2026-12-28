// 窗口、诊断、更新、检测、Node.js 安装、渲染层报错和「复制给客服」这几条通道的入参。
import type { DiagnosticsRunOptions } from '../../diagnostics'
import type { ExternalClientScanOptions } from '../../external-client-contract'
import { isFeedbackMessageType } from '../../feedback-message'
import { isRecord } from '../../input-guards'
import type { AppUninstallRequest, FeedbackMessageCopyRequest, NodeRuntimeInstallRequest, RendererActivity, RendererLogLevel, RendererRestartWork, UpdateInstallOptions, WindowsRestartOptions } from '../../ipc-contract'
import type { SystemScanOptions } from '../../system-service'
import type { UpdateDownloadOptions } from '../../updater'
import { optionalBoolean, optionalString, requiredString } from './common'

export function parseAppUninstallRequest(value: unknown): AppUninstallRequest {
  if (!isRecord(value)) throw new Error('卸载选项格式错误')
  return {
    clearLoginRecords: optionalBoolean(value.clearLoginRecords, '卸载选项') ?? false,
    removeManagedTools: optionalBoolean(value.removeManagedTools, '卸载选项') ?? false,
  }
}

const rendererRestartWorkKinds: Record<RendererRestartWork, true> = { chat: true, 'video-compose': true, 'video-image': true }

function isRendererRestartWork(value: unknown): value is RendererRestartWork {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(rendererRestartWorkKinds, value)
}

export function parseRendererActivity(value: unknown): RendererActivity {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'busy' && key !== 'work') || typeof value.busy !== 'boolean') throw new Error('界面忙闲报告格式错误')
  if (value.work === undefined) return { busy: value.busy }
  const kinds: unknown = value.work
  if (!Array.isArray(kinds) || kinds.length > Object.keys(rendererRestartWorkKinds).length || !kinds.every(isRendererRestartWork)) throw new Error('界面忙闲报告格式错误')
  const work = [...new Set(kinds)]
  return work.length > 0 ? { busy: value.busy, work } : { busy: value.busy }
}

export function parseDiagnosticsRunOptions(value: unknown): DiagnosticsRunOptions {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'reuseRecentScan')
    || (value.reuseRecentScan !== undefined && typeof value.reuseRecentScan !== 'boolean')) throw new Error('诊断参数格式错误')
  return value.reuseRecentScan === true ? { reuseRecentScan: true } : {}
}

export function parseUpdateDownloadOptions(value: unknown): UpdateDownloadOptions {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'ignoreDiskSpace')
    || (value.ignoreDiskSpace !== undefined && typeof value.ignoreDiskSpace !== 'boolean')) throw new Error('下载参数格式错误')
  return value.ignoreDiskSpace === true ? { ignoreDiskSpace: true } : {}
}

export function parseUpdateInstallOptions(value: unknown): UpdateInstallOptions {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'askIfInstalling')
    || (value.askIfInstalling !== undefined && typeof value.askIfInstalling !== 'boolean')) throw new Error('安装参数格式错误')
  return value.askIfInstalling === true ? { askIfInstalling: true } : {}
}

export function parseWindowsRestartOptions(value: unknown): WindowsRestartOptions {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'askIfWorking')
    || (value.askIfWorking !== undefined && typeof value.askIfWorking !== 'boolean')) throw new Error('重启参数格式错误')
  return value.askIfWorking === true ? { askIfWorking: true } : {}
}

export function parseSystemScanOptions(value: unknown): SystemScanOptions {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'acceptCached' && key !== 'recheckRoutes')
    || (value.acceptCached !== undefined && typeof value.acceptCached !== 'boolean')
    || (value.recheckRoutes !== undefined && typeof value.recheckRoutes !== 'boolean')) throw new Error('检测参数格式错误')
  return { ...(value.acceptCached === true ? { acceptCached: true } : {}), ...(value.recheckRoutes === true ? { recheckRoutes: true } : {}) }
}

export function parseExternalClientScanOptions(value: unknown): ExternalClientScanOptions {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'cachedOnly' && key !== 'only')
    || (value.cachedOnly !== undefined && typeof value.cachedOnly !== 'boolean')
    || (value.only !== undefined && value.only !== 'workbuddy')
    // 上次的结果是每家一条的整份，只看一家是现看：两样一起要说不通。
    || (value.cachedOnly === true && value.only !== undefined)) throw new Error('客户端检测参数格式错误')
  if (value.cachedOnly === true) return { cachedOnly: true }
  return value.only === 'workbuddy' ? { only: 'workbuddy' } : {}
}

export function parseNodeRuntimeInstallRequest(value: unknown): NodeRuntimeInstallRequest {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error('安装 Node.js 的参数无效')
  if (Object.keys(value).some((key) => key !== 'reason')) throw new Error('安装 Node.js 的参数无效')
  if (value.reason === undefined) return {}
  if (value.reason !== 'certificate') throw new Error('安装 Node.js 的参数无效')
  return { reason: 'certificate' }
}

export function parseRendererLogLevel(value: unknown): RendererLogLevel {
  if (value === undefined) return 'error'
  if (value === 'info' || value === 'warn' || value === 'error') return value
  throw new Error('日志级别无效')
}

export function parseRendererError(value: unknown): { message: string; stack?: string; context?: string; level: RendererLogLevel } {
  if (!isRecord(value)) throw new Error('渲染进程错误格式无效')
  return {
    message: requiredString(value.message, '错误消息', 4_096),
    stack: optionalString(value.stack, '错误堆栈', 16_384),
    context: optionalString(value.context, '错误上下文', 256),
    level: parseRendererLogLevel(value.level),
  }
}

const feedbackMessageFields = new Set(['type', 'description', 'contact', 'identity', 'lastFailure', 'attachReport'])

// 客户写的、身份行、最近一次出错都是原话，可长可短：上限放得宽，正常留言碰不到；
// 不是字符串、超长、带 NUL 一律不认（I5）。去掉首尾空白后是空的当没给。
function feedbackMessageText(value: unknown, maximum: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > maximum || value.includes('\0')) throw new Error('反馈留言格式错误')
  return value.trim() || undefined
}

/**
 * 「复制给客服」（J1）。只认契约里那六个字段，多一个也不认：这条通道只拼这一种留言，
 * 页面不能借它往剪贴板写别的格式。描述是空的不认，页面在点按钮时已经拦下了。
 */
export function parseFeedbackMessageCopyRequest(value: unknown): FeedbackMessageCopyRequest {
  if (!isRecord(value) || Object.keys(value).some((key) => !feedbackMessageFields.has(key))
    || !isFeedbackMessageType(value.type) || typeof value.attachReport !== 'boolean') throw new Error('反馈留言格式错误')
  const description = feedbackMessageText(value.description, 200_000)
  if (!description) throw new Error('反馈留言格式错误')
  const contact = feedbackMessageText(value.contact, 4_096)
  const identity = feedbackMessageText(value.identity, 4_096)
  const lastFailure = feedbackMessageText(value.lastFailure, 65_536)
  return {
    type: value.type,
    description,
    ...(contact ? { contact } : {}),
    ...(identity ? { identity } : {}),
    ...(lastFailure ? { lastFailure } : {}),
    attachReport: value.attachReport,
  }
}

export function parseSupportTextCheck(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'verifySupportText')) throw new Error('客服信息格式错误')
  const text = value.verifySupportText
  // The renderer writes the exact original, including whitespace. Never
  // acknowledge a trimmed, truncated or otherwise different string.
  if (typeof text !== 'string' || !text.trim() || text.length > 200_000 || text.includes('\0')) throw new Error('客服信息格式错误')
  return text
}
