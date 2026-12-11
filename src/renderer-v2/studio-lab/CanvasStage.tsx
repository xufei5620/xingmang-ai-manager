import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import {
  AlertTriangle,
  Clapperboard,
  Crosshair,
  Film,
  Hand,
  Image as ImageIcon,
  LayoutGrid,
  Lock,
  Map as MapIcon,
  Maximize2,
  MousePointer2,
  Plus,
  RefreshCw,
  Sparkles,
  Unlock,
  X,
} from 'lucide-react'
import { getArtThumbnailUrl } from './frame-renderer'
import { getActiveTake } from './mock-data'
import type {
  BeatZoneNodeData,
  CharacterNodeData,
  ReferenceNodeData,
  ShotNodeData,
  StudioNodeData,
} from './types'

interface CanvasActions {
  onToggleCharacterLock: (nodeId: string) => void
  onAddNodeToTimeline: (nodeId: string) => void
  onRerollNodeTake: (nodeId: string) => void
  onLocateNodeInTimeline: (nodeId: string) => void
  onSelectNodeTake: (nodeId: string, takeId: string) => void
  pulsingNodeId: string | null
  selectedNodeId: string | null
}

const CanvasActionsContext = createContext<CanvasActions | null>(null)

function useCanvasActions(): CanvasActions {
  const ctx = useContext(CanvasActionsContext)
  if (!ctx) {
    throw new Error('CanvasActionsContext 缺失')
  }
  return ctx
}

function BeatZoneNode({ id, data }: NodeProps<Node<BeatZoneNodeData>>) {
  const { selectedNodeId } = useCanvasActions()
  const isSelected = selectedNodeId === id
  return (
    <div className={`xm-node xm-node-zone ${isSelected ? 'is-selected' : ''}`}>
      <div className="xm-zone-top">
        <span className="xm-zone-act">{data.actLabel}</span>
        <span className="xm-zone-cost mono-num">预估 ${data.estimatedCost.toFixed(2)}</span>
      </div>
      <h3 className="xm-zone-title">{data.title}</h3>
      <p className="xm-zone-desc">{data.toneSummary}</p>
      <div className="xm-zone-foot">
        <span>含 {data.beatCount} 个镜头节点</span>
        <span>单镜独立结算</span>
      </div>
    </div>
  )
}

function CharacterSheetNode({ id, data }: NodeProps<Node<CharacterNodeData>>) {
  const { onToggleCharacterLock, pulsingNodeId, selectedNodeId } = useCanvasActions()
  const thumb = getArtThumbnailUrl(data.artId, 0, 1.4, 260, 146)
  const isPulsing = pulsingNodeId === id
  const isSelected = selectedNodeId === id

  return (
    <div
      className={`xm-node xm-node-character ${!data.locked ? 'is-unlocked' : ''} ${isSelected ? 'is-selected' : ''} ${isPulsing ? 'is-pulse-linked' : ''}`}
    >
      <div className="xm-node-head">
        <span className="xm-node-badge is-char">{data.roleTag}</span>
        <button
          type="button"
          className={`xm-lock-toggle nodrag ${data.locked ? 'is-locked' : 'is-open'}`}
          onClick={(event) => {
            event.stopPropagation()
            onToggleCharacterLock(id)
          }}
          title={data.locked ? '点击解除定妆封板' : '点击锁定角色定妆防跑脸'}
        >
          {data.locked ? <Lock size={11} /> : <Unlock size={11} />}
          <span>{data.locked ? '已封板锁定' : '未封板'}</span>
        </button>
      </div>

      {!data.locked ? (
        <div className="xm-unlock-alert">
          <AlertTriangle size={12} />
          <span>未封板提醒：请先确认定妆锁定，避免后续分镜主角走形。</span>
        </div>
      ) : null}

      <div className="xm-node-media">
        <img src={thumb} alt={data.title} draggable={false} />
        <span className="xm-media-chip">一致性 {data.consistencyScore}%</span>
      </div>

      <div className="xm-node-body">
        <strong>{data.title}</strong>
        <p>{data.promptSummary}</p>
      </div>

      <Handle type="source" position={Position.Right} className="xm-handle" />
    </div>
  )
}

