// 桌面 000f9131 的 canvas-v2/src/runtime/candidates.test.ts（#4）。内核由宿主记录尝试，
// 编辑器负责投影、切换和预检，这些用例直接走 App 使用的入口。
import { describe, expect, it } from 'vitest'
import type { CanvasRunCandidate, CanvasRunEvent, CanvasRunGraph, CanvasRunRecord, CanvasRunScope } from '../host'
import { currentNodeCandidates } from './current-batch-candidates'
import { completeImageBatchAttempts } from './image-candidate-batch'
import { mergeCanvasRunEvent } from './run-events'
import { buildCanvasRunPreflight } from './run-preflight'
import {
  dirtyCanvasNodeIds, markNodeAndDescendantsDirty, projectRunRecordToNodes, selectNodeCandidate,
  type ProjectableCanvasNode,
} from './run-projection'

const at = '2026-08-13T01:00:00Z'
const graph: CanvasRunGraph = {
  nodes: [
    { id: 'source', kind: 'prompt', definitionVersion: 1, data: { prompt: '海报', model: '' } },
    { id: 'generate', kind: 'image-generate', definitionVersion: 1, data: { prompt: '生成', model: 'gpt-image-2', imageCandidateCount: 2 } },
    { id: 'edit', kind: 'image-edit', definitionVersion: 1, data: { prompt: '调色', model: 'gpt-image-2' } },
    { id: 'standalone', kind: 'prompt', definitionVersion: 1, data: { prompt: '独立', model: '' } },
    { id: 'dependency', kind: 'prompt', definitionVersion: 1, data: { prompt: '加字', model: '' } },
    { id: 'merge', kind: 'image-edit', definitionVersion: 1, data: { prompt: '合成', model: 'gpt-image-2' } },
    { id: 'other', kind: 'prompt', definitionVersion: 1, data: { prompt: '无关', model: '' } },
  ],
  edges: [
    { id: 'a', source: 'source', sourceHandle: 'out:text', target: 'generate', targetHandle: 'in:text' },
    { id: 'b', source: 'generate', sourceHandle: 'out:image', target: 'edit', targetHandle: 'in:images' },
    { id: 'c', source: 'edit', sourceHandle: 'out:image', target: 'merge', targetHandle: 'in:images' },
    { id: 'd', source: 'dependency', sourceHandle: 'out:text', target: 'merge', targetHandle: 'in:text' },
  ],
}

function cleanNodes(): ProjectableCanvasNode[] {
  return graph.nodes.map(({ id, kind, data }) => ({ id, type: kind, data: { ...data, status: 'idle', dirty: false } }))
}

