import { readFileSync } from 'node:fs'
import * as ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import type { CanvasImageDownloadRetryResult, CanvasRunGraph, CanvasRunRecord } from '../host'
import type { WorkflowNode } from '../model'
import { matchingCanvasRunNodeIds, matchingRunRecordNodes } from './run-input-matching'
import { autoFixedDownstreamNodeIds, projectRunRecordToNodes } from './run-projection'
import {
  downloadRecoveredNotice,
  downloadRecoveryAfterFailure,
  downloadRetryErrorResult,
  readDownloadRetryResult,
  singleNodeRunRecord,
  type CanvasDownloadRecovery,
} from './download-recovery'

const source = ts.createSourceFile('App.tsx', readFileSync(new URL('../App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const callbacks = new Map<string, string>()
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useCallback') callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source))
  ts.forEachChild(node, visit)
}
visit(source)
function actual<T>(name: string, environment: Record<string, unknown>): T {
  const expression = callbacks.get(name)
  if (!expression) throw new Error(`Missing App callback ${name}`)
  const code = ts.transpileModule(`return (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(environment), code)(...Object.values(environment)) as T
}

const at = '2026-12-01T10:00:00.000Z'
const picture = { kind: 'image' as const, assetId: 'n'.repeat(43), localUrl: `xingmang-asset://image/${'n'.repeat(43)}`, mimeType: 'image/png' }
const failedMessage = '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成'

function workflowNode(id: string, kind: WorkflowNode['kind'], prompt: string, status: WorkflowNode['data']['status']): WorkflowNode {
  return { id, kind, position: { x: 0, y: 0 }, data: { prompt, model: 'gpt-image-2', status, ...(status === 'failed' ? { errorMessage: failedMessage, dirty: true } : {}) } }
}

// The App reads its run graph from the canvas; here a node's prompt is all of its inputs.
function toCanvasRunGraph(nodes: WorkflowNode[]): CanvasRunGraph {
  return { nodes: nodes.map((node) => ({ id: node.id, kind: node.kind, definitionVersion: 1, data: { prompt: node.data.prompt, model: node.data.model } })), edges: [] }
}

function runRecord(recovered: boolean, runId = 'run-1'): CanvasRunRecord {
  return {
    version: 1, userId: 7, ownerId: 7, projectId: 'project-1', runId, graphRevision: 'graph-1', scope: { kind: 'all' },
    status: recovered ? 'succeeded' : 'partial', createdAt: at, startedAt: at, completedAt: at, events: [],
    nodes: [
      {
        nodeId: 'image', kind: 'image-generate', state: recovered ? 'succeeded' : 'failed',
        ...(recovered ? {} : { errorMessage: failedMessage, recoverableDownload: true as const }),
        attempts: [{
          attemptId: 'attempt-1', fingerprint: 'f'.repeat(64), state: recovered ? 'succeeded' : 'failed', cached: false, startedAt: at, completedAt: at, durationMs: 1,
          candidates: recovered ? [{ candidateId: 'candidate-new', attemptId: 'attempt-1', createdAt: at, asset: picture }] : [],
        }],
      },
      { nodeId: 'after', kind: 'image-edit', state: 'skipped', attempts: [], errorMessage: '上游节点未成功，已跳过' },
    ],
  }
}

function fixture(options: { answer?: () => Promise<unknown>; listed?: () => CanvasRunRecord[]; recovery?: CanvasDownloadRecovery } = {}) {
  let nodes: WorkflowNode[] = [workflowNode('image', 'image-generate', '一只猫', 'failed'), workflowNode('after', 'image-edit', '换成夜景', 'failed')]
  let dirtyNodeIds = new Set(['image', 'after'])
  let banner: string | null = null
  const submitted = toCanvasRunGraph(nodes)
  const downloadRecoveriesRef: { current: ReadonlyMap<string, CanvasDownloadRecovery> } = { current: new Map([['image', options.recovery ?? { runId: 'run-1', offered: true }]]) }
  const recoveryInputGraphsRef = { current: new Map([['run-1', submitted]]) }
  const replaceDownloadRecoveries = vi.fn((next: ReadonlyMap<string, CanvasDownloadRecovery>) => { downloadRecoveriesRef.current = next })
  const retryImageDownload = vi.fn(options.answer ?? (async (): Promise<CanvasImageDownloadRetryResult> => ({ outcome: 'recovered' })))
  const listRuns = vi.fn(async () => (options.listed ?? (() => [runRecord(true)]))())
  const graphRef = { current: { nodes, edges: [] } }
  const setNodes = vi.fn((update: (current: WorkflowNode[]) => WorkflowNode[]) => { nodes = update(nodes); graphRef.current = { ...graphRef.current, nodes } })
  const setDirtyNodeIds = vi.fn((update: (ids: Set<string>) => Set<string>) => { dirtyNodeIds = update(dirtyNodeIds) })
  const setBanner = vi.fn((value: string | null) => { banner = value })
  const refreshAssets = vi.fn(), refreshRuns = vi.fn()
  const environment = {
    downloadRecoveriesRef, recoveryInputGraphsRef, replaceDownloadRecoveries,
    window: { xingmangCanvasHost: { retryImageDownload, listRuns } },
    projectCanRunRef: { current: true }, projectTransitionRef: { current: false }, projectEpochRef: { current: 1 }, activeProjectIdRef: { current: 'project-1' },
    readDownloadRetryResult, downloadRetryErrorResult, downloadRecoveryAfterFailure, downloadRecoveredNotice, singleNodeRunRecord,
    graphRef, matchingCanvasRunNodeIds, toCanvasRunGraph, confirmedRunGroups: () => ({}), nodeSourceCatalogRef: { current: {} },
    setNodes, projectRunRecordToNodes, setDirtyNodeIds, autoFixedDownstreamNodeIds, matchingRunRecordNodes, setBanner,
    refreshAssets, refreshRunsRef: { current: refreshRuns },
  }
  const retry = actual<(nodeId: string) => Promise<void>>('retryImageDownload', environment)
  return {
    ...environment, retry, retryImageDownload, listRuns, refreshAssets, refreshRuns,
    nodes: () => nodes, node: (id: string) => nodes.find((node) => node.id === id)!, dirtyNodeIds: () => dirtyNodeIds, banner: () => banner,
    recovery: () => downloadRecoveriesRef.current.get('image'),
    edit(prompt: string) { nodes = nodes.map((node) => node.id === 'image' ? { ...node, data: { ...node.data, prompt } } : node); graphRef.current = { ...graphRef.current, nodes } },
  }
}

describe('actual App 重新下载', () => {
  it('puts the picture on only that node, takes the button away and says where it was saved', async () => {
    const f = fixture()
    await f.retry('image')
    expect(f.retryImageDownload).toHaveBeenCalledExactlyOnceWith({ runId: 'run-1', nodeId: 'image' })
    expect(f.node('image').data).toMatchObject({ status: 'succeeded', result: picture, dirty: false })
    expect(f.node('image').data.errorMessage).toBeUndefined()
    // The node it held back stays waiting for its own run.
    expect(f.node('after').data).toMatchObject({ status: 'failed', errorMessage: failedMessage })
    expect(f.dirtyNodeIds().has('image')).toBe(false)
    expect(f.dirtyNodeIds().has('after')).toBe(true)
    expect(f.recovery()).toBeUndefined()
    expect(f.banner()).toBe('图片已重新下载，并已保存到素材库')
    expect(f.refreshAssets).toHaveBeenCalledOnce()
    expect(f.refreshRuns).toHaveBeenCalledOnce()
  })

  it('says it is downloading while the host works and ignores a second press', async () => {
    let answer!: (value: CanvasImageDownloadRetryResult) => void
    const f = fixture({ answer: () => new Promise((resolve) => { answer = resolve }) })
    const first = f.retry('image')
    expect(f.recovery()).toEqual({ runId: 'run-1', offered: true, busy: true })
    await f.retry('image')
    expect(f.retryImageDownload).toHaveBeenCalledOnce()
    answer({ outcome: 'recovered' })
    await first
    expect(f.recovery()).toBeUndefined()
  })

  it('keeps the button with the host words after a try that can be repeated, and leaves the node alone', async () => {
    const f = fixture({ answer: async () => ({ outcome: 'failed', message: '重新下载未成功，请检查网络后重试', retryable: true }), listed: () => [runRecord(false)] })
    await f.retry('image')
    expect(f.recovery()).toEqual({ runId: 'run-1', offered: true, note: '重新下载未成功，请检查网络后重试' })
    expect(f.setNodes).not.toHaveBeenCalled()
    expect(f.node('image').data).toMatchObject({ status: 'failed', errorMessage: failedMessage })
    expect(f.banner()).toBeNull()
  })

  it('takes the button away and leaves only the words once the link has expired', async () => {
    const f = fixture({ answer: async () => ({ outcome: 'failed', message: '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对', retryable: false }), listed: () => [runRecord(false)] })
    await f.retry('image')
    expect(f.recovery()).toEqual({ runId: 'run-1', offered: false, note: '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对' })
  })

  it('shows pictures a batch got back before the next one failed', async () => {
    const f = fixture({ answer: async () => ({ outcome: 'failed', message: '重新下载未成功，请检查网络后重试', retryable: true }), listed: () => {
      const record = runRecord(false)
      record.nodes[0].attempts[0].candidates = [{ candidateId: 'candidate-first', attemptId: 'attempt-1', createdAt: at, asset: picture }]
      return [record]
    } })
    await f.retry('image')
    expect(f.node('image').data.candidates?.map((candidate) => candidate.candidateId)).toEqual(['candidate-first'])
    expect(f.node('image').data.status).toBe('failed')
    expect(f.recovery()).toMatchObject({ offered: true, note: '重新下载未成功，请检查网络后重试' })
  })

  it('tells the customer to wait in the banner while another node of the run is still going', async () => {
    const f = fixture({ answer: async () => ({ outcome: 'busy', message: '请等待当前运行结束后再重新下载' }) })
    await f.retry('image')
    expect(f.banner()).toBe('请等待当前运行结束后再重新下载')
    expect(f.recovery()).toEqual({ runId: 'run-1', offered: true })
    expect(f.listRuns).not.toHaveBeenCalled()
  })

  it('treats a bridge error as a try that can be repeated, in its own words', async () => {
    const f = fixture({ answer: async () => { throw new Error('登录账号已变化，无法重新下载该图片') }, listed: () => [runRecord(false)] })
    await f.retry('image')
    expect(f.recovery()).toEqual({ runId: 'run-1', offered: true, note: '登录账号已变化，无法重新下载该图片' })
  })

  it('keeps a recovered picture as a candidate when the node inputs changed since the run', async () => {
    const f = fixture()
    f.edit('一只狗')
    await f.retry('image')
    expect(f.node('image').data.status).not.toBe('succeeded')
    expect(f.node('image').data.result).toBeUndefined()
    expect(f.node('image').data.candidates?.map((candidate) => candidate.candidateId)).toEqual(['candidate-new'])
    expect(f.dirtyNodeIds().has('image')).toBe(true)
  })

  it('does not put an old run on a node that ran again while the host was downloading', async () => {
    let answer!: (value: CanvasImageDownloadRetryResult) => void
    const f = fixture({ answer: () => new Promise((resolve) => { answer = resolve }) })
    const pending = f.retry('image')
    f.downloadRecoveriesRef.current = new Map([['image', { runId: 'run-2', offered: true }]])
    answer({ outcome: 'recovered' })
    await pending
    expect(f.setNodes).not.toHaveBeenCalled()
    expect(f.recovery()).toEqual({ runId: 'run-2', offered: true })
  })

  it('drops the answer after the project changed', async () => {
    let answer!: (value: CanvasImageDownloadRetryResult) => void
    const f = fixture({ answer: () => new Promise((resolve) => { answer = resolve }) })
    const pending = f.retry('image')
    f.projectEpochRef.current += 1
    answer({ outcome: 'recovered' })
    await pending
    expect(f.listRuns).not.toHaveBeenCalled()
    expect(f.banner()).toBeNull()
  })

  it('does nothing for a node without a button, a project that cannot run or a host without the method', async () => {
    const expired = fixture({ recovery: { runId: 'run-1', offered: false, note: '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对' } })
    await expired.retry('image')
    await expired.retry('after')
    expect(expired.retryImageDownload).not.toHaveBeenCalled()
    const readOnly = fixture()
    readOnly.projectCanRunRef.current = false
    await readOnly.retry('image')
    expect(readOnly.retryImageDownload).not.toHaveBeenCalled()
    const oldHost = fixture()
    oldHost.window.xingmangCanvasHost = { listRuns: oldHost.listRuns } as never
    await oldHost.retry('image')
    expect(oldHost.retryImageDownload).not.toHaveBeenCalled()
  })
})
