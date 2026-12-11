import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  addEdge,
  applyNodeChanges,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './styles/tokens.css'
import './studio-lab.css'
import { AiDirectorPanel } from './studio-lab/AiDirectorPanel'
import { CanvasStage } from './studio-lab/CanvasStage'
import { ExportModal } from './studio-lab/ExportModal'
import {
  createInitialEdges,
  createInitialNodes,
  createInitialSequences,
  createInitialTasks,
  getActiveTake,
  getClipGapDuration,
  getEffectiveClipDuration,
  getSequenceTotalDuration,
  INITIAL_ASSETS,
  INITIAL_BALANCE_USD,
  INITIAL_PROJECT_TITLE,
} from './studio-lab/mock-data'
import { MonitorPanel } from './studio-lab/MonitorPanel'
import { ShortcutsModal } from './studio-lab/ShortcutsModal'
import { TimelineDock } from './studio-lab/TimelineDock'
import { TopBar } from './studio-lab/TopBar'
import type {
  DirectorTemplate,
  LibraryAsset,
  SequenceId,
  SequenceTrackData,
  ShotNodeData,
  ShotTake,
  StudioNodeData,
  StudioTaskItem,
  StudioThemePreset,
  StudioViewMode,
  TimelineClip,
  TimelineTool,
  TransitionType,
} from './studio-lab/types'

function readInitialTheme(): StudioThemePreset {
  const query = new URLSearchParams(window.location.search)
  const raw = query.get('theme')
  if (raw === 'light' || raw === 'dark' || raw === 'hc-dark' || raw === 'hc-light') {
    return raw
  }
  return 'dark'
}

function applyThemePreset(preset: StudioThemePreset) {
  const root = document.documentElement
  const isLight = preset === 'light' || preset === 'hc-light'
  const isHc = preset === 'hc-dark' || preset === 'hc-light'
  root.dataset.theme = isLight ? 'light' : 'dark'
  root.style.colorScheme = isLight ? 'light' : 'dark'
  if (isHc) {
    root.classList.add('hc')
    root.dataset.contrast = 'high'
  } else {
    root.classList.remove('hc')
    delete root.dataset.contrast
  }
}

interface StudioSnapshot {
  label: string
  nodes: Array<Node<StudioNodeData>>
  edges: Edge[]
  sequences: Record<SequenceId, SequenceTrackData>
  activeSequenceId: SequenceId
  selectedClipId: string | null
}

const MAX_HISTORY_STEPS = 40

function formatNowZh(): string {
  return new Date().toLocaleString('zh-CN', { hour12: false })
}

