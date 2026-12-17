import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import { resolveCanvasAssetDisplayUrl } from '../../asset-display-url'
import { canvasCapabilities } from '../../host-capabilities'
import { hostBridge } from '../../host'
import type { PersistedWorkflowSequence, WorkflowEdge, WorkflowNode } from '../../model'
import { buildDirectorStoryboardPlan, type DirectorStoryboardPlan } from '../../timeline/director-storyboard'
import {
  canUseCanvasLocalExport,
  saveTimelineOriginal,
} from '../../timeline/local-export-adapter'
import { loadTimelineCodecs } from '../../timeline/composition-binding'
import type { CompositionResolution } from '../../timeline/composition-plan'
import { createPlaybackStore, detectLowEndDevice } from '../../timeline/playback-store'
import { checkTimelineAppend, createTimelineStore, type TimelineDocumentState, type TimelineStore, type TimelineStoreSnapshot } from '../../timeline/timeline-store'
import type { AiDirectorPlanRequest, AiDirectorPlannedShot } from './AiDirectorBar'
import {
  collectDramaGateBlockFromNodes,
  collectSelectedTimelinePoolItems,
  projectNodesToTimelinePool,
  projectNodeTakesForSequence,
  type CanvasTimelineNodeLike,
} from './canvas-timeline-bridge'
import { CanvasErrorBoundary } from '../CanvasErrorBoundary'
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
  exportController?: Ref<{ abort(): void }>
  exportBlocked?: boolean
  isProjectCurrent?: () => boolean
  /** 当前工作流持久化的序列与激活序列 ID（来自 openProject / 协作 / 导入）。 */
  persisted: PersistedTimelineSlice
  /** 每次由外部加载或替换工程时递增，连同工程作用域隔离本次剪辑。 */
  hydrationRevision: number
  /** 画布当前全部节点（投影镜头池、Take 版本栈与 drama-gate 校验）。 */
  nodes: readonly CanvasTimelineNodeLike[]
  /** 当前画布选中的节点 ID 列表（驱动一键「+ 加入时间轴」）。 */
  selectedNodeIds: readonly string[]
  imageModel?: string
  videoModel?: string
  onPersistedChange: (next: PersistedTimelineSlice) => void
  onLocateNode: (nodeId: string) => void
  edgeIds?: readonly string[]
  onAppendDirectorGraph: (nodes: WorkflowNode[], edges: WorkflowEdge[], next: TimelineDocumentState, store: TimelineStore) => object | void
  onLinkedHistory?: (direction: 'undo' | 'redo', token: object) => boolean
  onBanner?: (message: string) => void
}

/**
 * 衔接 4A 双 Store（TimelineStore + PlaybackStore）、AI 导演编排与契约 2 流式导出适配器的宿主组件。
 * 严格受 App.tsx 的 `capabilities.features.timelineDock` 开关门控：未开启时零挂载、零副作用。
 */
export function CanvasTimelineDockHost(props: CanvasTimelineDockHostProps) {
  // Hydrate before painting. A replacement project may reuse every sequence
  // and clip ID, but never its predecessor's selection, decoder or undo stack.
  return (
    <CanvasErrorBoundary scope="overlay" label="时间轴" resetKey={`${props.projectKey}:${props.hydrationRevision}`}>
      <TimelineSession key={JSON.stringify([props.projectKey, props.hydrationRevision])} {...props} />
    </CanvasErrorBoundary>
  )
}

