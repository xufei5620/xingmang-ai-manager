import type {
  CanvasRunAsset,
  CanvasRunAttempt,
  CanvasRunCandidate,
  CanvasRunNodeEvent,
  CanvasRunNodeKind,
  CanvasRunRecord,
} from './canvas-run-contract'
import { canvasRunContractVersion } from './canvas-run-contract'
import { appendCanvasRunTimelineEvent, canvasImageBatchFailureMessage, canvasRunOutcomeOf, canvasRunStatusOf } from './canvas-run-engine'
import { aiImageDownloadMessages } from './ai-image-download-messages'
import type { GeneratedAiAsset } from './ai-image-service'

/**
 * 画布出图扣过费、照链接没下下来的那几张，客户点「重新下载」时把图补回运行记录（yoyo 2026-12-01 要已知问题都进
 * 0.2.25；服务端 11-26 建议报错时留着链接、给一个「重新下载」按钮）。
 *
 * 链接只在生图服务的内存里，按这次出图的请求号记着；运行记录里只有尝试编号，请求号由它拼出来，跟节点执行器
 * 交给生图服务的是同一个。补回以后，这个节点在运行记录里就跟当时下成了一样：页面重新读一次记录就看到图，
 * 下次运行命中缓存，不再扣费。
 */

/** 会走生图服务、可能拿回链接的节点。 */
const pictureNodeKinds: ReadonlySet<CanvasRunNodeKind> = new Set(['image', 'image-generate', 'image-edit'])

/** 节点执行器交给生图服务的请求号；「重新下载」按它找回记着的链接。 */
export function canvasRunImageRequestId(attemptId: string): string {
  return `canvas-run:${attemptId}`
}

/**
 * 没下下来的那几次尝试记成什么：当场没下下来的是失败；点了停止、请求已经发出去的那张在后台接着收（生图服务的
 * finishDispatchedAfterStop），运行记录里早已记成停止，收到了却没下下来时链接同样记着（复查第 4 块 C4-28）。
 */
const unfinishedStates: ReadonlySet<string> = new Set(['failed', 'cancelled'])

/** 运行结束后这个节点没下下来、链接还记着的那几次尝试；还在跑的运行一律没有。 */
export function heldImageDownloadAttempts(
  run: CanvasRunRecord,
  nodeId: string,
  isHeld: (requestId: string) => boolean,
): CanvasRunAttempt[] {
  if (run.status === 'running') return []
  const node = run.nodes.find((entry) => entry.nodeId === nodeId)
  if (!node || !unfinishedStates.has(node.state) || !pictureNodeKinds.has(node.kind)) return []
  return node.attempts.filter((attempt) => unfinishedStates.has(attempt.state) && isHeld(canvasRunImageRequestId(attempt.attemptId)))
}

/**
 * 给页面看的那份记录：链接还记着的节点标上 recoverableDownload，页面据此放「重新下载」。停止的节点自己没有
 * 报错的话，另配上当场没下下来时那句，免得按钮上面写「运行已取消」。
 * 只加在读出去的副本上，运行记录文件里从来没有它：重开星芒以后链接就不在了。
 */
export function markRecoverableImageDownloads(run: CanvasRunRecord, isHeld: (requestId: string) => boolean): CanvasRunRecord {
  return {
    ...run,
    nodes: run.nodes.map((node) => {
      const { recoverableDownload: _fromFile, ...rest } = node
      if (heldImageDownloadAttempts(run, node.nodeId, isHeld).length === 0) return rest
      return {
        ...rest,
        ...(rest.state === 'cancelled' && !rest.errorMessage ? { errorMessage: aiImageDownloadMessages.failed } : {}),
        recoverableDownload: true as const,
      }
    }),
  }
}

export function canvasRunRecoveredCandidates(
  attempt: CanvasRunAttempt,
  assets: readonly GeneratedAiAsset[],
  createdAt: string,
  randomUUID: () => string,
): CanvasRunCandidate[] {
  return assets.map((asset) => ({
    candidateId: randomUUID(),
    attemptId: attempt.attemptId,
    createdAt,
    asset: recoveredRunAsset(asset),
    ...(attempt.group ? { group: attempt.group } : {}),
    ...(attempt.model ? { model: attempt.model } : {}),
  }))
}

function recoveredRunAsset(asset: GeneratedAiAsset): CanvasRunAsset {
  return {
    kind: 'image',
    assetId: asset.assetId,
    localUrl: asset.localUrl,
    mimeType: asset.mimeType,
    ...(asset.width ? { width: asset.width } : {}),
    ...(asset.height ? { height: asset.height } : {}),
  }
}

/**
 * 把补回来的图写进那次尝试，再按引擎的规矩重算节点和整次运行的结果。一组几张里还有没补回的，节点照旧失败
 * （停止的照旧停止），失败的只把「已生成几张」那句话改对。节点因此成功时，往记录的时间线上加一条 node-state，
 * 并把它交回去。changed 为 false 时什么都没改（尝试已不是失败或停止、不在这个节点上，或没拿到图）。
 */
export function applyRecoveredImageDownload(
  run: CanvasRunRecord,
  nodeId: string,
  attemptId: string,
  candidates: readonly CanvasRunCandidate[],
  at: string,
): { changed: boolean; event?: CanvasRunNodeEvent } {
  const node = run.nodes.find((entry) => entry.nodeId === nodeId)
  const attempt = node?.attempts.find((entry) => entry.attemptId === attemptId)
  if (!node || !attempt || !unfinishedStates.has(node.state) || !unfinishedStates.has(attempt.state) || candidates.length === 0) return { changed: false }
  attempt.state = 'succeeded'
  delete attempt.errorMessage
  attempt.candidates = candidates.map((candidate) => structuredClone(candidate))
  const latest = node.attempts.at(-1)!
  const batch = latest.imageBatch
  const settled = batch
    ? node.attempts.filter((entry) => entry.imageBatch?.batchId === batch.batchId)
    : [latest]
  const done = settled.filter((entry) => entry.state === 'succeeded' || entry.state === 'cached')
  if (done.length < (batch?.count ?? 1)) {
    const reason = settled.find((entry) => entry.state === 'failed')?.errorMessage ?? '节点执行失败'
    if (batch && node.state === 'failed') node.errorMessage = canvasImageBatchFailureMessage(batch.count, done.length, reason)
    return { changed: true }
  }
  node.state = 'succeeded'
  delete node.errorMessage
  run.outcome = canvasRunOutcomeOf(run)
  run.status = canvasRunStatusOf(run.outcome)
  const paid = done.filter((entry) => !entry.cached)
  const costQuota = paid.reduce<number | undefined>((total, entry) => entry.costQuota === undefined ? total : (total ?? 0) + entry.costQuota, undefined)
  const event: CanvasRunNodeEvent = {
    version: canvasRunContractVersion,
    type: 'node-state',
    runId: run.runId,
    graphRevision: run.graphRevision,
    sequence: Math.max(0, ...run.events.map((entry) => entry.sequence)) + 1,
    at,
    nodeId,
    state: 'succeeded',
    attemptId: (paid.at(-1) ?? done[0]).attemptId,
    fingerprint: latest.fingerprint,
    candidateIds: done.flatMap((entry) => entry.candidates.map((candidate) => candidate.candidateId)),
    ...(costQuota !== undefined ? { costQuota } : {}),
  }
  appendCanvasRunTimelineEvent(run.events, event)
  return { changed: true, event }
}