function ReferenceFrameNode({ id, data }: NodeProps<Node<ReferenceNodeData>>) {
  const { pulsingNodeId, selectedNodeId } = useCanvasActions()
  const thumb = getArtThumbnailUrl(data.artId, 0, 2.2, 260, 146)
  const isPulsing = pulsingNodeId === id
  const isSelected = selectedNodeId === id

  return (
    <div className={`xm-node xm-node-ref ${isSelected ? 'is-selected' : ''} ${isPulsing ? 'is-pulse-linked' : ''}`}>
      <Handle type="target" position={Position.Left} className="xm-handle" />
      <div className="xm-node-head">
        <span className="xm-node-badge is-ref">
          <ImageIcon size={11} />
          <span>{data.frameRole}</span>
        </span>
        <span className="xm-node-meta mono-num">{data.resolution}</span>
      </div>

      <div className="xm-node-media">
        <img src={thumb} alt={data.title} draggable={false} />
        <span className="xm-media-chip">{data.lensNote}</span>
      </div>

      <div className="xm-node-body">
        <strong>{data.title}</strong>
      </div>
      <Handle type="source" position={Position.Right} className="xm-handle" />
    </div>
  )
}

function ShotVideoNode({ id, data }: NodeProps<Node<ShotNodeData>>) {
  const {
    onAddNodeToTimeline,
    onRerollNodeTake,
    onLocateNodeInTimeline,
    onSelectNodeTake,
    pulsingNodeId,
    selectedNodeId,
  } = useCanvasActions()

  const activeTake = getActiveTake(data.takes, data.activeTakeId)
  const thumb = getArtThumbnailUrl(data.artId, activeTake.variantIndex, 2.4, 280, 158)
  const isGenerating = data.status === 'generating'
  const isAnimatic = data.status === 'animatic'
  const isPulsing = pulsingNodeId === id
  const isSelected = selectedNodeId === id

  return (
    <div
      className={`xm-node xm-node-shot ${isGenerating ? 'is-generating' : ''} ${isSelected ? 'is-selected' : ''} ${isPulsing ? 'is-pulse-linked' : ''}`}
    >
      {isGenerating ? <span className="xm-border-beam" aria-hidden="true" /> : null}

      <div className="xm-node-floatbar nodrag">
        <button
          type="button"
          className="xm-float-btn is-gold"
          onClick={(event) => {
            event.stopPropagation()
            onAddNodeToTimeline(id)
          }}
        >
          <Film size={11} />
          <span>加入时间轴</span>
        </button>
        <button
          type="button"
          className="xm-float-btn"
          onClick={(event) => {
            event.stopPropagation()
            onRerollNodeTake(id)
          }}
        >
          <RefreshCw size={11} />
          <span>重抽新版本</span>
        </button>
        <button
          type="button"
          className="xm-float-btn"
          onClick={(event) => {
            event.stopPropagation()
            onLocateNodeInTimeline(id)
          }}
        >
          <Crosshair size={11} />
          <span>定位轨道</span>
        </button>
      </div>

      <Handle type="target" position={Position.Left} className="xm-handle" />

      <div className="xm-node-inner">
        <div className="xm-node-head">
          <div className="xm-shot-code-group">
            <span className="xm-shot-code mono-num">{data.shotCode}</span>
            <span
              className={`xm-status-pill ${
                isGenerating ? 'is-gen' : isAnimatic ? 'is-anim' : data.inTimeline ? 'is-in-track' : 'is-ready'
              }`}
            >
              {isGenerating ? (
                <span className="xm-shiny-text">生成中 {Math.round(data.progress)}%</span>
              ) : isAnimatic ? (
                '免费故事板'
              ) : data.inTimeline ? (
                '已入轨'
              ) : (
                '已就绪'
              )}
            </span>
          </div>
          <span className="xm-node-meta mono-num">{activeTake.duration.toFixed(1)}s</span>
        </div>

        <div className="xm-node-media">
          <img src={thumb} alt={data.title} draggable={false} />
          {isGenerating ? (
            <div className="xm-media-progress">
              <div className="xm-media-progress-bar" style={{ width: `${Math.min(100, data.progress)}%` }} />
            </div>
          ) : null}
          <span className="xm-media-chip">{activeTake.colorNote}</span>
        </div>

        <div className="xm-node-body">
          <strong>{data.title}</strong>
          <p>{data.promptSummary}</p>
        </div>

        <div className="xm-node-takes nodrag">
          <span className="xm-takes-label">版本栈</span>
          <div className="xm-take-pills">
            {data.takes.map((take) => {
              const active = take.id === activeTake.id
              return (
                <button
                  key={take.id}
                  type="button"
                  className={`xm-take-pill ${active ? 'is-active' : ''}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    onSelectNodeTake(id, take.id)
                  }}
                  title={`${take.label} · ${take.duration.toFixed(1)}s · ${take.cameraNote}`}
                >
                  {take.label}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      <Handle type="source" position={Position.Right} className="xm-handle" />
    </div>
  )
}

const STUDIO_NODE_TYPES: NodeTypes = {
  beatZone: BeatZoneNode,
  characterSheet: CharacterSheetNode,
  referenceFrame: ReferenceFrameNode,
  shotVideo: ShotVideoNode,
}

export interface CanvasStageProps {
  nodes: Array<Node<StudioNodeData>>
  edges: Edge[]
  onNodesChange: (changes: NodeChange<Node<StudioNodeData>>[]) => void
  onConnect: (connection: Connection) => void
  onSelectNode: (nodeId: string | null) => void
  selectedNodeId: string | null
  focusRequest: { nodeId: string; seq: number } | null
  onToggleCharacterLock: (nodeId: string) => void
  onAddNodeToTimeline: (nodeId: string) => void
  onRerollNodeTake: (nodeId: string) => void
  onLocateNodeInTimeline: (nodeId: string) => void
  onSelectNodeTake: (nodeId: string, takeId: string) => void
  onCreateNewShot: () => void
  onAutoLayout: () => void
  layoutKey?: string
}

function CanvasInner({
  nodes,
  edges,
  onNodesChange,
  onConnect,
  onSelectNode,
  selectedNodeId,
  focusRequest,
  onToggleCharacterLock,
  onAddNodeToTimeline,
  onRerollNodeTake,
  onLocateNodeInTimeline,
  onSelectNodeTake,
  onCreateNewShot,
  onAutoLayout,
  layoutKey,
}: CanvasStageProps) {
  const reactFlow = useReactFlow()
  const [navMode, setNavMode] = useState<'select' | 'pan'>('select')
  const [zoomPercent, setZoomPercent] = useState(72)
  const [pulsingNodeId, setPulsingNodeId] = useState<string | null>(null)
  const [minimapOpen, setMinimapOpen] = useState(() => window.innerWidth > 1360)

  const fitCanvasSafely = useCallback(
    (duration = 320) => {
      void reactFlow.fitView({ padding: 0.2, duration: 0 }).then(() => {
        const vp = reactFlow.getViewport()
        // 视口温和上抬 10px，既避开底部 56px 悬浮工具岛，也留足画布上沿呼吸空间
        void reactFlow.setViewport(
          { x: vp.x, y: vp.y - 10, zoom: Math.min(vp.zoom, 0.94) },
          { duration },
        )
        setZoomPercent(Math.round(Math.min(vp.zoom, 0.94) * 100))
      })
    },
    [reactFlow],
  )

  useEffect(() => {
    const timer = window.setTimeout(() => fitCanvasSafely(0), 120)
    return () => window.clearTimeout(timer)
  }, [fitCanvasSafely, layoutKey])

  useEffect(() => {
    function onResize() {
      if (window.innerWidth <= 1360) setMinimapOpen(false)
      fitCanvasSafely(0)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [fitCanvasSafely])

  useEffect(() => {
    if (!focusRequest) return
    const targetNode = nodes.find((item) => item.id === focusRequest.nodeId)
    if (!targetNode) return
    const width = targetNode.measured?.width ?? 272
    const height = targetNode.measured?.height ?? 248
    void reactFlow.setCenter(targetNode.position.x + width / 2, targetNode.position.y + height / 2, {
      zoom: 0.92,
      duration: 520,
    })
    setPulsingNodeId(focusRequest.nodeId)
    const timer = window.setTimeout(() => {
      setPulsingNodeId((current) => (current === focusRequest.nodeId ? null : current))
    }, 1850)
    return () => window.clearTimeout(timer)
  }, [focusRequest, nodes, reactFlow])

  function handleFitView() {
    fitCanvasSafely(360)
  }

  return (
    <CanvasActionsContext.Provider
      value={{
        onToggleCharacterLock,
        onAddNodeToTimeline,
        onRerollNodeTake,
        onLocateNodeInTimeline,
        onSelectNodeTake,
        pulsingNodeId,
        selectedNodeId,
      }}
    >
      <div className="canvas-stage">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={STUDIO_NODE_TYPES}
          onNodesChange={onNodesChange}
          onConnect={onConnect}
          onNodeClick={(_event, node) => onSelectNode(node.id)}
          onPaneClick={() => onSelectNode(null)}
          onMoveEnd={(_event, viewport) => setZoomPercent(Math.round(viewport.zoom * 100))}
          panOnDrag={navMode === 'pan' ? true : [1, 2]}
          selectionOnDrag={navMode === 'select'}
          panOnScroll
          zoomOnScroll
          fitView
          fitViewOptions={{ padding: 0.16 }}
          minZoom={0.25}
          maxZoom={1.85}
          defaultEdgeOptions={{
            type: 'smoothstep',
            style: { strokeWidth: 1.6 },
          }}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.25} className="xm-canvas-bg" />
          {minimapOpen ? (
            <MiniMap
              position="bottom-left"
              pannable
              zoomable
              className="xm-minimap"
              nodeColor={(node) => {
                const kind = (node.data as StudioNodeData | undefined)?.kind
                if (kind === 'character') return 'var(--gold)'
                if (kind === 'reference') return 'var(--info)'
                if (kind === 'zone') return 'var(--line-3)'
                return 'var(--text-2)'
              }}
            />
          ) : null}
        </ReactFlow>

        {minimapOpen ? (
          <div className="minimap-caption-bar">
            <span>画布缩略导航</span>
            <button
              type="button"
              className="minimap-close-btn"
              onClick={() => setMinimapOpen(false)}
              title="收起画布小地图"
              aria-label="收起画布小地图"
            >
              <X size={11} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="minimap-toggle-pill"
            onClick={() => setMinimapOpen(true)}
            title="展开画布缩略导航地图"
          >
            <MapIcon size={13} />
            <span>地图</span>
          </button>
        )}

        <div className="canvas-corner-hint">
          <Sparkles size={12} />
          <span>无限空间编排 · 点轨道片段自动居中聚焦对应镜头</span>
        </div>

        <div className="liquid-glass-island" role="toolbar" aria-label="画布悬浮工具岛">
          <button
            type="button"
            className={`island-btn ${navMode === 'select' ? 'is-active' : ''}`}
            onClick={() => setNavMode('select')}
            title="选择与框选工具"
          >
            <MousePointer2 size={14} />
            <span>选择</span>
          </button>
          <button
            type="button"
            className={`island-btn ${navMode === 'pan' ? 'is-active' : ''}`}
            onClick={() => setNavMode('pan')}
            title="手掌平移画布"
          >
            <Hand size={14} />
            <span>平移</span>
          </button>
          <span className="island-sep" aria-hidden="true" />
          <button
            type="button"
            className="island-btn is-gold"
            onClick={onCreateNewShot}
            title="在画布空白处新建一个分镜视频节点"
          >
            <Plus size={14} />
            <span>新建镜头</span>
          </button>
          <button
            type="button"
            className="island-btn"
            onClick={() => {
              onAutoLayout()
              window.setTimeout(() => fitCanvasSafely(380), 40)
            }}
            title="一键按叙事流向整理全部节点"
          >
            <LayoutGrid size={14} />
            <span>自动整理</span>
          </button>
          <button
            type="button"
            className="island-btn"
            onClick={handleFitView}
            title="缩放至刚好容纳全部画布内容"
          >
            <Maximize2 size={14} />
            <span>适应画布</span>
          </button>
          <span className="island-zoom mono-num">{zoomPercent}%</span>
        </div>
      </div>
    </CanvasActionsContext.Provider>
  )
}

export function CanvasStage(props: CanvasStageProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  )
}

export function ShotIconBadge() {
  return <Clapperboard size={12} />
}