export function StudioLabApp() {
  const [projectTitle, setProjectTitle] = useState(INITIAL_PROJECT_TITLE)
  const [viewMode, setViewMode] = useState<StudioViewMode>(1)
  const [themePreset, setThemePreset] = useState<StudioThemePreset>(readInitialTheme)
  const [directorCollapsed, setDirectorCollapsed] = useState(() => window.innerWidth <= 1360)
  const [dockHeight, setDockHeight] = useState(() =>
    Math.round(Math.min(344, Math.max(256, window.innerHeight * 0.36))),
  )

  const [nodes, setNodes] = useState<Array<Node<StudioNodeData>>>(createInitialNodes)
  const [edges, setEdges] = useState<Edge[]>(createInitialEdges)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number } | null>(null)

  const [sequences, setSequences] = useState<Record<SequenceId, SequenceTrackData>>(createInitialSequences)
  const [activeSequenceId, setActiveSequenceId] = useState<SequenceId>('main-16-9')
  const [selectedClipId, setSelectedClipId] = useState<string | null>('clip-1')
  const [activeTool, setActiveTool] = useState<TimelineTool>('select')
  const [snapEnabled, setSnapEnabled] = useState(true)

  const [playhead, setPlayhead] = useState(1.2)
  const [isPlaying, setIsPlaying] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [muted, setMuted] = useState(false)
  const [loopEnabled, setLoopEnabled] = useState(true)
  const [pipOpen, setPipOpen] = useState(false)

  const [balanceUsd, setBalanceUsd] = useState(INITIAL_BALANCE_USD)
  const [tasks, setTasks] = useState<StudioTaskItem[]>(createInitialTasks)
  const [exportOpen, setExportOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [toastMessage, setToastMessage] = useState<string | null>(null)

  const [undoStack, setUndoStack] = useState<StudioSnapshot[]>([])
  const [redoStack, setRedoStack] = useState<StudioSnapshot[]>([])

  const toastTimerRef = useRef<number | null>(null)
  const seqCounterRef = useRef(1)
  const shotCounterRef = useRef(6)
  const stateRef = useRef({
    nodes,
    edges,
    sequences,
    activeSequenceId,
    selectedClipId,
  })
  stateRef.current = {
    nodes,
    edges,
    sequences,
    activeSequenceId,
    selectedClipId,
  }

  const currentSequence = sequences[activeSequenceId]
  const totalDuration = useMemo(
    () => getSequenceTotalDuration(currentSequence.clips),
    [currentSequence.clips],
  )

  const showToast = useCallback((message: string) => {
    setToastMessage(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null)
    }, 3200)
  }, [])

  const recordHistory = useCallback((label: string) => {
    const snap = stateRef.current
    const entry: StudioSnapshot = {
      label,
      nodes: structuredClone(snap.nodes),
      edges: structuredClone(snap.edges),
      sequences: structuredClone(snap.sequences),
      activeSequenceId: snap.activeSequenceId,
      selectedClipId: snap.selectedClipId,
    }
    setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY_STEPS - 1)), entry])
    setRedoStack([])
  }, [])

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev
      const target = prev[prev.length - 1]
      const current = stateRef.current
      const redoEntry: StudioSnapshot = {
        label: target.label,
        nodes: structuredClone(current.nodes),
        edges: structuredClone(current.edges),
        sequences: structuredClone(current.sequences),
        activeSequenceId: current.activeSequenceId,
        selectedClipId: current.selectedClipId,
      }
      setRedoStack((rPrev) => [...rPrev.slice(-(MAX_HISTORY_STEPS - 1)), redoEntry])
      setNodes(target.nodes)
      setEdges(target.edges)
      setSequences(target.sequences)
      setActiveSequenceId(target.activeSequenceId)
      setSelectedClipId(target.selectedClipId)
      showToast(`已撤销：${target.label}`)
      return prev.slice(0, -1)
    })
  }, [showToast])

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev
      const target = prev[prev.length - 1]
      const current = stateRef.current
      const undoEntry: StudioSnapshot = {
        label: target.label,
        nodes: structuredClone(current.nodes),
        edges: structuredClone(current.edges),
        sequences: structuredClone(current.sequences),
        activeSequenceId: current.activeSequenceId,
        selectedClipId: current.selectedClipId,
      }
      setUndoStack((uPrev) => [...uPrev.slice(-(MAX_HISTORY_STEPS - 1)), undoEntry])
      setNodes(target.nodes)
      setEdges(target.edges)
      setSequences(target.sequences)
      setActiveSequenceId(target.activeSequenceId)
      setSelectedClipId(target.selectedClipId)
      showToast(`已重做：${target.label}`)
      return prev.slice(0, -1)
    })
  }, [showToast])

  const displayEdges = useMemo(() => {
    const generatingIds = new Set(
      nodes
        .filter((node) => node.data.kind === 'shot' && node.data.status === 'generating')
        .map((node) => node.id),
    )
    return edges.map((edge) => {
      const flowing = generatingIds.has(edge.target)
      return {
        ...edge,
        animated: flowing,
        className: flowing ? 'xm-edge-generating' : undefined,
      }
    })
  }, [edges, nodes])

  const triggerFocusNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId)
    seqCounterRef.current += 1
    setFocusRequest({ nodeId, seq: seqCounterRef.current })
  }, [])

  useEffect(() => {
    applyThemePreset(themePreset)
  }, [themePreset])

  // Gentle live progress advance for active cloud rendering tasks (G9 continuity demo)
  useEffect(() => {
    const interval = window.setInterval(() => {
      let finishedNodes: string[] = []
      setTasks((prev) =>
        prev.map((task) => {
          if (task.status !== 'running') return task
          const nextProg = Math.min(100, task.progress + 1.2)
          if (nextProg >= 100) {
            finishedNodes.push(task.nodeId)
            return {
              ...task,
              status: 'completed',
              progress: 100,
              stageText: '云端渲染已完成并入库，可随时加入轨道',
              updatedAt: formatNowZh(),
            }
          }
          return {
            ...task,
            progress: Number(nextProg.toFixed(1)),
          }
        }),
      )

      setNodes((prev) =>
        prev.map((node) => {
          if (node.data.kind !== 'shot' || node.data.status !== 'generating') return node
          const nextProg = Math.min(100, node.data.progress + 1.2)
          if (nextProg >= 100) {
            return {
              ...node,
              data: {
                ...node.data,
                status: 'ready',
                progress: 100,
              },
            }
          }
          return {
            ...node,
            data: {
              ...node.data,
              progress: Number(nextProg.toFixed(1)),
            },
          }
        }),
      )

      if (finishedNodes.length > 0) {
        showToast('云端渲染队列已有分镜完成，可直接点击加入时间轴。')
      }
    }, 1500)

    return () => window.clearInterval(interval)
  }, [showToast])

  // Playback engine (60fps smooth timeline playhead progression with J/K/L rate & loop control)
  useEffect(() => {
    if (!isPlaying) return
    let lastTs = performance.now()
    let rafId = 0

    function step(now: number) {
      const dt = Math.min(0.1, (now - lastTs) / 1000)
      lastTs = now
      setPlayhead((prev) => {
        if (totalDuration <= 0) return 0
        const next = prev + dt * playbackRate
        if (next >= totalDuration) {
          if (loopEnabled) return 0
          setIsPlaying(false)
          return totalDuration
        }
        if (next <= 0) {
          if (loopEnabled && playbackRate < 0) return totalDuration
          setIsPlaying(false)
          setPlaybackRate(1)
          return 0
        }
        return next
      })
      rafId = window.requestAnimationFrame(step)
    }

    rafId = window.requestAnimationFrame(step)
    return () => window.cancelAnimationFrame(rafId)
  }, [isPlaying, loopEnabled, playbackRate, totalDuration])

  // Keep playhead within totalDuration on sequence changes
  useEffect(() => {
    setPlayhead((prev) => Math.min(prev, Math.max(0, totalDuration)))
  }, [totalDuration])

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      const next = !prev
      if (next) {
        if (playbackRate <= 0) setPlaybackRate(1)
        if (playhead >= totalDuration - 0.05 && totalDuration > 0) setPlayhead(0)
        if (viewMode === 0) setPipOpen(true)
      }
      return next
    })
  }, [playbackRate, playhead, totalDuration, viewMode])

  const handleCyclePlaybackRate = useCallback(() => {
    const steps = [0.5, 1, 1.5, 2]
    setPlaybackRate((prev) => {
      if (prev < 0) return 1
      const idx = steps.indexOf(prev)
      const next = steps[(idx + 1) % steps.length]
      showToast(`播放倍速已切换为 ${next}×`)
      return next
    })
  }, [showToast])

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev
      showToast(next ? '已静音监视器监听音轨' : '已恢复监视器监听音量')
      return next
    })
  }, [showToast])

  const handleToggleLoop = useCallback(() => {
    setLoopEnabled((prev) => {
      const next = !prev
      showToast(next ? '已开启循环播放' : '已切换为播完即停')
      return next
    })
  }, [showToast])

  const handleChangeViewMode = useCallback((nextMode: StudioViewMode) => {
    setViewMode(nextMode)
    if (nextMode !== 0) {
      setPipOpen(false)
    }
  }, [])

  const updateActiveSequence = useCallback(
    (updater: (seq: SequenceTrackData) => SequenceTrackData) => {
      setSequences((prev) => ({
        ...prev,
        [activeSequenceId]: updater(prev[activeSequenceId]),
      }))
    },
    [activeSequenceId],
  )

  const handleSplitClipAt = useCallback(
    (clipId: string, splitOffsetInSlot: number) => {
      const currentClips = stateRef.current.sequences[stateRef.current.activeSequenceId].clips
      const target = currentClips.find((item) => item.id === clipId)
      if (!target || splitOffsetInSlot <= 0.4 || splitOffsetInSlot >= target.slotDuration - 0.4) return
      recordHistory('切分片段')
      updateActiveSequence((seq) => {
        const idx = seq.clips.findIndex((item) => item.id === clipId)
        if (idx === -1) return seq
        const clip = seq.clips[idx]
        if (splitOffsetInSlot <= 0.4 || splitOffsetInSlot >= clip.slotDuration - 0.4) return seq

        const splitMediaPoint = Number(
          Math.min(clip.trimEnd - 0.3, clip.trimStart + splitOffsetInSlot * clip.speed).toFixed(2),
        )
        const leftPart: TimelineClip = {
          ...clip,
          slotDuration: Number(splitOffsetInSlot.toFixed(2)),
          trimEnd: splitMediaPoint,
          transitionOut: 'cut',
          transitionDuration: 0,
        }
        const rightSlot = Number((clip.slotDuration - splitOffsetInSlot).toFixed(2))
        const rightPart: TimelineClip = {
          ...clip,
          id: `${clip.id}-cut-${Date.now().toString(36)}`,
          title: `${clip.title}（后段）`,
          slotDuration: rightSlot,
          trimStart: splitMediaPoint,
          waveformSeed: clip.waveformSeed + 17,
        }
        const nextClips = [...seq.clips]
        nextClips.splice(idx, 1, leftPart, rightPart)
        return { ...seq, clips: nextClips }
      })
      showToast('已将片段一刀切为前后两段，可分别微调结尾、转场或按 Ctrl+Z 撤销。')
    },
    [recordHistory, showToast, updateActiveSequence],
  )

  const handleDeleteClip = useCallback(
    (clipId: string) => {
      const seqClips = stateRef.current.sequences[stateRef.current.activeSequenceId].clips
      const target = seqClips.find((item) => item.id === clipId)
      if (!target) return
      recordHistory('删除轨道片段')
      updateActiveSequence((seq) => {
        const nextClips = seq.clips.filter((clip) => clip.id !== clipId)
        if (stateRef.current.selectedClipId === clipId) {
          setSelectedClipId(nextClips[0]?.id ?? null)
        }
        return { ...seq, clips: nextClips }
      })
      showToast(`已从轨道移除 ${target.shotCode}（画布原节点完整保留，Ctrl+Z 可撤回）。`)
    },
    [recordHistory, showToast, updateActiveSequence],
  )

  // Global professional editing shortcuts: Space, J/K/L, Left/Right, Delete, Ctrl+Z/Shift+Z, Tab, V/C/S, ?
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return
      }

      const mod = event.ctrlKey || event.metaKey
      const lower = event.key.toLowerCase()

      if (mod && lower === 'z') {
        event.preventDefault()
        if (event.shiftKey) handleRedo()
        else handleUndo()
        return
      }
      if (mod && lower === 'y') {
        event.preventDefault()
        handleRedo()
        return
      }

      if (event.key === '?' || (event.shiftKey && event.key === '/')) {
        event.preventDefault()
        setToastMessage(null)
        setShortcutsOpen((prev) => !prev)
        return
      }

      if (shortcutsOpen || exportOpen) return

      if (event.code === 'Space') {
        event.preventDefault()
        handleTogglePlay()
        return
      }

      if (event.key === 'Tab') {
        event.preventDefault()
        setViewMode((prev) => {
          const next = ((prev + 1) % 3) as StudioViewMode
          if (next !== 0) setPipOpen(false)
          return next
        })
        return
      }

      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        setIsPlaying(false)
        setPlaybackRate(1)
        const delta = (event.shiftKey ? 1.0 : 0.1) * (event.key === 'ArrowRight' ? 1 : -1)
        setPlayhead((prev) => Math.min(totalDuration, Math.max(0, Number((prev + delta).toFixed(2)))))
        return
      }

      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedClipId) {
        event.preventDefault()
        handleDeleteClip(selectedClipId)
        return
      }

      if (mod || event.altKey) return

      if (lower === 'j') {
        event.preventDefault()
        setPlaybackRate((prev) => (isPlaying && prev < 0 ? Math.max(-2, prev - 0.5) : -1))
        setIsPlaying(true)
        if (viewMode === 0) setPipOpen(true)
        return
      }
      if (lower === 'k') {
        event.preventDefault()
        setIsPlaying(false)
        setPlaybackRate(1)
        return
      }
      if (lower === 'l') {
        event.preventDefault()
        setPlaybackRate((prev) => {
          if (!isPlaying || prev <= 0) return 1
          return prev < 1.5 ? 1.5 : 2
        })
        setIsPlaying(true)
        if (viewMode === 0) setPipOpen(true)
        return
      }

      if (lower === 'v') {
        setActiveTool('select')
        return
      }
      if (lower === 's') {
        setSnapEnabled((prev) => !prev)
        return
      }
      if (lower === 'c') {
        let cursor = 0
        for (const clip of currentSequence.clips) {
          const end = cursor + clip.slotDuration
          if (playhead > cursor + 0.45 && playhead < end - 0.45) {
            handleSplitClipAt(clip.id, Number((playhead - cursor).toFixed(2)))
            return
          }
          cursor = end
        }
        setActiveTool((prev) => (prev === 'blade' ? 'select' : 'blade'))
        showToast('已切换至切刀工具，点击轨道上任意视频片段即可分割。')
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    currentSequence.clips,
    exportOpen,
    handleDeleteClip,
    handleRedo,
    handleSplitClipAt,
    handleTogglePlay,
    handleUndo,
    isPlaying,
    playhead,
    selectedClipId,
    shortcutsOpen,
    showToast,
    totalDuration,
    viewMode,
  ])

  function handleNodesChange(changes: NodeChange<Node<StudioNodeData>>[]) {
    setNodes((prev) => applyNodeChanges(changes, prev))
  }

  function handleConnect(connection: Connection) {
    recordHistory('连接画布节点')
    setEdges((prev) => addEdge({ ...connection, type: 'smoothstep' }, prev))
    showToast('已建立画布节点叙事连线。')
  }

  function handleToggleCharacterLock(nodeId: string) {
    recordHistory('切换定妆封板')
    setNodes((prev) =>
      prev.map((node) => {
        if (node.id !== nodeId || node.data.kind !== 'character') return node
        const nextLocked = !node.data.locked
        showToast(
          nextLocked
            ? '角色定妆已封板锁定，后续生成镜头将保持一致外观。'
            : '已解除角色定妆封板，调整完特征后建议重新锁定。',
        )
        return {
          ...node,
          data: { ...node.data, locked: nextLocked },
        }
      }),
    )
  }

  function handleAddNodeToTimeline(nodeId: string) {
    const target = nodes.find((item) => item.id === nodeId)
    if (!target || target.data.kind !== 'shot') return
    recordHistory('加入时间轴')
    const data = target.data
    const activeTake = getActiveTake(data.takes, data.activeTakeId)
    const newClipId = `clip-${Date.now().toString(36)}`
    const startSec = getSequenceTotalDuration(currentSequence.clips)

    const newClip: TimelineClip = {
      id: newClipId,
      nodeId: target.id,
      shotCode: data.shotCode,
      title: data.title,
      artId: data.artId,
      takes: data.takes,
      activeTakeId: data.activeTakeId,
      slotDuration: activeTake.duration,
      trimStart: 0,
      trimEnd: activeTake.duration,
      subtitle: data.subtitle,
      voiceLabel: data.voiceScript,
      voiceGain: 92,
      transitionOut: 'cut',
      transitionDuration: 0,
      isAnimatic: data.status === 'animatic',
      speed: 1,
      waveformSeed: Math.floor(Math.random() * 90) + 15,
    }

    updateActiveSequence((seq) => ({ ...seq, clips: [...seq.clips, newClip] }))
    setNodes((prev) =>
      prev.map((item) =>
        item.id === nodeId && item.data.kind === 'shot'
          ? { ...item, data: { ...item.data, inTimeline: true } }
          : item,
      ),
    )
    setSelectedClipId(newClipId)
    setPlayhead(startSec + 0.1)
    showToast(`已将 ${data.shotCode}《${data.title}》追加至当前轨道末尾（免费入轨）。`)
  }

  function handleRerollNodeTake(nodeId: string) {
    const target = nodes.find((item) => item.id === nodeId)
    if (!target || target.data.kind !== 'shot') return
    recordHistory('重抽新版本')
    const data = target.data
    const nextIdx = data.takes.length + 1
    const variantIdx = (data.takes.length % 3) as 0 | 1 | 2
    const nextDuration = Number((3.4 + (nextIdx % 3) * 1.15).toFixed(1))
    const newTake: ShotTake = {
      id: `${nodeId}-t${nextIdx}-${Date.now().toString(36)}`,
      label: `T${nextIdx}`,
      variantIndex: variantIdx,
      duration: nextDuration,
      cameraNote: variantIdx === 1 ? '新抽青橙雨夜推镜' : variantIdx === 2 ? '新抽微距电影快剪' : '新抽暖金电影柔光',
      colorNote: variantIdx === 1 ? '青橙高动态' : variantIdx === 2 ? '复古胶片浅景深' : '暖琥珀光晕',
      createdAt: formatNowZh(),
      costUsd: 0.45,
    }

    setBalanceUsd((prev) => Math.max(0, Number((prev - 0.45).toFixed(2))))
    setNodes((prev) =>
      prev.map((item) =>
        item.id === nodeId && item.data.kind === 'shot'
          ? {
              ...item,
              data: {
                ...item.data,
                status: 'generating',
                progress: 24,
                takes: [...item.data.takes, newTake],
                activeTakeId: newTake.id,
              },
            }
          : item,
      ),
    )

    // Sync new take into any timeline clips referencing this node (Slot-Preserving!)
    setSequences((prev) => {
      const updated = { ...prev }
      for (const seqKey of Object.keys(updated) as SequenceId[]) {
        updated[seqKey] = {
          ...updated[seqKey],
          clips: updated[seqKey].clips.map((clip) =>
            clip.nodeId === nodeId
              ? {
                  ...clip,
                  takes: [...clip.takes, newTake],
                  activeTakeId: newTake.id,
                  trimStart: 0,
                  trimEnd: Math.min(newTake.duration, clip.slotDuration),
                }
              : clip,
          ),
        }
      }
      return updated
    })

    setTasks((prev) => [
      {
        id: `task-reroll-${Date.now().toString(36)}`,
        title: `${data.shotCode} ${data.title} · 新版本 ${newTake.label}`,
        nodeId,
        shotCode: data.shotCode,
        status: 'running',
        progress: 24,
        stageText: '单镜重抽已排队，正在渲染新版本画面',
        costUsd: 0.45,
        charged: true,
        updatedAt: formatNowZh(),
      },
      ...prev,
    ])
    showToast(`已为 ${data.shotCode} 发起新版本 ${newTake.label}（预估 $0.45），生成后将自动无损同步轨道。`)
  }

  function handleSelectNodeTake(nodeId: string, takeId: string) {
    recordHistory('更换镜头版本')
    setNodes((prev) =>
      prev.map((item) =>
        item.id === nodeId && item.data.kind === 'shot'
          ? { ...item, data: { ...item.data, activeTakeId: takeId } }
          : item,
      ),
    )

    setSequences((prev) => {
      const updated = { ...prev }
      for (const seqKey of Object.keys(updated) as SequenceId[]) {
        updated[seqKey] = {
          ...updated[seqKey],
          clips: updated[seqKey].clips.map((clip) => {
            if (clip.nodeId !== nodeId) return clip
            const nextTake = getActiveTake(clip.takes, takeId)
            return {
              ...clip,
              activeTakeId: takeId,
              trimStart: 0,
              trimEnd: nextTake.duration,
            }
          }),
        }
      }
      return updated
    })
  }

  function handleSelectClipTake(clipId: string, takeId: string) {
    const targetClip = currentSequence.clips.find((item) => item.id === clipId)
    if (!targetClip) return
    recordHistory('更换镜头版本')
    const nextTake = getActiveTake(targetClip.takes, takeId)

    updateActiveSequence((seq) => ({
      ...seq,
      clips: seq.clips.map((clip) => {
        if (clip.id !== clipId) return clip
        // Slot-Preserving: slotDuration strictly unchanged!
        return {
          ...clip,
          activeTakeId: takeId,
          trimStart: 0,
          trimEnd: nextTake.duration,
        }
      }),
    }))

    setNodes((prev) =>
      prev.map((item) =>
        item.id === targetClip.nodeId && item.data.kind === 'shot'
          ? { ...item, data: { ...item.data, activeTakeId: takeId } }
          : item,
      ),
    )

    const simulated: TimelineClip = {
      ...targetClip,
      activeTakeId: takeId,
      trimStart: 0,
      trimEnd: nextTake.duration,
    }
    const gap = getClipGapDuration(simulated)
    if (gap > 0) {
      showToast(
        `${targetClip.shotCode} 已切至 ${nextTake.label}（${nextTake.duration.toFixed(1)}s），已保持时长位不变并在尾端留出 ${gap.toFixed(1)}s 空余，可一键吸附补齐。`,
      )
    } else {
      showToast(
        `${targetClip.shotCode} 已切至 ${nextTake.label}（${nextTake.duration.toFixed(1)}s），后续镜头位置保持不变。`,
      )
    }
  }

  function handleCloseGap(clipId: string) {
    recordHistory('吸附补齐空余')
    updateActiveSequence((seq) => ({
      ...seq,
      clips: seq.clips.map((clip) => {
        if (clip.id !== clipId) return clip
        const effective = getEffectiveClipDuration(clip)
        return {
          ...clip,
          slotDuration: Number(effective.toFixed(2)),
        }
      }),
    }))
    showToast('已将短版本缺口吸附补齐，后续镜头自动前移对齐。')
  }

  function handleLocateNodeInTimeline(nodeId: string) {
    let cursor = 0
    for (const clip of currentSequence.clips) {
      if (clip.nodeId === nodeId) {
        if (viewMode === 0) setViewMode(1)
        setSelectedClipId(clip.id)
        setPlayhead(Number((cursor + 0.15).toFixed(2)))
        showToast(`已在时间轴定位 ${clip.shotCode}《${clip.title}》并同步监视器画面。`)
        return
      }
      cursor += clip.slotDuration
    }
    showToast('该镜头尚未加入当前序列，可点击「加入时间轴」一键入轨。')
  }

  function handleSelectClip(clipId: string, nodeId: string, clipStartSec: number) {
    setSelectedClipId(clipId)
    setPlayhead(Number((clipStartSec + 0.12).toFixed(2)))
    triggerFocusNode(nodeId)
  }

  function handleReorderClip(fromIdx: number, toIdx: number) {
    if (fromIdx === toIdx) return
    recordHistory('调整镜头顺序')
    updateActiveSequence((seq) => {
      if (fromIdx < 0 || toIdx < 0 || fromIdx >= seq.clips.length || toIdx >= seq.clips.length) return seq
      const next = [...seq.clips]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      return { ...seq, clips: next }
    })
    showToast('已调整时间轴镜头顺序。')
  }

  function handleChangeTransition(clipId: string, nextType: TransitionType) {
    recordHistory('修改接缝转场')
    updateActiveSequence((seq) => ({
      ...seq,
      clips: seq.clips.map((clip) =>
        clip.id === clipId
          ? { ...clip, transitionOut: nextType, transitionDuration: nextType === 'cut' ? 0 : 0.4 }
          : clip,
      ),
    }))
    const name = nextType === 'dissolve' ? '叠化 0.4s' : nextType === 'fadeBlack' ? '闪黑 0.4s' : '硬切'
    showToast(`已将接缝转场切换为「${name}」，播放经过接缝即可实时预览效果。`)
  }

  function handleCreateNewShot() {
    recordHistory('新建镜头')
    const code = `S0${shotCounterRef.current}`
    shotCounterRef.current += 1
    const newId = `node-shot-custom-${Date.now().toString(36)}`
    const baseTakes: ShotTake[] = [
      {
        id: `${newId}-t1`,
        label: 'T1',
        variantIndex: 0,
        duration: 4.5,
        cameraNote: '标准推进中景',
        colorNote: '星芒暖金胶片',
        createdAt: formatNowZh(),
        costUsd: 0.45,
      },
      {
        id: `${newId}-t2`,
        label: 'T2',
        variantIndex: 1,
        duration: 5.0,
        cameraNote: '雨夜青橙氛围',
        colorNote: '湿润冷蓝对比',
        createdAt: formatNowZh(),
        costUsd: 0.45,
      },
    ]

    const newNode: Node<ShotNodeData> = {
      id: newId,
      type: 'shotVideo',
      position: { x: 1380, y: 420 + (shotCounterRef.current % 3) * 40 },
      data: {
        kind: 'shot',
        shotCode: code,
        title: `新建分镜 · 夜雨情绪空镜`,
        artId: 'cat-window-warmth',
        status: 'ready',
        progress: 100,
        takes: baseTakes,
        activeTakeId: baseTakes[0].id,
        subtitle: '细雨打湿窗沿，暖灯映出柔和光晕。',
        voiceScript: '环境音 · 雨滴空镜',
        promptSummary: '新建空白分镜节点，支持连线角色定妆、重抽版本或一键加入底部时间轴。',
        inTimeline: false,
      },
    }

    setNodes((prev) => [...prev, newNode])
    triggerFocusNode(newId)
    showToast(`已在画布新建分镜节点 ${code}，可随时拖拽连线或加入时间轴。`)
  }

  function handleAutoLayout() {
    recordHistory('自动整理画布')
    setNodes((prev) => {
      let refIdx = 0
      let shotIdx = 0
      let zoneIdx = 0
      return prev.map((node) => {
        if (node.data.kind === 'zone') {
          const pos = { x: 28, y: 24 + zoneIdx * 520 }
          zoneIdx += 1
          return { ...node, position: pos }
        }
        if (node.data.kind === 'character') {
          return { ...node, position: { x: 42, y: 186 } }
        }
        if (node.data.kind === 'reference') {
          const pos = { x: 356, y: 112 + refIdx * 242 }
          refIdx += 1
          return { ...node, position: pos }
        }
        const col = Math.floor(shotIdx / 2)
        const row = shotIdx % 2
        shotIdx += 1
        return {
          ...node,
          position: { x: 696 + col * 342, y: 48 + row * 308 },
        }
      })
    })
    showToast('已按「定妆 → 参考帧 → 分镜成片」流向一键整理画布。')
  }

  function handleConfirmDirectorRun(
    template: DirectorTemplate,
    _customPrompt: string,
    freeAnimaticOnly: boolean,
  ) {
    recordHistory('生成分镜故事板')
    const batchKey = Date.now().toString(36)
    const baseY = 638
    const zoneId = `node-zone-${batchKey}`
    const totalCost = Number((template.shots.length * template.unitCostUsd).toFixed(2))

    const newZone: Node<StudioNodeData> = {
      id: zoneId,
      type: 'beatZone',
      position: { x: 42, y: baseY },
      data: {
        kind: 'zone',
        title: template.actTitle,
        actLabel: freeAnimaticOnly ? '免费动态故事板' : 'AI 导演新分镜群',
        beatCount: template.shots.length,
        estimatedCost: freeAnimaticOnly ? 0 : totalCost,
        toneSummary: template.toneSummary,
      },
    }

    const newShotNodes: Array<Node<ShotNodeData>> = []
    const newEdges: Edge[] = []
    const newClips: TimelineClip[] = []
    const startPlaySec = getSequenceTotalDuration(currentSequence.clips)

    template.shots.forEach((shot, idx) => {
      const nodeId = `node-dir-${batchKey}-${idx}`
      const takes: ShotTake[] = [
        {
          id: `${nodeId}-t1`,
          label: 'T1',
          variantIndex: 0,
          duration: shot.duration,
          cameraNote: '导演推荐构图',
          colorNote: '星芒映画基准',
          createdAt: formatNowZh(),
          costUsd: freeAnimaticOnly ? 0 : template.unitCostUsd,
        },
        {
          id: `${nodeId}-t2`,
          label: 'T2',
          variantIndex: 1,
          duration: Number((shot.duration + 0.6).toFixed(1)),
          cameraNote: '特写推镜备选',
          colorNote: '高反差电影调',
          createdAt: formatNowZh(),
          costUsd: template.unitCostUsd,
        },
        {
          id: `${nodeId}-t3`,
          label: 'T3',
          variantIndex: 2,
          duration: Number(Math.max(2.2, shot.duration - 1.5).toFixed(1)),
          cameraNote: '快节奏短版',
          colorNote: '柔和复古颗粒',
          createdAt: formatNowZh(),
          costUsd: template.unitCostUsd,
        },
      ]

      newShotNodes.push({
        id: nodeId,
        type: 'shotVideo',
        position: { x: 356 + idx * 342, y: baseY },
        data: {
          kind: 'shot',
          shotCode: shot.shotCode,
          title: shot.title,
          artId: shot.artId,
          status: freeAnimaticOnly ? 'animatic' : 'ready',
          progress: 100,
          takes,
          activeTakeId: takes[0].id,
          subtitle: shot.subtitle,
          voiceScript: shot.voiceScript,
          promptSummary: shot.promptSummary,
          inTimeline: true,
        },
      })

      if (idx > 0) {
        newEdges.push({
          id: `e-dir-${batchKey}-${idx}`,
          source: newShotNodes[idx - 1].id,
          target: nodeId,
          type: 'smoothstep',
        })
      }

      newClips.push({
        id: `clip-dir-${batchKey}-${idx}`,
        nodeId,
        shotCode: shot.shotCode,
        title: shot.title,
        artId: shot.artId,
        takes,
        activeTakeId: takes[0].id,
        slotDuration: shot.duration,
        trimStart: 0,
        trimEnd: shot.duration,
        subtitle: shot.subtitle,
        voiceLabel: shot.voiceScript,
        voiceGain: 92,
        transitionOut: idx < template.shots.length - 1 ? 'dissolve' : 'cut',
        transitionDuration: idx < template.shots.length - 1 ? 0.4 : 0,
        isAnimatic: freeAnimaticOnly,
        speed: 1,
        waveformSeed: 120 + idx * 29,
      })
    })

    setNodes((prev) => [...prev, newZone, ...newShotNodes])
    setEdges((prev) => [...prev, ...newEdges])
    updateActiveSequence((seq) => ({ ...seq, clips: [...seq.clips, ...newClips] }))

    if (!freeAnimaticOnly) {
      setBalanceUsd((prev) => Math.max(0, Number((prev - totalCost).toFixed(2))))
    }

    if (viewMode === 0) setViewMode(1)
    setSelectedClipId(newClips[0].id)
    setPlayhead(Number((startPlaySec + 0.08).toFixed(2)))
    setIsPlaying(true)
    window.setTimeout(() => triggerFocusNode(newShotNodes[0].id), 120)

    showToast(
      freeAnimaticOnly
        ? `已在画布新增《${template.name}》3 个分镜并组装免费动态故事板（$0.00），正在实时播放预演！`
        : `已确认生成《${template.name}》3 个分镜（计 $${totalCost.toFixed(2)}）并自动入轨开始播放！`,
    )
  }

  function handleAddAssetToCanvas(asset: LibraryAsset) {
    recordHistory('素材加入画布')
    const newId = `node-asset-${Date.now().toString(36)}`
    if (asset.kind === 'image') {
      setNodes((prev) => [
        ...prev,
        {
          id: newId,
          type: 'referenceFrame',
          position: { x: 356, y: 580 },
          data: {
            kind: 'reference',
            title: asset.title,
            frameRole: '环境光参考',
            artId: asset.artId,
            resolution: asset.resolution ?? '1920 × 1080',
            lensNote: '来自作品素材库 · 免费复用',
          },
        },
      ])
    } else {
      const dur = asset.duration ?? 5.0
      const takes: ShotTake[] = [
        {
          id: `${newId}-t1`,
          label: 'T1',
          variantIndex: 0,
          duration: dur,
          cameraNote: '已有成片素材',
          colorNote: '原片直出',
          createdAt: formatNowZh(),
          costUsd: 0,
        },
      ]
      setNodes((prev) => [
        ...prev,
        {
          id: newId,
          type: 'shotVideo',
          position: { x: 1384, y: 450 },
          data: {
            kind: 'shot',
            shotCode: `L0${shotCounterRef.current++}`,
            title: asset.title,
            artId: asset.artId,
            status: 'ready',
            progress: 100,
            takes,
            activeTakeId: takes[0].id,
            subtitle: `${asset.title}（素材库复用）`,
            voiceScript: '原声素材',
            promptSummary: asset.subtitle,
            inTimeline: false,
          },
        },
      ])
    }
    triggerFocusNode(newId)
    showToast(`已将「${asset.title}」加入无限画布。`)
  }

  function handleAddAssetToTimeline(asset: LibraryAsset) {
    if (asset.nodeId) {
      handleAddNodeToTimeline(asset.nodeId)
      return
    }
    recordHistory('素材直接入轨')
    const dur = asset.duration ?? 4.0
    const newClipId = `clip-lib-${Date.now().toString(36)}`
    const take: ShotTake = {
      id: `${newClipId}-t1`,
      label: 'T1',
      variantIndex: 0,
      duration: dur,
      cameraNote: '素材库原片',
      colorNote: '免费复用',
      createdAt: formatNowZh(),
      costUsd: 0,
    }
    const startSec = getSequenceTotalDuration(currentSequence.clips)
    const clip: TimelineClip = {
      id: newClipId,
      nodeId: 'node-ref-rain',
      shotCode: 'LIB',
      title: asset.title,
      artId: asset.artId,
      takes: [take],
      activeTakeId: take.id,
      slotDuration: dur,
      trimStart: 0,
      trimEnd: dur,
      subtitle: asset.title,
      voiceLabel: '素材库音轨',
      voiceGain: 90,
      transitionOut: 'cut',
      transitionDuration: 0,
      speed: 1,
      waveformSeed: 88,
    }
    updateActiveSequence((seq) => ({ ...seq, clips: [...seq.clips, clip] }))
    setSelectedClipId(newClipId)
    setPlayhead(startSec + 0.1)
    showToast(`已将「${asset.title}」直接入轨（已有片段 · 免费复用）。`)
  }

  function handleApplyBgmAsset(asset: LibraryAsset) {
    recordHistory('更换背景配乐')
    updateActiveSequence((seq) => ({
      ...seq,
      bgmTitle: `${asset.title}.wav`,
      bgmSeed: seq.bgmSeed + 37,
    }))
    showToast(`已将 A2 背景配乐切换为《${asset.title}》（内置免费配乐）。`)
  }

  function handleRetryDownloadTask(taskId: string) {
    setTasks((prev) =>
      prev.map((task) =>
        task.id === taskId
          ? {
              ...task,
              status: 'completed',
              stageText: '已免费重新下载原片并入库，未产生重复扣费',
              updatedAt: formatNowZh(),
              errorHint: undefined,
            }
          : task,
      ),
    )
    showToast('原片已重新下载成功，本次未产生任何重复扣费！')
  }

  const totalShotsCount = useMemo(
    () => nodes.filter((node) => node.data.kind === 'shot').length,
    [nodes],
  )

  return (
    <div className="studio-shell">
      <TopBar
        projectTitle={projectTitle}
        onRenameProject={(next) => {
          setProjectTitle(next)
          showToast(`项目已重命名为《${next}》`)
        }}
        viewMode={viewMode}
        onChangeViewMode={handleChangeViewMode}
        themePreset={themePreset}
        onChangeThemePreset={setThemePreset}
        balanceUsd={balanceUsd}
        tasks={tasks}
        onRetryDownloadTask={handleRetryDownloadTask}
        onFocusNode={(nodeId) => {
          if (viewMode === 2) setViewMode(1)
          triggerFocusNode(nodeId)
        }}
        onOpenExport={() => {
          setToastMessage(null)
          setExportOpen(true)
        }}
        onOpenShortcuts={() => {
          setToastMessage(null)
          setShortcutsOpen(true)
        }}
        onDismissToast={() => setToastMessage(null)}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        undoLabel={undoStack[undoStack.length - 1]?.label}
        redoLabel={redoStack[redoStack.length - 1]?.label}
        onUndo={handleUndo}
        onRedo={handleRedo}
        totalShotsCount={totalShotsCount}
      />

      <main className={`studio-workspace is-mode-${viewMode}`}>
        {viewMode !== 2 ? (
          <AiDirectorPanel
            collapsed={directorCollapsed}
            onToggleCollapse={() => setDirectorCollapsed((prev) => !prev)}
            balanceUsd={balanceUsd}
            assets={INITIAL_ASSETS}
            onConfirmDirectorRun={handleConfirmDirectorRun}
            onAddAssetToCanvas={handleAddAssetToCanvas}
            onAddAssetToTimeline={handleAddAssetToTimeline}
            onApplyBgmAsset={handleApplyBgmAsset}
          />
        ) : null}

        <div className="studio-stage-column">
          {viewMode !== 2 ? (
            <div className="studio-canvas-region">
              <CanvasStage
                nodes={nodes}
                edges={displayEdges}
                onNodesChange={handleNodesChange}
                onConnect={handleConnect}
                onSelectNode={setSelectedNodeId}
                selectedNodeId={selectedNodeId}
                focusRequest={focusRequest}
                onToggleCharacterLock={handleToggleCharacterLock}
                onAddNodeToTimeline={handleAddNodeToTimeline}
                onRerollNodeTake={handleRerollNodeTake}
                onLocateNodeInTimeline={handleLocateNodeInTimeline}
                onSelectNodeTake={handleSelectNodeTake}
                onCreateNewShot={handleCreateNewShot}
                onAutoLayout={handleAutoLayout}
                layoutKey={`${viewMode}-${directorCollapsed}-${dockHeight}`}
                toastMessage={toastMessage}
              />

              {/* Mode 0 Floating PiP Monitor (360x202) */}
              {viewMode === 0 && pipOpen ? (
                <div className="pip-anchor">
                  <MonitorPanel
                    sequence={currentSequence}
                    playhead={playhead}
                    isPlaying={isPlaying}
                    playbackRate={playbackRate}
                    muted={muted}
                    loopEnabled={loopEnabled}
                    variant="pip"
                    onTogglePlay={handleTogglePlay}
                    onSeek={setPlayhead}
                    onCyclePlaybackRate={handleCyclePlaybackRate}
                    onToggleMute={handleToggleMute}
                    onToggleLoop={handleToggleLoop}
                    onClosePip={() => {
                      setIsPlaying(false)
                      setPipOpen(false)
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          <TimelineDock
            viewMode={viewMode}
            onChangeViewMode={handleChangeViewMode}
            dockHeight={dockHeight}
            onResizeDockHeight={setDockHeight}
            sequences={sequences}
            activeSequenceId={activeSequenceId}
            onChangeSequenceId={(nextId) => {
              setActiveSequenceId(nextId)
              setPlayhead(0)
              setSelectedClipId(sequences[nextId].clips[0]?.id ?? null)
              showToast(`已切换至「${sequences[nextId].name}」，监视器画幅与字幕安全区已实时适配。`)
            }}
            playhead={playhead}
            isPlaying={isPlaying}
            playbackRate={playbackRate}
            muted={muted}
            loopEnabled={loopEnabled}
            onTogglePlay={handleTogglePlay}
            onSeek={setPlayhead}
            onCyclePlaybackRate={handleCyclePlaybackRate}
            onToggleMute={handleToggleMute}
            onToggleLoop={handleToggleLoop}
            selectedClipId={selectedClipId}
            onSelectClip={handleSelectClip}
            activeTool={activeTool}
            onChangeTool={setActiveTool}
            snapEnabled={snapEnabled}
            onToggleSnap={() => setSnapEnabled((prev) => !prev)}
            onSelectClipTake={handleSelectClipTake}
            onCloseGap={handleCloseGap}
            onBeginClipEdit={recordHistory}
            onUpdateClip={(clipId, updater) =>
              updateActiveSequence((seq) => ({
                ...seq,
                clips: seq.clips.map((clip) => (clip.id === clipId ? updater(clip) : clip)),
              }))
            }
            onSplitClipAt={handleSplitClipAt}
            onReorderClip={handleReorderClip}
            onDeleteClip={handleDeleteClip}
            onChangeTransition={handleChangeTransition}
            onUpdateSequenceAudio={(patch) =>
              updateActiveSequence((seq) => ({ ...seq, ...patch }))
            }
            canvasNodes={nodes}
            onAddNodeToTimeline={handleAddNodeToTimeline}
            onFocusCanvasNode={triggerFocusNode}
          />
        </div>
      </main>

      <ExportModal
        open={exportOpen}
        projectTitle={projectTitle}
        sequence={currentSequence}
        onClose={() => setExportOpen(false)}
      />

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      {/* 态 2（全屏多轨无画布时）将轻提示胶囊锚定在顶栏正下方居中，永不压盖任何时间轴轨道文字与波形 */}
      {viewMode === 2 && toastMessage ? (
        <div className="studio-toast is-top-center" role="status" aria-live="polite">
          <span className="studio-toast-dot" />
          <span>{toastMessage}</span>
        </div>
      ) : null}
    </div>
  )
}

const mountEl = document.getElementById('root')
if (mountEl) {
  createRoot(mountEl).render(
    <StrictMode>
      <StudioLabApp />
    </StrictMode>,
  )
}