function candidate(index: number, attemptId: string): CanvasRunCandidate {
  const assetId = String(index).padStart(43, '0')
  return { candidateId: `candidate-${index}`, attemptId, createdAt: at, asset: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}` } }
}

function batch(): CanvasRunRecord {
  // 两张图各有自己的请求回执。切换候选和重放记录都不能给它们重新编号。
  return {
    version: 1, userId: 7, ownerId: 9, runId: 'run', graphRevision: 'rev', scope: { kind: 'to-node', nodeId: 'generate' },
    status: 'succeeded', createdAt: at, startedAt: at, completedAt: at, events: [],
    nodes: [{
      nodeId: 'generate', kind: 'image-generate', state: 'succeeded',
      attempts: ([1, 2] as const).map((index) => ({
        attemptId: `attempt-${index}`, fingerprint: 'hash', state: 'succeeded', imageBatch: { batchId: 'batch', index, count: 2 },
        startedAt: at, completedAt: at, durationMs: 10, cached: false, costQuota: 6, candidates: [candidate(index, `attempt-${index}`)],
      })),
    }],
  }
}

describe('candidate runtime state', () => {
  it('fixes the first output, switches to its sibling and preserves the choice on replay', () => {
    const record = batch()
    const projected = projectRunRecordToNodes(cleanNodes(), record)
    const owner = projected.find((node) => node.id === 'generate')!
    const current = currentNodeCandidates(owner.id, owner.type, owner.data)
    expect(current.map(({ candidateId, attemptId }) => [candidateId, attemptId])).toEqual([
      ['candidate-1', 'attempt-1'], ['candidate-2', 'attempt-2'],
    ])
    expect(owner.data).toMatchObject({ status: 'succeeded', dirty: false, selectedCandidateId: 'candidate-1', adoptedCandidateId: 'candidate-1', result: current[0].asset })
    const switched = selectNodeCandidate(projected, graph.edges, owner.id, current[1])
    const replayed = projectRunRecordToNodes(switched, record, graph.edges)
    const chosen = replayed.find((node) => node.id === owner.id)!.data
    expect(chosen).toMatchObject({ dirty: false, selectedCandidateId: 'candidate-2', adoptedCandidateId: 'candidate-2', result: current[1].asset, attemptCount: 2, costQuota: 12 })
    expect(currentNodeCandidates(owner.id, owner.type, chosen)).toEqual(current)
    expect([...dirtyCanvasNodeIds(switched)]).toEqual(['edit', 'merge'])
    expect(switched.filter((node) => node.id !== owner.id).every((node) => node.data.status === 'idle')).toBe(true)
    expect(record).toEqual(batch())
  })

  it('keeps the failed receipt terminal when an old running event arrives and a retry succeeds', () => {
    const record = batch()
    const [first, second] = record.nodes[0].attempts
    record.status = 'failed'
    record.nodes[0].state = 'failed'
    record.nodes[0].attempts = [{ ...first, imageBatch: undefined, state: 'failed', errorMessage: '请求失败', candidates: [], costQuota: 0 }]
    const event: CanvasRunEvent = { version: 1, type: 'node-state', runId: 'run', graphRevision: 'rev', sequence: 2, at, nodeId: 'generate', state: 'failed', attemptId: first.attemptId }
    const [failed] = mergeCanvasRunEvent([record], event)
    const originalReceipt = structuredClone(failed.nodes[0].attempts[0])
    expect(mergeCanvasRunEvent([failed], { ...event, sequence: 1, state: 'running' })[0]).toBe(failed)
    const before = projectRunRecordToNodes(cleanNodes(), failed)
    expect(before.find((node) => node.id === 'generate')!.data).toMatchObject({ status: 'failed', errorMessage: '请求失败', dirty: true, attemptCount: 1 })
    const retry = structuredClone(failed)
    retry.status = 'succeeded'
    retry.nodes[0].state = 'succeeded'
    retry.nodes[0].attempts.push({ ...second, imageBatch: undefined })
    const result = projectRunRecordToNodes(before, retry).find((node) => node.id === 'generate')!.data
    expect(result).toMatchObject({ status: 'succeeded', dirty: false, attemptCount: 2, selectedCandidateId: 'candidate-2' })
    expect(result.errorMessage).toBeUndefined()
    expect(retry.nodes[0].attempts[0]).toEqual(originalReceipt)
  })

  it('handles a repeated cancellation once and keeps the previous product and its siblings', () => {
    const projected = projectRunRecordToNodes(cleanNodes(), batch())
    const chosen = selectNodeCandidate(projected, [], 'generate', 'candidate-2')
    const retry = batch()
    retry.runId = 'retry'
    retry.status = 'running'
    retry.completedAt = undefined
    retry.nodes[0].state = 'queued'
    retry.nodes[0].attempts = []
    const queued = projectRunRecordToNodes(chosen, retry)
    expect(queued.find((node) => node.id === 'generate')!.data.status).toBe('queued')
    const event: CanvasRunEvent = { version: 1, type: 'node-state', runId: retry.runId, graphRevision: 'rev', at, sequence: 1, nodeId: 'generate', state: 'running' }
    const [running] = mergeCanvasRunEvent([retry], event)
    const live = projectRunRecordToNodes(queued, running)
    expect(live.find((node) => node.id === 'generate')!.data.status).toBe('running')
    const cancel = { ...event, sequence: 2, state: 'cancelled' as const }
    const [cancelled] = mergeCanvasRunEvent([running], cancel)
    expect(mergeCanvasRunEvent([cancelled], cancel)[0]).toBe(cancelled)
    // 内核将已取消的节点显示为失败并解释原因，保留上一次选中的产物。
    const stopped = projectRunRecordToNodes(live, cancelled).find((node) => node.id === 'generate')!.data
    expect(stopped).toMatchObject({ status: 'failed', errorMessage: '运行已取消', dirty: true, selectedCandidateId: 'candidate-2', result: candidate(2, 'attempt-2').asset })
    expect(stopped.runStartedAt).toBeUndefined()
    expect(stopped.candidates?.map((item) => item.candidateId)).toEqual(['candidate-1', 'candidate-2'])
  })

  it('marks only an edit and its descendants dirty without starting them', () => {
    const clean = cleanNodes()
    const edited = markNodeAndDescendantsDirty(clean, graph.edges, 'source', { prompt: '新版海报' })
    expect([...dirtyCanvasNodeIds(edited)]).toEqual(['source', 'generate', 'edit', 'merge'])
    expect(edited.every((node) => node.data.status === 'idle')).toBe(true)
    expect(edited.filter((node) => node.data.prompt === '新版海报').map((node) => node.id)).toEqual(['source'])
    expect(clean).toEqual(cleanNodes())
  })

  it('preflights all five scopes, including clean dependencies of dirty nodes and of downstream joins', () => {
    function preflight(scope: CanvasRunScope) {
      return buildCanvasRunPreflight({ graph, scope, imageGroup: 'provider', imageModels: ['gpt-image-2'], videoModels: [] })
    }
    const edited = markNodeAndDescendantsDirty(cleanNodes(), graph.edges, 'edit')
    const dirty = [...dirtyCanvasNodeIds(edited)]
    expect(dirty).toEqual(['edit', 'merge'])
    expect(preflight({ kind: 'all' }).selectedNodeIds).toEqual(graph.nodes.map((node) => node.id))
    expect(preflight({ kind: 'selection', nodeIds: ['generate', 'standalone'] }).selectedNodeIds).toEqual(['source', 'generate', 'standalone'])
    expect(preflight({ kind: 'to-node', nodeId: 'edit' }).selectedNodeIds).toEqual(['source', 'generate', 'edit'])
    for (const scope of [{ kind: 'dirty', nodeIds: dirty }, { kind: 'from-node', nodeId: 'generate' }] as const) {
      expect(preflight(scope)).toMatchObject({
        canStart: true, selectedNodeIds: ['source', 'generate', 'edit', 'dependency', 'merge'], paidRequestCount: 4,
      })
    }
  })

  it('rejects duplicate, empty and oversized candidate sets for batch reuse', () => {
    const node = batch().nodes[0]
    expect(completeImageBatchAttempts(node, 'hash', 2)).toEqual(node.attempts)
    const [first, second] = node.attempts
    const tooMany = Array.from({ length: 5 }, (_, i) => candidate(i + 2, second.attemptId))
    const duplicate = { ...second.candidates[0], candidateId: first.candidates[0].candidateId }
    for (const invalid of [[duplicate], [], tooMany]) {
      const attempts = [first, { ...second, candidates: invalid }]
      expect(completeImageBatchAttempts({ ...node, attempts }, 'hash', 2)).toBeNull()
    }
  })

  it('deduplicates by candidate ID before bounding the visible list to 16 without truncating the receipt', () => {
    const record = batch()
    const attempt = record.nodes[0].attempts[0]
    const outputs = Array.from({ length: 17 }, (_, i) => candidate(i + 1, attempt.attemptId))
    const duplicate = { ...outputs[16], candidateId: outputs[0].candidateId }
    record.nodes[0].attempts = [{ ...attempt, imageBatch: undefined, candidates: [outputs[0], duplicate, ...outputs.slice(1)] }]
    const owner = projectRunRecordToNodes(cleanNodes(), record).find((node) => node.id === 'generate')!
    expect(owner.data.candidateAssetIds).toEqual(outputs.slice(0, 16).map((item) => item.asset.assetId))
    expect(currentNodeCandidates(owner.id, owner.type, owner.data)).toEqual(outputs.slice(0, 16))
    expect(record.nodes[0].attempts[0].candidates).toHaveLength(18)
  })
})
