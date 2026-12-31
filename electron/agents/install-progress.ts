// 各家安装服务报进度的说法不一样，这里都翻成界面那四步；没装成的原因翻成客户看得懂的几句话。
import { isChineseSentence } from '../chinese-sentence'
import { InstallAccountGateError } from '../install-account-gate'
import { isRecord } from '../input-guards'
import { administratorRequiredMessage, classifyInstallFailure, describeInstallAccountFailure, installFailureMessages, restartMessage } from '../first-run/install-failure'
import { installationQueueWaitingMessage } from '../installation-queue-copy'
import type { AgentInstallFailureReason, AgentInstallStep, AgentToolFailure, AgentToolProgress } from '../ui-bridge/core/agents-contract'
import type { AgentToolTarget } from './tool-facts'

export type ProgressChange = Partial<Pick<AgentToolProgress, 'kind' | 'step' | 'percent' | 'cancellable'>>

function percentOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value))) : null
}

const runtimeChannels = new Set(['runtime:node-install-progress', 'runtime:git-install-progress', 'runtime:python-install-progress'])

/** 桌面应用、Antigravity 都报 phase，名字也差不多。 */
export function phaseChange(phase: unknown, percent?: unknown): ProgressChange | null {
  switch (phase) {
    case 'queued': return { kind: 'waiting', step: 'download', percent: null }
    case 'checking':
    case 'preparing': return { kind: 'running', step: 'download', percent: null }
    case 'downloading': return { kind: 'running', step: 'download', percent: percentOf(percent) }
    case 'validating':
    case 'verifying': return { kind: 'running', step: 'install', percent: null }
    // 交给系统安装程序以后就停不下来了。
    case 'closing':
    case 'installing': return { kind: 'running', step: 'install', percent: null, cancellable: false }
    case 'configuring': return { kind: 'running', step: 'configure', percent: null, cancellable: false }
    default: return null
  }
}

/** 这条进度该把界面改成什么样；不归这个工具、或者没有新东西时是 null。 */
export function progressChange(target: AgentToolTarget, channel: string, payload: unknown): ProgressChange | null {
  if (!isRecord(payload)) return null
  if (runtimeChannels.has(channel)) {
    return { kind: 'running', step: 'runtime', percent: payload.phase === 'downloading' ? percentOf(payload.percent) : null }
  }
  if (channel === 'cli:install-progress') {
    if (target.kind !== 'cli' || payload.provider !== target.provider) return null
    if (payload.message === installationQueueWaitingMessage) return { kind: 'waiting', step: 'runtime', percent: null }
    switch (payload.stage) {
      // 这时还没开始下载，接下来往往是先装运行环境。
      case 'version': return { kind: 'running', step: 'runtime', percent: null }
      case 'download':
      case 'switch-route': return { kind: 'running', step: 'download', percent: percentOf(payload.percent) }
      case 'verify':
      case 'install':
      case 'final-check': return { kind: 'running', step: 'install', percent: null }
      default: return null
    }
  }
  if (channel === 'harness:install-progress') return target.kind === 'deepseek' ? phaseChange(payload.phase, payload.percent) : null
  if (channel === 'desktop:codex-install-progress') return target.kind === 'codex-desktop' ? phaseChange(payload.phase, payload.percent) : null
  if (channel === 'external-clients:install-progress') {
    if (target.kind !== 'external' || payload.tool !== target.tool) return null
    // winget 接手后没有可以单独中断的下载。换回自己下载时，同一张卡片要重新允许取消。
    if (payload.phase === 'downloading' && payload.cancellable === false) return phaseChange('installing', null)
    const change = phaseChange(payload.phase, payload.percent)
    if (target.tool === 'claudeDesktop' && payload.phase === 'downloading' && change) {
      const download = payload.cancellable === true ? { ...change, cancellable: true } : change
      if (payload.switchedToOfficial === true && typeof change.percent === 'number') return { ...download, step: 'official-download' }
      return download
    }
    return change
  }
  if (channel === 'antigravity:install-progress') {
    return target.kind === 'antigravity' && payload.target === target.target ? phaseChange(payload.phase, payload.percent) : null
  }
  return null
}

const stepOrder: readonly AgentInstallStep[] = ['runtime', 'download', 'official-download', 'install', 'configure', 'cancelling']

/** 通常只往前走。仅 Claude Desktop 确实换到官网且有进度时，单独显示新下载的百分比。 */
export function keepForward(reached: AgentInstallStep, change: ProgressChange): ProgressChange {
  if (reached === 'install' && change.step === 'official-download') return change
  if (!change.step || stepOrder.indexOf(change.step) >= stepOrder.indexOf(reached)) return change
  return { ...change, step: reached, percent: null }
}

const technicalWords = /npm|node_modules|sha-?\d|https?:|registry|\bE[A-Z]{3,}\b|errno|exit code|退出码|错误码|哈希|镜像|[a-z]:\\|\/(?:users|home|var|tmp|opt|usr)\//i

/** 服务给的原话说得清楚就用它，带技术词、路径或者英文的换成自己这句。原话由安装那一层记进日志。 */
export function customerSentence(error: unknown, fallback: string): string {
  const text = (error instanceof Error ? error.message : String(error ?? '')).replace(/\s+/g, ' ').trim()
  return text && text.length <= 160 && isChineseSentence(text) && !technicalWords.test(text) ? text : fallback
}

/** 归在哪一类跟首页用同一把尺子，免得同一次失败两页说得不一样。 */
export function describeInstallFailure(error: unknown, task: 'install' | 'update', target: AgentToolTarget): AgentToolFailure {
  const verb = task === 'update' ? '更新' : '安装'
  const failed = { kind: 'failed', task } as const
  if (error instanceof InstallAccountGateError) return describeInstallAccountFailure(error, task)
  const unfinished = { ...failed, shortLabel: `${verb}未完成`, title: `${verb}未完成` }
  const failure = classifyInstallFailure(error)
  if (failure.restart) return { ...unfinished, reason: 'needs-restart', detail: restartMessage }
  const { kind } = failure
  // 首页不做的（更新、桌面应用），安装服务自己写的往往更具体，例如先关掉它再装；说得清楚就用它的。
  const onHomePage = task === 'install' && (target.kind === 'cli' || target.kind === 'deepseek')
  const ownWords = !failure.downloadIssue && !onHomePage && (kind === 'antivirus-or-permission' || kind === 'integrity-or-trust' || kind === 'file-access' || kind === 'file-busy')
    ? customerSentence(error, '') : ''
  if (kind === 'unknown' || ownWords) {
    return { ...unfinished, detail: failure.message ?? (ownWords || customerSentence(error, '原因已写入运行日志。请重试，如仍未完成，请联系客服。')) }
  }
  const reason: AgentInstallFailureReason = failure.retryable === false ? 'administrator-required' : kind
  const detail = reason === 'administrator-required' ? administratorRequiredMessage : failure.message ?? installFailureMessages[kind]
  return { ...unfinished, reason, detail, ...(failure.downloadIssue ? { downloadIssue: failure.downloadIssue } : {}) }
}
