export type StudioViewMode = 0 | 1 | 2

export type StudioThemePreset = 'light' | 'dark' | 'hc-dark' | 'hc-light'

export type SequenceId = 'main-16-9' | 'teaser-9-16'

export type AspectRatio = '16:9' | '9:16'

export type TimelineTool = 'select' | 'blade'

export type TransitionType = 'cut' | 'dissolve' | 'fadeBlack'

export type SubtitlePosition = 'bottom' | 'center' | 'top'

export type SceneArtId =
  | 'cat-alley-rain'
  | 'cat-eaves-closeup'
  | 'cat-lamp-lookback'
  | 'cat-door-embrace'
  | 'cat-window-warmth'
  | 'cat-ref-sheet'
  | 'cat-scene-board'
  | 'coffee-bean-roast'
  | 'coffee-pour-over'
  | 'coffee-crema-macro'
  | 'shanhai-mist-peak'
  | 'shanhai-spirit-deer'
  | 'shanhai-ink-flight'

export interface ShotTake {
  id: string
  label: string
  variantIndex: 0 | 1 | 2
  duration: number
  cameraNote: string
  colorNote: string
  createdAt: string
  costUsd: number
}

export type ShotNodeStatus = 'ready' | 'generating' | 'animatic'

export interface CharacterNodeData {
  kind: 'character'
  title: string
  roleTag: string
  artId: SceneArtId
  locked: boolean
  consistencyScore: number
  promptSummary: string
  [key: string]: unknown
}

export interface ReferenceNodeData {
  kind: 'reference'
  title: string
  frameRole: '首帧参考' | '尾帧参考' | '环境光参考'
  artId: SceneArtId
  resolution: string
  lensNote: string
  [key: string]: unknown
}

export interface ShotNodeData {
  kind: 'shot'
  shotCode: string
  title: string
  artId: SceneArtId
  status: ShotNodeStatus
  progress: number
  takes: ShotTake[]
  activeTakeId: string
  subtitle: string
  voiceScript: string
  promptSummary: string
  inTimeline: boolean
  highlighted?: boolean
  [key: string]: unknown
}

export interface BeatZoneNodeData {
  kind: 'zone'
  title: string
  actLabel: string
  beatCount: number
  estimatedCost: number
  toneSummary: string
  [key: string]: unknown
}

export type StudioNodeData =
  | CharacterNodeData
  | ReferenceNodeData
  | ShotNodeData
  | BeatZoneNodeData

export interface TimelineClip {
  id: string
  nodeId: string
  shotCode: string
  title: string
  artId: SceneArtId
  takes: ShotTake[]
  activeTakeId: string
  slotDuration: number
  trimStart: number
  trimEnd: number
  subtitle: string
  voiceLabel: string
  voiceGain: number
  transitionOut: TransitionType
  transitionDuration: number
  isAnimatic?: boolean
  speed: number
  waveformSeed: number
}

export interface SequenceTrackData {
  id: SequenceId
  name: string
  shortLabel: string
  aspect: AspectRatio
  clips: TimelineClip[]
  bgmTitle: string
  bgmGain: number
  bgmFadeOutSec: number
  bgmSeed: number
  subtitlePosition: SubtitlePosition
}

export type TaskStatus = 'running' | 'download_failed' | 'completed'

export interface StudioTaskItem {
  id: string
  title: string
  nodeId: string
  shotCode: string
  status: TaskStatus
  progress: number
  stageText: string
  costUsd: number
  charged: boolean
  updatedAt: string
  errorHint?: string
}

export type AssetKind = 'image' | 'video' | 'audio'

export interface LibraryAsset {
  id: string
  kind: AssetKind
  title: string
  subtitle: string
  artId: SceneArtId
  duration?: number
  resolution?: string
  freeReuse: boolean
  tag: string
  nodeId?: string
}

export interface DirectorTemplate {
  id: string
  name: string
  badge: string
  prompt: string
  actTitle: string
  toneSummary: string
  unitCostUsd: number
  shots: Array<{
    shotCode: string
    title: string
    artId: SceneArtId
    duration: number
    subtitle: string
    voiceScript: string
    promptSummary: string
  }>
}
