import '../src/renderer-v2/features/video-studio/browser-fixture'
import { resolveCanvasCapabilities } from '../canvas-v2/src/host-capabilities'
import type { PersistedWorkflowSequence } from '../canvas-v2/src/model'
import type { CompositionEncoding } from '../canvas-v2/src/timeline/composition-codecs'
import { exportTimelineComposition } from '../canvas-v2/src/timeline/composition-export'
import { desktopCanvasCapabilities } from '../electron/canvas-contract'
import { loadTimelineCodecs } from '../src/renderer-v2/features/video-studio/canvas-timeline/load'

// 工坊时间轴「导出成片」在真浏览器里走一遍：画布内核的合成流程 + 桌面接上的编解码（跟桌面构建
// 由 canvas-v2/vite.config.ts 换进去的是同一个入口）。宿主桥是假的，素材从内存里按区间读、
// 成片按位置写回内存，不碰网络和磁盘。

interface FixtureAsset {
  kind: 'video' | 'audio'
  assetId: string
  mimeType: string
  data: ArrayBuffer
}

interface FixtureExport {
  sequence: PersistedWorkflowSequence
  assets: FixtureAsset[]
  /** 宿主在第几次写入时报错（模拟导出途中换了账号）。 */
  failWriteAt?: { call: number, message: string }
  abortAtStage?: string
}

const capabilities = resolveCanvasCapabilities(desktopCanvasCapabilities)
const exportedAssetId = 'E'.repeat(43)

async function runExport(request: FixtureExport) {
  const assets = new Map(request.assets.map((asset) => [`${asset.kind}:${asset.assetId}`, { ...asset, bytes: new Uint8Array(asset.data) }]))
  let output = new Uint8Array(0)
  let total = 0
  let writes = 0
  const aborted: string[] = []
  const bridge = {
    async readMediaRange(input: { mediaType: 'video' | 'audio', assetId: string, start?: number, end?: number }) {
      const asset = assets.get(`${input.mediaType}:${input.assetId}`)
      if (!asset) throw new Error('素材无法读取，请重新添加')
      const start = input.start ?? 0
      const end = input.end ?? Math.min(asset.bytes.byteLength, start + 64 * 1024)
      return { totalBytes: asset.bytes.byteLength, mimeType: asset.mimeType, bytes: asset.bytes.slice(start, end) }
    },
    async beginLocalExport() {
      return { sessionId: 'fixture-session', maximumBytes: 512 * 1024 * 1024, maximumChunkBytes: 4 * 1024 * 1024 }
    },
    async writeLocalExportChunk(input: { sessionId: string, position: number, bytes: Uint8Array }) {
      writes += 1
      if (request.failWriteAt && writes >= request.failWriteAt.call) throw new Error(request.failWriteAt.message)
      const end = input.position + input.bytes.byteLength
      if (end > output.byteLength) {
        const grown = new Uint8Array(Math.max(end, output.byteLength * 2))
        grown.set(output)
        output = grown
      }
      output.set(input.bytes, input.position)
      total = Math.max(total, end)
      return { writtenBytes: input.bytes.byteLength, totalBytes: total }
    },
    async finishLocalExport() {
      return { assetId: exportedAssetId, localUrl: 'xingmang-asset://fixture/video', mimeType: 'video/mp4' as const, fileName: '成片.mp4', taskId: 'local-export:fixture' }
    },
    async abortLocalExport(sessionId: string) {
      aborted.push(sessionId)
      return { aborted: true }
    },
  }
  const controller = new AbortController()
  const stages: string[] = []
  let encoding: CompositionEncoding | undefined
  try {
    const asset = await exportTimelineComposition(request.sequence, {
      resolution: 480,
      loadCodecs: loadTimelineCodecs,
      capabilities,
      bridge,
      signal: controller.signal,
      isCurrent: () => true,
      onEncoding(choice) { encoding = choice },
      onProgress(stage) {
        stages.push(stage)
        if (request.abortAtStage && stage.startsWith(request.abortAtStage)) controller.abort()
      },
    })
    return { ok: true as const, assetId: asset.assetId, encoding, stages, aborted, data: output.slice(0, total).buffer }
  } catch (error) {
    return { ok: false as const, message: error instanceof Error ? error.message : String(error), encoding, stages, aborted, data: null }
  }
}

declare global {
  interface Window {
    timelineExportHarness?: { runExport: typeof runExport }
  }
}

window.timelineExportHarness = { runExport }
