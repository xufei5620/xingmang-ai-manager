import { describe, expect, it } from 'vitest'
import type { CanvasRunAttempt, CanvasRunCandidate, CanvasRunRecord } from './canvas-run-contract'
import {
  applyRecoveredImageDownload,
  canvasRunImageRequestId,
  canvasRunRecoveredCandidates,
  heldImageDownloadAttempts,
  markRecoverableImageDownloads,
} from './canvas-run-download-recovery'

const at = '2026-12-01T10:00:00.000Z'

function attempt(attemptId: string, state: CanvasRunAttempt['state'], index?: 1 | 2 | 3, count?: 2 | 3): CanvasRunAttempt {
  return {
    attemptId,
    fingerprint: 'f'.repeat(64),
    state,
    startedAt: at,
    completedAt: at,
    durationMs: 1,
    cached: false,
    candidates: state === 'succeeded' ? [candidate(attemptId, `${attemptId}-picture`)] : [],
    ...(state === 'failed' ? { errorMessage: '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成' } : {}),
    costQuota: 100,
    group: '图片模型',
    model: 'gpt-image-2',
    ...(index && count ? { imageBatch: { batchId: 'batch-1', index, count } } : {}),
  }
}

function candidate(attemptId: string, name: string): CanvasRunCandidate {
  const assetId = name.padEnd(43, 'x').slice(0, 43)
  return { candidateId: `candidate-${name}`, attemptId, createdAt: at, asset: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' } }
}

function run(attempts: CanvasRunAttempt[], errorMessage: string, status: CanvasRunRecord['status'] = 'partial'): CanvasRunRecord {
  return {
    version: 1,
    userId: 7,
    ownerId: 9,
    runId: 'run-1',
    graphRevision: 'revision-1',
    scope: { kind: 'all' },
    status,
    createdAt: at,
    startedAt: at,
    completedAt: at,
    outcome: { succeeded: ['prompt'], failed: ['image'], skipped: ['after'], cancelled: [], cached: [] },
    nodes: [
      { nodeId: 'prompt', kind: 'text', state: 'succeeded', attempts: [] },
      { nodeId: 'image', kind: 'image-generate', state: 'failed', attempts, errorMessage },
      { nodeId: 'after', kind: 'image-edit', state: 'skipped', attempts: [], errorMessage: '上游节点未成功，已跳过' },
    ],
    events: [{ version: 1, type: 'run-terminal', runId: 'run-1', graphRevision: 'revision-1', sequence: 12, at, status: 'partial', outcome: { succeeded: ['prompt'], failed: ['image'], skipped: ['after'], cancelled: [], cached: [] } }],
  }
}

describe('canvas run download recovery', () => {
  it('finds only failed picture attempts of a finished run whose link is held', () => {
    const held = new Set([canvasRunImageRequestId('a-1')])
    const record = run([attempt('a-1', 'failed')], '图片已生成但下载失败')
    expect(heldImageDownloadAttempts(record, 'image', (id) => held.has(id)).map((entry) => entry.attemptId)).toEqual(['a-1'])
    expect(heldImageDownloadAttempts(record, 'prompt', () => true)).toEqual([])
    expect(heldImageDownloadAttempts(record, 'after', () => true)).toEqual([])
    expect(heldImageDownloadAttempts({ ...record, status: 'running' }, 'image', () => true)).toEqual([])
    expect(heldImageDownloadAttempts(record, 'image', () => false)).toEqual([])
  })

  it('marks only the listed copy and drops a mark that came from anywhere else', () => {
    const record = run([attempt('a-1', 'failed')], '图片已生成但下载失败')
    record.nodes[2] = { ...record.nodes[2], recoverableDownload: true }
    const marked = markRecoverableImageDownloads(record, (id) => id === canvasRunImageRequestId('a-1'))
    expect(marked.nodes.map((node) => node.recoverableDownload)).toEqual([undefined, true, undefined])
    expect(record.nodes[1]).not.toHaveProperty('recoverableDownload')
  })

  it('turns a one-picture node into a success and settles the run', () => {
    const record = run([attempt('a-1', 'failed')], '图片已生成但下载失败')
    const candidates = canvasRunRecoveredCandidates(record.nodes[1].attempts[0], [
      { assetId: 'n'.repeat(43), localUrl: `xingmang-asset://image/${'n'.repeat(43)}`, mimeType: 'image/webp', fileName: 'n.webp', width: 640, height: 480, revisedPrompt: '改写' },
    ], at, () => 'candidate-new')
    expect(candidates).toEqual([{ candidateId: 'candidate-new', attemptId: 'a-1', createdAt: at, group: '图片模型', model: 'gpt-image-2', asset: { kind: 'image', assetId: 'n'.repeat(43), localUrl: `xingmang-asset://image/${'n'.repeat(43)}`, mimeType: 'image/webp', width: 640, height: 480 } }])

    const result = applyRecoveredImageDownload(record, 'image', 'a-1', candidates, at)

    expect(result.changed).toBe(true)
    expect(record.nodes[1]).toMatchObject({ state: 'succeeded', attempts: [{ state: 'succeeded', candidates }] })
    expect(record.nodes[1]).not.toHaveProperty('errorMessage')
    expect(record.nodes[1].attempts[0]).not.toHaveProperty('errorMessage')
    // Downstream nodes were skipped by the failure and stay skipped until run again.
    expect(record.outcome).toEqual({ succeeded: ['prompt', 'image'], failed: [], skipped: ['after'], cancelled: [], cached: [] })
    expect(record.status).toBe('succeeded')
    expect(result.event).toEqual({ version: 1, type: 'node-state', runId: 'run-1', graphRevision: 'revision-1', sequence: 13, at, nodeId: 'image', state: 'succeeded', attemptId: 'a-1', fingerprint: 'f'.repeat(64), candidateIds: ['candidate-new'], costQuota: 100 })
    expect(record.events.at(-1)).toEqual(result.event)
  })

  it('keeps a batch failed until every picture is back, with the count put right', () => {
    const record = run([attempt('a-1', 'succeeded', 1, 3), attempt('a-2', 'failed', 2, 3), attempt('a-3', 'failed', 3, 3)], '本次需生成 3 张，已生成 1 张，2 张未生成：图片已生成但下载失败')

    const first = applyRecoveredImageDownload(record, 'image', 'a-2', [candidate('a-2', 'second')], at)
    expect(first).toEqual({ changed: true })
    expect(record.nodes[1]).toMatchObject({ state: 'failed', errorMessage: expect.stringMatching(/^本次需生成 3 张，已生成 2 张，1 张未生成：图片已生成但下载失败/) })
    expect(record.status).toBe('partial')

    const second = applyRecoveredImageDownload(record, 'image', 'a-3', [candidate('a-3', 'third')], at)
    expect(second.event).toMatchObject({ state: 'succeeded', attemptId: 'a-3', candidateIds: ['candidate-a-1-picture', 'candidate-second', 'candidate-third'], costQuota: 300 })
    expect(record.nodes[1].state).toBe('succeeded')
    expect(record.status).toBe('succeeded')
  })

  it('offers the picture still coming in after a stop that did not download, with the not-downloaded sentence', () => {
    const record = run([attempt('a-1', 'cancelled')], '', 'cancelled')
    record.nodes[1] = { nodeId: 'image', kind: 'image-generate', state: 'cancelled', attempts: record.nodes[1].attempts }
    record.outcome = { succeeded: ['prompt'], failed: [], skipped: [], cancelled: ['image', 'after'], cached: [] }
    record.nodes[2] = { nodeId: 'after', kind: 'image-edit', state: 'cancelled', attempts: [] }
    const held = (id: string) => id === canvasRunImageRequestId('a-1')

    expect(heldImageDownloadAttempts(record, 'image', held).map((entry) => entry.attemptId)).toEqual(['a-1'])
    expect(heldImageDownloadAttempts(record, 'image', () => false)).toEqual([])
    const marked = markRecoverableImageDownloads(record, held)
    expect(marked.nodes[1]).toMatchObject({ state: 'cancelled', recoverableDownload: true, errorMessage: '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成' })
    expect(marked.nodes[2]).toEqual(record.nodes[2])
    expect(record.nodes[1]).not.toHaveProperty('errorMessage')
    expect(markRecoverableImageDownloads(record, () => false).nodes[1]).not.toHaveProperty('errorMessage')

    const result = applyRecoveredImageDownload(record, 'image', 'a-1', [candidate('a-1', 'back')], at)
    expect(result.event).toMatchObject({ type: 'node-state', nodeId: 'image', state: 'succeeded', attemptId: 'a-1', candidateIds: ['candidate-back'] })
    expect(record.nodes[1]).toMatchObject({ state: 'succeeded', attempts: [{ state: 'succeeded' }] })
    expect(record.outcome).toEqual({ succeeded: ['prompt', 'image'], failed: [], skipped: [], cancelled: ['after'], cached: [] })
  })

  it('keeps a stopped batch stopped, without a count sentence, until every picture is back', () => {
    const record = run([attempt('a-1', 'succeeded', 1, 2), attempt('a-2', 'cancelled', 2, 2)], '', 'cancelled')
    record.nodes[1] = { nodeId: 'image', kind: 'image-generate', state: 'cancelled', attempts: record.nodes[1].attempts }
    expect(applyRecoveredImageDownload(record, 'image', 'a-2', [candidate('a-2', 'second')], at).event).toMatchObject({ state: 'succeeded', candidateIds: ['candidate-a-1-picture', 'candidate-second'] })
    expect(record.nodes[1].state).toBe('succeeded')

    const twoOfThree = run([attempt('a-1', 'succeeded', 1, 3), attempt('a-2', 'cancelled', 2, 3), attempt('a-3', 'cancelled', 3, 3)], '', 'cancelled')
    twoOfThree.nodes[1] = { nodeId: 'image', kind: 'image-generate', state: 'cancelled', attempts: twoOfThree.nodes[1].attempts }
    expect(applyRecoveredImageDownload(twoOfThree, 'image', 'a-2', [candidate('a-2', 'second')], at)).toEqual({ changed: true })
    expect(twoOfThree.nodes[1].state).toBe('cancelled')
    expect(twoOfThree.nodes[1]).not.toHaveProperty('errorMessage')
  })

  it('changes nothing for an attempt that is no longer failed, unknown or got no picture', () => {
    const record = run([attempt('a-1', 'failed')], '图片已生成但下载失败')
    const before = structuredClone(record)
    expect(applyRecoveredImageDownload(record, 'image', 'a-1', [], at)).toEqual({ changed: false })
    expect(applyRecoveredImageDownload(record, 'image', 'missing', [candidate('missing', 'x')], at)).toEqual({ changed: false })
    expect(applyRecoveredImageDownload(record, 'prompt', 'a-1', [candidate('a-1', 'x')], at)).toEqual({ changed: false })
    expect(record).toEqual(before)
  })
})