function TimelineSession({
  persisted,
  exportController,
  exportBlocked,
  isProjectCurrent,
  nodes,
  selectedNodeIds,
  imageModel,
  videoModel,
  onPersistedChange,
  onLocateNode,
  onAppendDirectorGraph,
  edgeIds,
  onLinkedHistory,
  onBanner,
}: CanvasTimelineDockHostProps) {
  const [lowEnd] = useState(() => detectLowEndDevice())
  const [store] = useState(() => createTimelineStore(persisted.sequences, persisted.activeSequenceId))
  const [playbackStore] = useState(() => createPlaybackStore({
    durationSeconds: store.getSnapshot().totalDurationSeconds,
    lowEndMode: lowEnd,
  }))
  const playbackController = useMemo(() => adaptPlaybackStoreToController(playbackStore), [playbackStore])

  const [snapshot, setSnapshot] = useState<TimelineStoreSnapshot>(() => store.getSnapshot())
  const [exportState, setExportState] = useState<TimelineExportState>({ status: 'idle' })
  const [directorPlan, setDirectorPlan] = useState<DirectorStoryboardPlan | null>(null)
  const [directorGeneratedAt, setDirectorGeneratedAt] = useState<string | undefined>(undefined)
  const [directorError, setDirectorError] = useState<string | undefined>(undefined)
  const exportAbortRef = useRef<AbortController | null>(null)
  const cancelExport = useCallback(() => {
    const controller = exportAbortRef.current
    if (!controller) return
    exportAbortRef.current = null
    controller.abort()
    setExportState({ status: 'idle' })
  }, [])
  useImperativeHandle(exportController, () => ({ abort: cancelExport }), [cancelExport])

  useLayoutEffect(() => {
    if (exportBlocked) exportAbortRef.current?.abort()
  }, [exportBlocked])

  useEffect(() => {
    const unsubscribe = store.subscribe(() => {
      const next = store.getSnapshot()
      exportAbortRef.current?.abort()
      exportAbortRef.current = null
      setExportState({ status: 'idle' })
      setSnapshot(next)
      playbackStore.setDuration(next.totalDurationSeconds)
      onPersistedChange(store.toPersisted())
    })
    return unsubscribe
  }, [onPersistedChange, playbackStore, store])

  useLayoutEffect(() => {
    return () => {
      exportAbortRef.current?.abort()
      exportAbortRef.current = null
      // React can reconnect effects to the same store. Stop its RAF and free
      // decoded frames without permanently disabling a subsequent connection.
      playbackStore.pause()
      playbackStore.thumbnails.clear()
    }
  }, [playbackStore])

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
  const localComposeEnabled = capabilities.host === 'desktop' && canUseCanvasLocalExport(installedHost, capabilities)
  const loadCodecs = localComposeEnabled ? loadTimelineCodecs : undefined

  const resolveMediaUrl = useCallback((assetId: string, mediaKind: 'video' | 'image') => {
    return resolveCanvasAssetDisplayUrl(`xingmang-asset://${mediaKind}/${assetId}`)
  }, [])

  const ensureActiveSequence = useCallback(() => {
    const current = store.getSnapshot().activeSequence
    if (current) return current
    return store.createSequence({ name: '成片序列 1', aspectRatio: '16:9', fps: 24 })
  }, [store])

  const addItems = useCallback((items: readonly TimelinePoolItem[]) => {
    if (!items.length) return
    const active = store.getSnapshot().activeSequence
    const durations = items.map((item) => item.durationSeconds && item.durationSeconds > 0 ? item.durationSeconds : (item.mediaKind === 'video' ? 5 : 3))
    checkTimelineAppend(active?.clips ?? [], durations)
    let lastStart = 0
    // One append command, including initial sequence creation. A failure on
    // the last item must not retain any earlier items from this gesture.
    store.beginTransaction()
    try {
      ensureActiveSequence()
      for (const [index, item] of items.entries()) {
        const duration = durations[index]
        const clip = store.addClipFromNode({
          sourceNodeId: item.nodeId, takeId: item.takeId, assetId: item.assetId,
          mediaKind: item.mediaKind, label: item.label, durationSeconds: duration,
          sourceDurationSeconds: duration, linkMode: 'slot-preserving',
        })
        lastStart = clip.startSeconds
      }
      store.commitTransaction()
    } catch (error) {
      store.cancelTransaction()
      throw error
    }
    playbackStore.seek(lastStart)
    onBanner?.(items.length === 1 ? `已将「${items[0].label}」加入时间轴` : `已将 ${items.length} 个画布镜头加入时间轴`)
  }, [ensureActiveSequence, onBanner, playbackStore, store])

  const handleUpdateClip = useCallback((clipId: string, patch: Partial<PersistedTimelineClip>) => {
    if (patch.startSeconds !== undefined || patch.label !== undefined || patch.durationSeconds !== undefined
      || patch.trimInSeconds !== undefined || patch.trimOutSeconds !== undefined) {
      store.editClip(clipId, patch)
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
    const clip = store.getSnapshot().activeSequence?.clips.find((entry) => entry.id === clipId)
    if (!clip || !chosen?.assetId || !chosen.mediaKind) {
      onBanner?.('这个镜次的素材不可用，请从源节点核对已有结果')
      return
    }
    if (chosen.active) return
    const changed = store.switchClipTake(clipId, {
      takeId: chosen.takeId,
      assetId: chosen.assetId,
      mediaKind: chosen.mediaKind,
      durationSeconds: chosen.durationSeconds ?? clip.durationSeconds,
    })
    if (!changed) onBanner?.('未能切换镜次，请核对已有素材')
  }, [onBanner, store, takesByClipId])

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
        existingEdgeIds: edgeIds,
        existingSequences: store.getSnapshot().sequences,
      })
      setDirectorPlan(plan)
      setDirectorGeneratedAt(new Date().toISOString())
      onBanner?.(`已生成 ${plan.sequence.clips.length} 个镜头的动态分镜，点击「铺入画布和时间轴」即可使用`)
    } catch (error) {
      setDirectorError(error instanceof Error ? error.message : '生成分镜失败，请重试')
    }
  }, [edgeIds, imageModel, nodes, onBanner, store, videoModel])

  const handleApplyDirectorToCanvas = useCallback(() => {
    if (!directorPlan) return
    try {
      if (dramaGate.blocked) throw new Error(dramaGate.reason ?? '请先核对角色和场景')
      store.appendSequence(directorPlan.sequence, (next) =>
        onAppendDirectorGraph(directorPlan.nodes, directorPlan.edges, next, store))
    } catch (error) {
      setDirectorError(error instanceof Error ? error.message : '无法添加分镜，请重新规划')
      return
    }
    setDirectorError(undefined)
    setDirectorPlan(null)
    playbackStore.pause()
    playbackStore.seek(0)
    onBanner?.(`已将「${directorPlan.title}」的分镜节点铺入画布，并在底部时间轴生成动态分镜`)
  }, [directorPlan, dramaGate, onAppendDirectorGraph, onBanner, playbackStore, store])

  function navigateHistory(direction: 'undo' | 'redo'): void {
    const token = store.linkedInsertion(direction)
    if (!token || !onLinkedHistory?.(direction, token)) store[direction]()
  }

  const handleStartExport = useCallback(async (sequence: PersistedWorkflowSequence, resolution: CompositionResolution) => {
    if (exportAbortRef.current || sequence !== store.getSnapshot().activeSequence || exportBlocked) return
    const controller = new AbortController()
    exportAbortRef.current = controller
    const current = () => exportAbortRef.current === controller && store.getSnapshot().activeSequence === sequence
    const isCurrent = () => current() && !controller.signal.aborted && (isProjectCurrent?.() ?? true)
    let encoding: TimelineExportState['encoding']
    const onProgress = (stageLabel: string, progress: number, finalizing = false) => {
      if (isCurrent()) setExportState({ status: 'exporting', progress, finalizing, stageLabel, encoding })
    }
    try {
      if (!isCurrent()) throw new Error('工程状态已变化，请重新打开后再导出')
      const options = { bridge: hostBridge(), capabilities, signal: controller.signal, isCurrent }
      if (loadCodecs) {
        playbackStore.pause()
        onProgress('核对时间轴', 0)
        const { exportTimelineComposition } = await import('../../timeline/composition-export')
        const asset = await exportTimelineComposition(sequence, {
          ...options, loadCodecs, resolution, onProgress,
          onEncoding(choice) { encoding = choice },
        })
        if (!isCurrent()) return
        exportAbortRef.current = null
        store.setSequenceExportedAsset(sequence.id, asset.assetId)
        setExportState({ status: 'succeeded', encoding, exportedAssetId: asset.assetId, exportedAt: new Date().toISOString() })
      } else {
        onProgress('核对原片', 0)
        await saveTimelineOriginal(sequence, {
          ...options,
          onProgress({ totalBytes, writtenBytes, stage }) {
            const finalizing = stage === 'finalizing'
            onProgress(finalizing ? '确认保存' : '正在保存原片', totalBytes ? Math.min(0.99, writtenBytes / totalBytes) : 0, finalizing)
          },
        })
        if (isCurrent()) setExportState({ status: 'original-saved' })
      }
    } catch (error) {
      if (!current()) return
      setExportState(controller.signal.aborted ? { status: 'idle' } : {
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : '保存失败，请核对已有素材',
      })
    } finally {
      if (current() && controller.signal.aborted) setExportState({ status: 'idle' })
      if (exportAbortRef.current === controller) exportAbortRef.current = null
    }
  }, [capabilities, exportBlocked, isProjectCurrent, loadCodecs, playbackStore, store])

  const plannedShots: AiDirectorPlannedShot[] = useMemo(() => {
    if (!directorPlan) return []
    const subs = directorPlan.sequence.subtitles ?? []
    return directorPlan.sequence.clips.map((clip) => ({
      id: clip.id,
      title: clip.label,
      prompt: directorPlan.nodes.find((node) => node.id === clip.sourceNodeId)?.data.prompt ?? clip.label,
      durationSeconds: clip.durationSeconds,
      caption: subs.find((sub) => sub.clipId === clip.id)?.text,
    }))
  }, [directorPlan])

  return (
    <TimelineDock
      sequences={snapshot.sequences}
      activeSequenceId={snapshot.activeSequenceId}
      playback={playbackController}
      localComposeEnabled={localComposeEnabled}
      canRender={Boolean(loadCodecs)}
      exportBlocked={exportBlocked}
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
      onAddPoolItemToSequence={(item) => addItems([item])}
      onAddSelectedNodesToSequence={() => addItems(selectedCanvasItems)}
      onLocateNode={onLocateNode}
      onUpdateClip={handleUpdateClip}
      onSplitClip={(clipId, atSeconds) => {
        if (!store.splitClipAt(clipId, atSeconds)) throw new Error('未能切开。请在有效画面内切分，并核对片段数量是否已达上限。')
      }}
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
      onUndo={() => navigateHistory('undo')}
      onRedo={() => navigateHistory('redo')}
      onStartExport={(sequence, resolution) => { void handleStartExport(sequence, resolution) }}
      onCancelExport={exportState.finalizing ? undefined : cancelExport}
      onDismissExport={() => setExportState({ status: 'idle' })}
    />
  )
}
