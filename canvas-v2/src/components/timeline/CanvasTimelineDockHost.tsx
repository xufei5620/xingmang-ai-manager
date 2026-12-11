import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveCanvasAssetDisplayUrl } from '../../asset-display-url'
import { canvasCapabilities } from '../../host-capabilities'
import { hostBridge } from '../../host'
import type { PersistedWorkflowSequence, WorkflowEdge, WorkflowNode } from '../../model'
import { buildDirectorStoryboardPlan, type DirectorStoryboardPlan } from '../../timeline/director-storyboard'
import {
  canUseCanvasLocalExport,
  createHostMediaRangeReader,
  runCanvasLocalStreamingExport,
} from '../../timeline/local-export-adapter'
import { createPlaybackStore, detectLowEndDevice } from '../../timeline/playback-store'
import { createTimelineStore, type TimelineStoreSnapshot } from '../../timeline/timeline-store'
import type { AiDirectorPlanRequest, AiDirectorPlannedShot } from './AiDirectorBar'
import {
  collectDramaGateBlockFromNodes,
  collectSelectedTimelinePoolItems,
  projectNodesToTimelinePool,
  projectNodeTakesForSequence,
  type CanvasTimelineNodeLike,
} from './canvas-timeline-bridge'
import { TimelineDock } from './TimelineDock'
import {
  adaptPlaybackStoreToController,
  type PersistedTimelineAudioClip,
  type PersistedTimelineClip,
  type PersistedTimelineSubtitle,
  type TimelineAspectRatio,
  type TimelineExportState,
  type TimelinePoolItem,
} from './timeline-dock-types'

export interface PersistedTimelineSlice {
  sequences?: PersistedWorkflowSequence[]
  activeSequenceId?: string
}

export interface CanvasTimelineDockHostProps {
  /** 工程或会话作用域键（切换工程时自动重置播放头与临时导出态）。 */
  projectKey: string
  /** 当前工作流持久化的序列与激活序列 ID（来自 openProject / 协作 / 导入）。 */
  persisted: PersistedTimelineSlice
  /** 每次由外部加载/替换工程时递增，驱动 TimelineStore.loadPersisted。 */
  hydrationRevision: number
  /** 画布当前全部节点（投影镜头池、Take 版本栈与 drama-gate 校验）。 */
  nodes: readonly CanvasTimelineNodeLike[]
  /** 当前画布选中的节点 ID 列表（驱动一键「+ 加入时间轴」）。 */
  selectedNodeIds: readonly string[]
  imageModel?: string
  videoModel?: string
  onPersistedChange: (next: PersistedTimelineSlice) => void
  onLocateNode: (nodeId: string) => void
  onAppendDirectorGraph: (nodes: WorkflowNode[], edges: WorkflowEdge[]) => void
  onBanner?: (message: string) => void
}

/**
 * 衔接 4A 双 Store（TimelineStore + PlaybackStore）、AI 导演编排与契约 2 流式导出适配器的宿主组件。
 * 严格受 App.tsx 的 `capabilities.features.timelineDock` 开关门控：未开启时零挂载、零副作用。
 */
