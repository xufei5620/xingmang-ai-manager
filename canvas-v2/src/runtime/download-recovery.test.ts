import { describe, expect, it } from 'vitest'
import type { CanvasRunRecord } from '../host'
import {
  downloadRecoveryAfterFailure,
  downloadRetryErrorResult,
  parseRunDownloadHeldEvent,
  readDownloadRetryResult,
  singleNodeRunRecord,
  withRunDownloadRecoveries,
  type CanvasDownloadRecovery,
} from './download-recovery'

const at = '2026-12-01T10:00:00.000Z'

function run(runId: string, overrides: { status?: CanvasRunRecord['status'] } = {}, imageNode: Partial<CanvasRunRecord['nodes'][number]> = {}): CanvasRunRecord {
  return {
    version: 1,
    userId: 7,
    ownerId: 7,
    runId,
    graphRevision: 'revision-1',
    scope: { kind: 'all' },
    createdAt: at,
    startedAt: at,
    outcome: { succeeded: ['prompt'], failed: ['image'], skipped: ['after'], cancelled: [], cached: [] },
    nodes: [
      { nodeId: 'prompt', kind: 'text', state: 'succeeded', attempts: [] },
      { nodeId: 'image', kind: 'image-generate', state: 'failed', attempts: [], errorMessage: '图片已生成但下载失败', recoverableDownload: true, ...imageNode },
      { nodeId: 'after', kind: 'image-edit', state: 'skipped', attempts: [], errorMessage: '上游节点未成功，已跳过' },
    ],
    events: [],
    status: overrides.status ?? 'partial',
  }
}

const everyNode = new Set(['prompt', 'image', 'after'])

