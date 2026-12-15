import type { CanvasImageDownloadRetryResult, CanvasRunDownloadHeldEvent, CanvasRunRecord } from '../host'

/**
 * 「重新下载」（桌面 0.2.25，yoyo 2026-12-01 回「重下按钮改」）：出图扣过费、照链接没下下来的节点，宿主在读出的
 * 运行记录上标 recoverableDownload（链接只在宿主内存里，宿主重开就没了）。这一次打开画布期间哪几个节点还能点、
 * 点过以后说什么，按节点记在编辑器里，不进工程文件、不进运行图。
 */
export interface CanvasDownloadRecovery {
  runId: string
  /** 「重新下载」按钮还在不在。 */
  offered: boolean
  busy?: boolean
  /** 按钮旁那句换成宿主的原话；没有时说 downloadRecoveryNote。 */
  note?: string
}

export const downloadRecoveryNote = '图片仍可重新下载，不会再次产生扣费'
export const downloadRecoveredNotice = '图片已重新下载，并已保存到素材库'

/**
 * 一条运行记录投影到节点上以后，哪些节点能重新下载。失败的节点当场就可能有；停止的节点是停止后宿主接着收的那张
 * 没下下来（C4-28，宿主另推 run-download-held 叫画布再读一次）。还在跑的运行、输入已经变了的节点都不算：
 * 补回来的是当时那组输入出的图。同一次运行已经记着的（正在下、说过一句话）原样留着，换了运行的重新记。
 */
export function withRunDownloadRecoveries(
  current: ReadonlyMap<string, CanvasDownloadRecovery>,
  record: CanvasRunRecord,
  matchingNodeIds: ReadonlySet<string>,
): ReadonlyMap<string, CanvasDownloadRecovery> {
  let next: Map<string, CanvasDownloadRecovery> | null = null
  for (const node of record.nodes) {
    const offered = record.status !== 'running' && (node.state === 'failed' || node.state === 'cancelled') && node.recoverableDownload === true && matchingNodeIds.has(node.nodeId)
    const existing = current.get(node.nodeId)
    if (offered ? existing?.runId === record.runId : !existing) continue
    next ??= new Map(current)
    if (offered) next.set(node.nodeId, { runId: record.runId, offered: true })
    else next.delete(node.nodeId)
  }
  return next ?? current
}

/**
 * 点了以后宿主没补回来：说明换成宿主的原话，还能再点的留着按钮。busy 不走这里，它在横幅上说、节点照旧。
 */
export function downloadRecoveryAfterFailure(runId: string, result: Extract<CanvasImageDownloadRetryResult, { outcome: 'failed' }>): CanvasDownloadRecovery {
  return { runId, offered: result.retryable, note: result.message }
}

/** 宿主没按约定答（老宿主、桥报错）：照它的原话说，按钮留着，还能再点。 */
export function downloadRetryErrorResult(error: unknown): Extract<CanvasImageDownloadRetryResult, { outcome: 'failed' }> {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return { outcome: 'failed', message: message.trim() || '重新下载未成功，请检查网络后重试', retryable: true }
}

/** 宿主交回的东西形状不对时当成没补回来，不让一个坏回答把节点改成成功。 */
export function readDownloadRetryResult(value: unknown): CanvasImageDownloadRetryResult {
  if (value && typeof value === 'object') {
    const result = value as { outcome?: unknown; message?: unknown; retryable?: unknown }
    if (result.outcome === 'recovered') return { outcome: 'recovered' }
    if (result.outcome === 'busy' && typeof result.message === 'string' && result.message.trim()) return { outcome: 'busy', message: result.message }
    if (result.outcome === 'failed' && typeof result.message === 'string' && result.message.trim() && typeof result.retryable === 'boolean') {
      return { outcome: 'failed', message: result.message, retryable: result.retryable }
    }
  }
  return downloadRetryErrorResult(null)
}

/** 只投影这一个节点：同一次运行的别的节点（被它连累跳过的下游）留给客户自己再运行。 */
export function singleNodeRunRecord(record: CanvasRunRecord, nodeId: string): CanvasRunRecord {
  return { ...record, nodes: record.nodes.filter((node) => node.nodeId === nodeId) }
}

/** 宿主推来的 run-download-held，跟别的宿主回答一样先认形状；不是它或形状不对时为 null。 */
export function parseRunDownloadHeldEvent(value: unknown): Pick<CanvasRunDownloadHeldEvent, 'runId' | 'nodeId'> | null {
  if (!value || typeof value !== 'object') return null
  const event = value as { type?: unknown; version?: unknown; runId?: unknown; nodeId?: unknown }
  if (event.type !== 'run-download-held' || event.version !== 1) return null
  if (typeof event.runId !== 'string' || !event.runId || event.runId.length > 256) return null
  if (typeof event.nodeId !== 'string' || !event.nodeId || event.nodeId.length > 256) return null
  return { runId: event.runId, nodeId: event.nodeId }
}