export function CanvasTimelineDockHost({
  projectKey,
  persisted,
  hydrationRevision,
  nodes,
  selectedNodeIds,
  imageModel,
  videoModel,
  onPersistedChange,
  onLocateNode,
  onAppendDirectorGraph,
  onBanner,
}: CanvasTimelineDockHostProps) {
  const storeRef = useRef<ReturnType<typeof createTimelineStore> | null>(null)
  if (!storeRef.current) {
    storeRef.current = createTimelineStore(persisted.sequences, persisted.activeSequenceId)
  }
  const store = storeRef.current

  const lowEnd = useMemo(() => detectLowEndDevice(), [])
  const playbackStoreRef = useRef<ReturnType<typeof createPlaybackStore> | null>(null)
  if (!playbackStoreRef.current) {
    playbackStoreRef.current = createPlaybackStore({
      durationSeconds: store.getSnapshot().totalDurationSeconds,
      lowEndMode: lowEnd,
    })
  }
  const playbackStore = playbackStoreRef.current
  const playbackController = useMemo(() => adaptPlaybackStoreToController(playbackStore), [playbackStore])

  const [snapshot, setSnapshot] = useState<TimelineStoreSnapshot>(() => store.getSnapshot())
  const [exportState, setExportState] = useState<TimelineExportState>({ status: 'idle' })
  const [directorPlan, setDirectorPlan] = useState<DirectorStoryboardPlan | null>(null)
  const [directorGeneratedAt, setDirectorGeneratedAt] = useState<string | undefined>(undefined)
  const [directorError, setDirectorError] = useState<string | undefined>(undefined)
  const exportAbortRef = useRef<AbortController | null>(null)
  const hydratingRef = useRef(false)
  const lastHydrationRef = useRef<number>(hydrationRevision)
  const lastProjectKeyRef = useRef<string>(projectKey)

  useEffect(() => {
    const unsubscribe = store.subscribe(() => {
      const next = store.getSnapshot()
      setSnapshot(next)
      playbackStore.setDuration(next.totalDurationSeconds)
      if (!hydratingRef.current) {
        onPersistedChange(store.toPersisted())
      }
    })
    return unsubscribe
  }, [onPersistedChange, playbackStore, store])

  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort()
      playbackStore.dispose()
    }
  }, [playbackStore])

  useEffect(() => {
    if (lastHydrationRef.current === hydrationRevision && lastProjectKeyRef.current === projectKey) return
    lastHydrationRef.current = hydrationRevision
    lastProjectKeyRef.current = projectKey
    hydratingRef.current = true
    try {
      store.loadPersisted(persisted.sequences, persisted.activeSequenceId)
      const next = store.getSnapshot()
      setSnapshot(next)
      playbackStore.pause()
      playbackStore.seek(0)
      playbackStore.setDuration(next.totalDurationSeconds)
      setDirectorPlan(null)
      setDirectorError(undefined)
      exportAbortRef.current?.abort()
      setExportState({ status: 'idle' })
    } finally {
      hydratingRef.current = false
    }
  }, [hydrationRevision, persisted.activeSequenceId, persisted.sequences, playbackStore, projectKey, store])

  const poolItems = useMemo(() => projectNodesToTimelinePool(nodes), [nodes])
  const selectedCanvasItems = useMemo(
    () => collectSelectedTimelinePoolItems(nodes, selectedNodeIds),
    [nodes, selectedNodeIds],
  )
  const takesByClipId = useMemo(
    () => projectNodeTakesForSequence(snapshot.activeSequence, nodes),
    [nodes, snapshot.activeSequence],
  )
  const dramaGate = useMemo(() => collectDramaGateBlockFromNodes(nodes), [nodes])

  const capabilities = canvasCapabilities()
  const installedHost = typeof window === 'undefined' ? undefined : hostBridge()
  const localComposeEnabled = canUseCanvasLocalExport(installedHost, capabilities)

  const resolveMediaUrl = useCallback((assetId: string, mediaKind: 'video' | 'image') => {
    return resolveCanvasAssetDisplayUrl(`xingmang-asset://${mediaKind}/${assetId}`)
  }, [])

  const ensureActiveSequence = useCallback(() => {
    const current = store.getSnapshot().activeSequence
    if (current) return current
    return store.createSequence({ name: '成片序列 1', aspectRatio: '16:9', fps: 24 })
  }, [store])

  const addPoolItem = useCallback((item: TimelinePoolItem) => {
    ensureActiveSequence()
    const node = nodes.find((entry) => entry.id === item.nodeId)
    const duration = item.durationSeconds && item.durationSeconds > 0 ? item.durationSeconds : (item.mediaKind === 'video' ? 5 : 3)
    const clip = store.addClipFromNode({
      sourceNodeId: item.nodeId,
      takeId: node?.data.adoptedCandidateId ?? node?.data.selectedCandidateId,
      assetId: item.assetId,
      mediaKind: item.mediaKind,
      label: item.label,
      durationSeconds: duration,
      sourceDurationSeconds: duration,
      linkMode: 'slot-preserving',
    })
    playbackStore.seek(clip.startSeconds)
    onBanner?.(`已将「${item.label}」加入时间轴`)
  }, [ensureActiveSequence, nodes, onBanner, playbackStore, store])

  const addSelectedNodes = useCallback(() => {
    if (selectedCanvasItems.length === 0) return
    ensureActiveSequence()
    let lastStart = 0
    for (const item of selectedCanvasItems) {
      const node = nodes.find((entry) => entry.id === item.nodeId)
      const duration = item.durationSeconds && item.durationSeconds > 0 ? item.durationSeconds : (item.mediaKind === 'video' ? 5 : 3)
      const clip = store.addClipFromNode({
        sourceNodeId: item.nodeId,
        takeId: node?.data.adoptedCandidateId ?? node?.data.selectedCandidateId,
        assetId: item.assetId,
        mediaKind: item.mediaKind,
        label: item.label,
        durationSeconds: duration,
        sourceDurationSeconds: duration,
        linkMode: 'slot-preserving',
      })
      lastStart = clip.startSeconds
    }
    playbackStore.seek(lastStart)
    onBanner?.(`已将 ${selectedCanvasItems.length} 个画布镜头加入时间轴`)
  }, [ensureActiveSequence, nodes, onBanner, playbackStore, selectedCanvasItems, store])

  const handleUpdateClip = useCallback((clipId: string, patch: Partial<PersistedTimelineClip>) => {
    if (patch.trimInSeconds !== undefined || patch.trimOutSeconds !== undefined || patch.durationSeconds !== undefined) {
      store.trimClip(clipId, {
        trimInSeconds: patch.trimInSeconds,
        trimOutSeconds: patch.trimOutSeconds,
        durationSeconds: patch.durationSeconds,
      })
    }
    if (patch.gain !== undefined || patch.muted !== undefined) {
      store.updateClipAudio(clipId, { gain: patch.gain, muted: patch.muted })
    }
    if (patch.linkMode !== undefined) {
      store.setClipLinkMode(clipId, patch.linkMode)
    }
    if ('transitionOut' in patch) {
      store.setClipTransitionOut(clipId, patch.transitionOut)
    }
  }, [store])

  const handleSwitchTake = useCallback((clipId: string, takeId: string) => {
    const takes = takesByClipId[clipId] ?? []
    const chosen = takes.find((entry) => entry.takeId === takeId)
    if (!chosen) return
    store.switchClipTake(clipId, {
      takeId: chosen.takeId,
      assetId: chosen.assetId,
      durationSeconds: chosen.durationSeconds ?? 5,
    })
  }, [store, takesByClipId])

  const handleCloseGap = useCallback((clipId: string, strategy: 'snap-fill' | 'ripple-shift') => {
    store.closeClipShortfallGap(clipId, strategy === 'snap-fill' ? 'snap-pull' : 'trim-only')
  }, [store])

  const handleUpdateSequenceMeta = useCallback((sequenceId: string, patch: { name?: string; aspectRatio?: TimelineAspectRatio; fps?: number }) => {
    if (patch.name !== undefined) store.renameSequence(sequenceId, patch.name)
    if (patch.aspectRatio !== undefined || patch.fps !== undefined) {
      store.updateSequenceFormat(sequenceId, { aspectRatio: patch.aspectRatio, fps: patch.fps })
    }
  }, [store])

  const handleConfirmDirectorPlan = useCallback((request: AiDirectorPlanRequest) => {
    try {
      setDirectorError(undefined)
      const plan = buildDirectorStoryboardPlan({
        idea: request.idea,
        templateId: request.templateId,
        aspectRatio: request.aspectRatio,
        imageModel,
        videoModel,
        existingNodeIds: nodes.map((entry) => entry.id),
      })
      setDirectorPlan(plan)
      setDirectorGeneratedAt(new Date().toISOString())
      onBanner?.(`已生成 ${plan.sequence.clips.length} 镜免费动态故事板预演，点击即可铺入画布与时间轴`)
    } catch (error) {
      setDirectorError(error instanceof Error ? error.message : '生成分镜规划失败，请重试')
    }
  }, [imageModel, nodes, onBanner, videoModel])

  const handleApplyDirectorToCanvas = useCallback(() => {
    if (!directorPlan) return
    onAppendDirectorGraph(directorPlan.nodes, directorPlan.edges)
    const existing = store.getSnapshot()
    store.loadPersisted([...existing.sequences, directorPlan.sequence], directorPlan.sequence.id)
    onPersistedChange(store.toPersisted())
    playbackStore.seek(0)
    onBanner?.(`已铺入「${directorPlan.title}」分镜节点并写入底部免费 Animatic 预览序列`)
  }, [directorPlan, onAppendDirectorGraph, onBanner, onPersistedChange, playbackStore, store])

  const handleStartExport = useCallback(async (sequence: PersistedWorkflowSequence) => {
    const playableClips = sequence.clips.filter((clip) => clip.mediaKind === 'video' && Boolean(clip.assetId))
    if (playableClips.length === 0) {
      setExportState({
        status: 'failed',
        errorMessage: '当前序列中尚无已生成的实拍视频镜头（仅含 Animatic 预占位），请先在画布运行生成镜头后再导出。',
      })
      return
    }
    exportAbortRef.current?.abort()
    const controller = new AbortController()
    exportAbortRef.current = controller
    setExportState({ status: 'exporting', progress: 0.05, stageLabel: '准备流式导出' })
    try {
      const bridge = hostBridge()
      // 契约 2 受控流式导出：经 read-media-range 分片拉取受控视频并原子流式写入导出会话。
      const primaryClip = playableClips[0]
      const reader = createHostMediaRangeReader('video', primaryClip.assetId!, { bridge, capabilities })
      const totalBytes = await reader.getSize()
      const exported = await runCanvasLocalStreamingExport({
        bridge,
        capabilities,
        signal: controller.signal,
        onProgress(progress) {
          const ratio = totalBytes > 0 ? Math.min(0.98, progress.writtenBytes / totalBytes) : 0.5
          setExportState({
            status: 'exporting',
            progress: ratio,
            stageLabel: progress.stage === 'finalizing' ? '写入封装头并归档' : '受控流式写出',
          })
        },
        async produce(writer) {
          const chunkStep = Math.min(writer.maximumChunkBytes, 2 * 1024 * 1024)
          let offset = 0
          while (offset < totalBytes) {
            if (controller.signal.aborted) throw new Error('已取消本机导出')
            const end = Math.min(totalBytes, offset + chunkStep)
            const chunk = await reader.read(offset, end)
            if (chunk.byteLength === 0) break
            await writer.writeChunk(offset, chunk)
            offset += chunk.byteLength
          }
        },
      })
      store.setSequenceExportedAsset(sequence.id, exported.assetId)
      setExportState({
        status: 'succeeded',
        progress: 1,
        exportedAssetId: exported.assetId,
        exportedAt: new Date().toISOString(),
      })
      onBanner?.('成片已通过受控流式管线存入作品库')
    } catch (error) {
      if (controller.signal.aborted) {
        setExportState({ status: 'idle' })
        return
      }
      setExportState({
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : '本机流式导出失败，请重试',
      })
    } finally {
      if (exportAbortRef.current === controller) exportAbortRef.current = null
    }
  }, [capabilities, onBanner, store])

  const plannedShots: AiDirectorPlannedShot[] = useMemo(() => {
    if (!directorPlan) return []
    const subs = directorPlan.sequence.subtitles ?? []
    return directorPlan.sequence.clips.map((clip, index) => ({
      id: clip.id,
      title: clip.label,
      prompt: directorPlan.nodes.find((node) => node.id === clip.sourceNodeId)?.data.prompt ?? clip.label,
      durationSeconds: clip.durationSeconds,
      caption: subs[index]?.text,
    }))
  }, [directorPlan])

  return (
    <TimelineDock
      sequences={snapshot.sequences}
      activeSequenceId={snapshot.activeSequenceId}
      playback={playbackController}
      localComposeEnabled={localComposeEnabled}
      lowEnd={lowEnd}
      poolItems={poolItems}
      selectedCanvasItems={selectedCanvasItems}
      takesByClipId={takesByClipId}
      canUndo={snapshot.canUndo}
      canRedo={snapshot.canRedo}
      exportState={exportState}
      resolveMediaUrl={resolveMediaUrl}
      directorProps={{
        dramaGateBlocked: dramaGate.blocked,
        dramaGateReason: dramaGate.reason,
        plannedShots,
        lastGeneratedAt: directorGeneratedAt,
        errorMessage: directorError,
        quote: {
          storyboardCostText: '免费本地编排 · 0 扣费',
          videoEstimateText: '铺入画布后由你决定何时按镜生成实拍视频',
          note: '确认后仅在画布铺出分镜节点链与底部免费 Animatic 动态故事板预演，绝不自动扣费。',
        },
        onConfirmPlan: handleConfirmDirectorPlan,
        onApplyToCanvas: directorPlan ? handleApplyDirectorToCanvas : undefined,
      }}
      onSelectSequence={(sequenceId) => store.setActiveSequence(sequenceId)}
      onCreateSequence={() => {
        store.createSequence({
          name: `成片序列 ${snapshot.sequences.length + 1}`,
          aspectRatio: '16:9',
          fps: 24,
        })
      }}
      onUpdateSequenceMeta={handleUpdateSequenceMeta}
      onAddPoolItemToSequence={addPoolItem}
      onAddSelectedNodesToSequence={addSelectedNodes}
      onLocateNode={onLocateNode}
      onUpdateClip={handleUpdateClip}
      onSplitClip={(clipId, atSeconds) => { store.splitClipAt(clipId, atSeconds) }}
      onDeleteClip={(clipId) => { store.removeClip(clipId, false) }}
      onSwitchTake={handleSwitchTake}
      onCloseGap={handleCloseGap}
      onAddSubtitle={(atSeconds) => {
        ensureActiveSequence()
        store.addSubtitle({ text: '新字幕', startSeconds: atSeconds, durationSeconds: 2.5 })
      }}
      onUpdateSubtitle={(subtitleId, patch: Partial<PersistedTimelineSubtitle>) => {
        store.updateSubtitle(subtitleId, patch)
      }}
      onDeleteSubtitle={(subtitleId) => { store.removeSubtitle(subtitleId) }}
      onUpdateAudioClip={(audioId, patch: Partial<PersistedTimelineAudioClip>) => {
        store.updateAudioClip(audioId, patch)
      }}
      onDeleteAudioClip={(audioId) => { store.removeAudioClip(audioId) }}
      onUndo={() => { store.undo() }}
      onRedo={() => { store.redo() }}
      onStartExport={(sequence) => { void handleStartExport(sequence) }}
      onCancelExport={() => { exportAbortRef.current?.abort() }}
    />
  )
}