describe('canvas download recovery', () => {
  it('offers 重新下载 only on a failed node the host marked, once the run has finished and its inputs still match', () => {
    const empty = new Map<string, CanvasDownloadRecovery>()
    expect([...withRunDownloadRecoveries(empty, run('run-1'), everyNode)]).toEqual([['image', { runId: 'run-1', offered: true }]])
    expect(withRunDownloadRecoveries(empty, run('run-1', { status: 'running' }), everyNode)).toBe(empty)
    expect(withRunDownloadRecoveries(empty, run('run-1'), new Set(['prompt', 'after']))).toBe(empty)
    expect(withRunDownloadRecoveries(empty, run('run-1', {}, { recoverableDownload: undefined }), everyNode)).toBe(empty)
    expect(withRunDownloadRecoveries(empty, run('run-1', {}, { state: 'succeeded' }), everyNode)).toBe(empty)
  })

  // 桌面复查第 4 块 C4-28：停止后宿主接着收的那张没下下来，停止的节点也放「重新下载」。
  it('offers 重新下载 on a stopped node the host marked after its picture did not download', () => {
    const empty = new Map<string, CanvasDownloadRecovery>()
    const stopped = run('run-1', { status: 'cancelled' }, { state: 'cancelled' })
    expect([...withRunDownloadRecoveries(empty, stopped, everyNode)]).toEqual([['image', { runId: 'run-1', offered: true }]])
    expect(withRunDownloadRecoveries(empty, run('run-1', { status: 'cancelled' }, { state: 'cancelled', recoverableDownload: undefined }), everyNode)).toBe(empty)
    expect(withRunDownloadRecoveries(empty, run('run-1', {}, { state: 'skipped' }), everyNode)).toBe(empty)
  })

  it('reads the host notice of a stopped picture to download again only when it has that shape', () => {
    const event = { version: 1, type: 'run-download-held', runId: 'run-1', graphRevision: 'revision-1', sequence: 13, at, nodeId: 'image' }
    expect(parseRunDownloadHeldEvent(event)).toEqual({ runId: 'run-1', nodeId: 'image' })
    expect(parseRunDownloadHeldEvent({ ...event, type: 'run-charge' })).toBeNull()
    expect(parseRunDownloadHeldEvent({ ...event, version: 2 })).toBeNull()
    expect(parseRunDownloadHeldEvent({ ...event, nodeId: '' })).toBeNull()
    expect(parseRunDownloadHeldEvent({ ...event, runId: 'r'.repeat(257) })).toBeNull()
    expect(parseRunDownloadHeldEvent(null)).toBeNull()
  })

  it('keeps what the same run already says and starts over for another run of the node', () => {
    const said = new Map<string, CanvasDownloadRecovery>([['image', { runId: 'run-1', offered: true, note: '重新下载未成功，请检查网络后重试' }]])
    expect(withRunDownloadRecoveries(said, run('run-1'), everyNode)).toBe(said)
    expect(withRunDownloadRecoveries(said, run('run-2'), everyNode).get('image')).toEqual({ runId: 'run-2', offered: true })
  })

  it('takes the button away when the node runs again or the run no longer offers it', () => {
    const offered = new Map<string, CanvasDownloadRecovery>([['image', { runId: 'run-1', offered: true }], ['elsewhere', { runId: 'run-0', offered: true }]])
    expect([...withRunDownloadRecoveries(offered, run('run-2', { status: 'running' }, { state: 'running', recoverableDownload: undefined }), everyNode).keys()]).toEqual(['elsewhere'])
    expect([...withRunDownloadRecoveries(offered, run('run-1', { status: 'succeeded' }, { state: 'succeeded', recoverableDownload: undefined }), everyNode).keys()]).toEqual(['elsewhere'])
    // A run that does not include the node leaves its button alone.
    const other: CanvasRunRecord = { ...run('run-3'), nodes: [{ nodeId: 'prompt', kind: 'text', state: 'succeeded', attempts: [] }] }
    expect(withRunDownloadRecoveries(offered, other, everyNode)).toBe(offered)
  })

  it('keeps the button only while the host says another try can work, in the host words', () => {
    expect(downloadRecoveryAfterFailure('run-1', { outcome: 'failed', message: '重新下载未成功，请检查网络后重试', retryable: true })).toEqual({ runId: 'run-1', offered: true, note: '重新下载未成功，请检查网络后重试' })
    expect(downloadRecoveryAfterFailure('run-1', { outcome: 'failed', message: '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对', retryable: false })).toEqual({ runId: 'run-1', offered: false, note: '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对' })
  })

  it('treats a bridge error or an answer of the wrong shape as a try that can be repeated', () => {
    expect(downloadRetryErrorResult(new Error('登录账号已变化，无法重新下载该图片'))).toEqual({ outcome: 'failed', message: '登录账号已变化，无法重新下载该图片', retryable: true })
    expect(downloadRetryErrorResult('  ')).toEqual({ outcome: 'failed', message: '重新下载未成功，请检查网络后重试', retryable: true })
    expect(readDownloadRetryResult({ outcome: 'recovered', extra: true })).toEqual({ outcome: 'recovered' })
    expect(readDownloadRetryResult({ outcome: 'busy', message: '请等待当前运行结束后再重新下载' })).toEqual({ outcome: 'busy', message: '请等待当前运行结束后再重新下载' })
    expect(readDownloadRetryResult({ outcome: 'failed', message: '下载链接已失效', retryable: false })).toEqual({ outcome: 'failed', message: '下载链接已失效', retryable: false })
    for (const value of [null, 'recovered', { outcome: 'busy', message: ' ' }, { outcome: 'failed', message: 'x' }, { outcome: 'succeeded' }]) {
      expect(readDownloadRetryResult(value)).toEqual({ outcome: 'failed', message: '重新下载未成功，请检查网络后重试', retryable: true })
    }
  })

  it('projects only the node that was downloaded again', () => {
    const record = run('run-1')
    expect(singleNodeRunRecord(record, 'image').nodes.map((node) => node.nodeId)).toEqual(['image'])
    expect(record.nodes).toHaveLength(3)
  })
})
