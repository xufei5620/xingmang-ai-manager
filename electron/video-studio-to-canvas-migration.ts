import {
  claimCanvasDefaultProjectFolder,
  describeCanvasDefaultProjectFolderFailure,
  releaseCanvasDefaultProjectFolderTree,
} from './canvas-default-project-folder'
import {
  parseCanvasProjectWorkflow,
  type PersistedTimelineAudioClip,
  type PersistedTimelineClip,
  type PersistedTimelineSubtitle,
  type PersistedWorkflowSequence,
} from './canvas-project-package'
import type { CanvasProjectAssetManager } from './canvas-project-asset-manager'
import { displayCanvasProjectName, type CanvasProjectStore } from './canvas-project-store'
import { isRecord } from './input-guards'
import type { OpenVideoProjectInCanvasInput, OpenVideoProjectInCanvasResult } from './ipc-contract'
import { MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES, videoStudioProjectKeyPattern } from './video-studio-project-store'

// 只读原工程。生成计划与已生成的素材分开处理，不能用计划时长填补缺失的媒体元数据。
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const UNSAFE_LOCATION_PREFIX = /^(?:[a-zA-Z]:[\\/]|\\\\|\/|https?:|data:|file:)/i
const CONTROL_CHARS = /[\x00-\x1F\x7F]/g
const MAXIMUM_MIGRATED_SHOTS = 64
const MAXIMUM_PROJECT_NAME_LENGTH = 160
const DEFAULT_SEQUENCE_ID = 'seq-main'
const DEFAULT_FPS = 30

const ALLOWED_ASPECT_RATIOS = new Set<PersistedWorkflowSequence['aspectRatio']>(['16:9', '9:16', '1:1', '4:3', '3:4'])

export const videoStudioMigrationMessages = {
  malformed: '打开视频工程的请求格式错误',
  unavailable: '暂时无法在创作工坊中打开该视频工程，请稍后重试。',
} as const

export interface VideoStudioMigrationShot {
  id: string
  prompt: string
  caption: string
  imageAssetId?: string
  seconds?: number
  clip?: {
    assetId: string
    width?: number
    height?: number
    durationSeconds?: number
  }
  borrowed?: boolean
  trimStart?: number
  trimEnd?: number
  requestId?: string
  unconfirmed?: boolean
  unrecorded?: boolean
}

export interface VideoStudioMigrationMusic {
  assetId: string
  name: string
  durationSeconds: number
  clipSound: 'normal' | 'quiet' | 'off'
}

export interface VideoStudioMigrationProject {
  version: 1
  title: string
  settings: {
    idea: string
    secondsPerShot: number
    aspect: PersistedWorkflowSequence['aspectRatio']
    captions: boolean
    textModel: string
    textGroup: string
    videoModel: string
    videoGroup: string
    imageModel: string
    imageGroup: string
    transition: 'cut' | 'fade'
    fadeOut: boolean
    captionSize: 'small' | 'medium' | 'large'
    captionPosition: 'bottom' | 'middle' | 'top'
  }
  shots: VideoStudioMigrationShot[]
  music?: VideoStudioMigrationMusic
  exported?: {
    assetId: string
    width?: number
    height?: number
    durationSeconds?: number
  }
}

export interface ConvertedVideoStudioWorkflow {
  content: string
  workflow: Record<string, unknown>
  sequence: PersistedWorkflowSequence
  shotCount: number
}

interface ParsedVideoProjectInput extends OpenVideoProjectInCanvasInput {
  project: VideoStudioMigrationProject
}

export interface VideoStudioToCanvasOpenerOptions {
  assets: Pick<CanvasProjectAssetManager, 'resolveOwnedFilePath'>
  isCurrent: () => boolean
  projects: Pick<CanvasProjectStore, 'create' | 'save' | 'setArchived' | 'remove'>
  defaultProjectsDirectory: () => string
  openCanvasProject: (projectId: string) => Promise<boolean>
}

export type VideoStudioToCanvasOpener = (
  userId: number,
  input: ParsedVideoProjectInput,
) => Promise<OpenVideoProjectInCanvasResult>

function cleanSingleLineText(value: unknown, maximum: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum).trim()
}

function cleanMultiLineText(value: unknown, maximum: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').slice(0, maximum)
}

function safeNonPathLabel(value: string, fallback: string, maximum: number): string {
  let text = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum).trim()
  while (text && UNSAFE_LOCATION_PREFIX.test(text)) {
    text = text.replace(UNSAFE_LOCATION_PREFIX, '').trim()
  }
  return text || fallback
}

function safeNonPathId(value: unknown, fallback: string, maximum: number): string {
  if (typeof value !== 'string') return fallback
  const cleaned = value.replace(CONTROL_CHARS, '').trim().slice(0, maximum)
  if (!cleaned || UNSAFE_LOCATION_PREFIX.test(cleaned)) return fallback
  return cleaned
}

function validAssetId(value: unknown): string | undefined {
  return typeof value === 'string' && ASSET_ID_PATTERN.test(value) ? value : undefined
}

function positiveFinite(value: unknown, maximum: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= maximum ? value : undefined
}

function nonNegativeFinite(value: unknown, maximum: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum ? value : undefined
}

function positiveInteger(value: unknown, maximum: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : undefined
}

function assertFields(value: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(value).some((field) => !fields.includes(field))) throw new Error(videoStudioMigrationMessages.malformed)
}

function parseClipRef(value: unknown): VideoStudioMigrationShot['clip'] | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(videoStudioMigrationMessages.malformed)
  assertFields(value, ['assetId', 'thumbnailUrl', 'width', 'height', 'durationSeconds'])
  const assetId = validAssetId(value.assetId)
  if (!assetId) throw new Error(videoStudioMigrationMessages.malformed)
  const width = positiveInteger(value.width, 16_384)
  const height = positiveInteger(value.height, 16_384)
  const durationSeconds = positiveFinite(value.durationSeconds, 86_400)
  return {
    assetId,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  }
}

function parseMigrationProject(value: unknown): VideoStudioMigrationProject {
  if (!isRecord(value)) throw new Error(videoStudioMigrationMessages.malformed)
  let serializedSize = 0
  try {
    serializedSize = Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    throw new Error(videoStudioMigrationMessages.malformed)
  }
  if (serializedSize > MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES) {
    throw new Error('视频工程超出 1 MB 安全上限，无法转换')
  }
  if (value.version !== undefined && value.version !== 1) {
    throw new Error('不支持的视频工程版本')
  }
  assertFields(value, ['version', 'title', 'settings', 'shots', 'music', 'exported'])
  if (!Array.isArray(value.shots) || (value.settings !== undefined && !isRecord(value.settings))) {
    throw new Error(videoStudioMigrationMessages.malformed)
  }
  const rawSettings = isRecord(value.settings) ? value.settings : {}
  const aspectCandidate = rawSettings.aspect
  const aspect: PersistedWorkflowSequence['aspectRatio'] = (
    typeof aspectCandidate === 'string' && ALLOWED_ASPECT_RATIOS.has(aspectCandidate as PersistedWorkflowSequence['aspectRatio'])
  )
    ? aspectCandidate as PersistedWorkflowSequence['aspectRatio']
    : '9:16'
  const secondsPerShot = positiveFinite(rawSettings.secondsPerShot, 60) ?? 6
  const transition = rawSettings.transition === 'fade' ? 'fade' : 'cut'
  const captionSize = rawSettings.captionSize === 'small' || rawSettings.captionSize === 'large'
    ? rawSettings.captionSize
    : 'medium'
  const captionPosition = rawSettings.captionPosition === 'top' || rawSettings.captionPosition === 'middle'
    ? rawSettings.captionPosition
    : 'bottom'

  const rawShots = value.shots
  if (rawShots.length > MAXIMUM_MIGRATED_SHOTS) {
    throw new Error('视频工程镜头数量超出安全上限')
  }
  const shots: VideoStudioMigrationShot[] = Array.from(rawShots, (entry, index) => {
    if (!isRecord(entry)) throw new Error(videoStudioMigrationMessages.malformed)
    // 只接受工作台的嵌套 image。imageAssetId、候选列表、宿主路径与账号字段均不能由调用方补进来。
    assertFields(entry, [
      'id', 'prompt', 'caption', 'image', 'seconds', 'clip', 'borrowed', 'trimStart', 'trimEnd',
      'requestId', 'unconfirmed', 'unrecorded', 'drawing', 'drawError', 'status', 'stage', 'progress', 'delayed', 'error',
    ])
    let imageAssetId: string | undefined
    if (entry.image !== undefined) {
      if (!isRecord(entry.image)) throw new Error(videoStudioMigrationMessages.malformed)
      assertFields(entry.image, ['assetId', 'url'])
      imageAssetId = validAssetId(entry.image.assetId)
      if (!imageAssetId || (entry.image.url !== undefined && entry.image.url !== `xingmang-asset://image/${imageAssetId}`)) {
        throw new Error(videoStudioMigrationMessages.malformed)
      }
    }
    const clip = parseClipRef(entry.clip)
    const seconds = positiveFinite(entry.seconds, 60)
    const trimStart = nonNegativeFinite(entry.trimStart, 86_400)
    const trimEnd = nonNegativeFinite(entry.trimEnd, 86_400)
    if ((entry.trimStart !== undefined && trimStart === undefined) || (entry.trimEnd !== undefined && trimEnd === undefined)
      || (!clip && (trimStart || trimEnd))) throw new Error(`第 ${index + 1} 段的裁剪时间无效，请检查原视频工程`)
    if (clip && clip.durationSeconds === undefined) throw new Error(`无法确认第 ${index + 1} 段的源时长，请在作品库检查原视频后重试`)
    const requestId = typeof entry.requestId === 'string' && entry.requestId.trim().length > 0
      ? safeNonPathId(entry.requestId, '', 160) || undefined
      : undefined
    return {
      id: safeNonPathId(entry.id, `shot-${index + 1}`, 128),
      prompt: cleanMultiLineText(entry.prompt, 10_000),
      caption: cleanMultiLineText(entry.caption, 2_000),
      ...(imageAssetId ? { imageAssetId } : {}),
      ...(seconds !== undefined ? { seconds } : {}),
      ...(clip ? { clip } : {}),
      ...(entry.borrowed === true ? { borrowed: true } : {}),
      ...(trimStart !== undefined && trimStart > 0 ? { trimStart } : {}),
      ...(trimEnd !== undefined && trimEnd > 0 ? { trimEnd } : {}),
      ...(requestId ? { requestId } : {}),
      ...(entry.unconfirmed === true ? { unconfirmed: true } : {}),
      ...(entry.unrecorded === true ? { unrecorded: true } : {}),
    }
  })

  let music: VideoStudioMigrationMusic | undefined
  if (value.music !== undefined) {
    if (!isRecord(value.music)) throw new Error(videoStudioMigrationMessages.malformed)
    assertFields(value.music, ['assetId', 'name', 'durationSeconds', 'clipSound'])
    const assetId = validAssetId(value.music.assetId)
    if (!assetId) throw new Error(videoStudioMigrationMessages.malformed)
    const durationSeconds = positiveFinite(value.music.durationSeconds, 86_400)
    if (!durationSeconds) throw new Error('无法确认配乐时长，请在作品库检查配乐后重试')
    music = {
      assetId,
      name: safeNonPathLabel(cleanSingleLineText(value.music.name, 160), '背景音乐', 160),
      durationSeconds,
      clipSound: value.music.clipSound === 'quiet' || value.music.clipSound === 'off' ? value.music.clipSound : 'normal',
    }
  }

  const exported = parseClipRef(value.exported)

  return {
    version: 1,
    title: cleanSingleLineText(value.title, MAXIMUM_PROJECT_NAME_LENGTH),
    settings: {
      idea: cleanMultiLineText(rawSettings.idea, 4_000),
      secondsPerShot,
      aspect,
      captions: rawSettings.captions !== false,
      textModel: cleanSingleLineText(rawSettings.textModel, 512),
      textGroup: cleanSingleLineText(rawSettings.textGroup, 128),
      videoModel: cleanSingleLineText(rawSettings.videoModel, 512),
      videoGroup: cleanSingleLineText(rawSettings.videoGroup, 128),
      imageModel: cleanSingleLineText(rawSettings.imageModel, 512),
      imageGroup: cleanSingleLineText(rawSettings.imageGroup, 128),
      transition,
      fadeOut: rawSettings.fadeOut === true,
      captionSize,
      captionPosition,
    },
    shots,
    ...(music ? { music } : {}),
    ...(exported ? { exported } : {}),
  }
}

export function parseOpenVideoProjectInCanvasInput(value: unknown): ParsedVideoProjectInput {
  if (!isRecord(value)) throw new Error(videoStudioMigrationMessages.malformed)
  const keys = Object.keys(value)
  if (keys.some((key) => key !== 'projectKey' && key !== 'name' && key !== 'project')) {
    throw new Error(videoStudioMigrationMessages.malformed)
  }
  if (typeof value.projectKey !== 'string' || !videoStudioProjectKeyPattern.test(value.projectKey)) {
    throw new Error(videoStudioMigrationMessages.malformed)
  }
  if (typeof value.name !== 'string') throw new Error(videoStudioMigrationMessages.malformed)
  const name = value.name.trim()
  if (name.length === 0 || name.length > MAXIMUM_PROJECT_NAME_LENGTH || /[\x00-\x1F\x7F]/.test(name)) {
    throw new Error(videoStudioMigrationMessages.malformed)
  }
  const project = parseMigrationProject(value.project)
  return { projectKey: value.projectKey, name, project }
}

function mapCaptionPosition(position: VideoStudioMigrationProject['settings']['captionPosition']): PersistedTimelineSubtitle['position'] {
  if (position === 'middle') return 'center'
  if (position === 'top') return 'top'
  return 'bottom'
}

function mapCaptionSize(size: VideoStudioMigrationProject['settings']['captionSize']): PersistedTimelineSubtitle['size'] {
  if (size === 'small') return 'sm'
  if (size === 'large') return 'lg'
  return 'md'
}

function clipAudioGain(music: VideoStudioMigrationMusic | undefined): { gain: number; muted: boolean } {
  if (!music || music.clipSound === 'normal') return { gain: 1, muted: false }
  if (music.clipSound === 'quiet') return { gain: 0.3, muted: false }
  return { gain: 0, muted: true }
}

function musicTrackGain(clipSound: VideoStudioMigrationMusic['clipSound']): number {
  if (clipSound === 'quiet') return 0.7
  if (clipSound === 'off') return 0.9
  return 0.3
}

export function convertVideoStudioProjectToCanvasWorkflow(rawProject: unknown, rawName: string): ConvertedVideoStudioWorkflow {
  return buildVideoStudioWorkflow(parseMigrationProject(rawProject), rawName)
}

// 去掉二进制浮点相减产生的尾差。保留源的真实出点，不把短片段延长到任意的最小时长。
function cutSeconds(seconds: number): number {
  return Number(seconds.toFixed(9))
}

function buildVideoStudioWorkflow(project: VideoStudioMigrationProject, rawName: string): ConvertedVideoStudioWorkflow {
  const projectName = cleanSingleLineText(rawName, MAXIMUM_PROJECT_NAME_LENGTH) || project.title || '视频工程'
  const sequenceName = safeNonPathLabel(projectName, '主序列', MAXIMUM_PROJECT_NAME_LENGTH)

  const nodes: Array<Record<string, unknown>> = []
  const edges: Array<Record<string, unknown>> = []
  const clips: PersistedTimelineClip[] = []
  const subtitles: PersistedTimelineSubtitle[] = []
  const usedClipIds = new Set<string>()
  const { gain: videoGain, muted: videoMuted } = clipAudioGain(project.music)

  let cursorSeconds = 0
  const shotCount = project.shots.length

  for (let index = 0; index < shotCount; index += 1) {
    const shot = project.shots[index]
    const shotNumber = index + 1
    const videoNodeId = `shot-video-${shotNumber}`
    const x = index * 420
    const seconds = shot.seconds ?? project.settings.secondsPerShot
    const clampedSeconds = Math.max(1, Math.min(15, Math.round(seconds)))

    if (shot.imageAssetId) {
      const imageNodeId = `shot-image-${shotNumber}`
      nodes.push({
        id: imageNodeId,
        kind: 'image-input',
        definitionVersion: 1,
        position: { x, y: 0 },
        data: {
          prompt: '',
          model: '',
          result: {
            kind: 'image',
            assetId: shot.imageAssetId,
            localUrl: `xingmang-asset://image/${shot.imageAssetId}`,
          },
          settings: { title: `镜头 ${shotNumber} 首帧` },
        },
      })
      edges.push({
        id: `edge-shot-${shotNumber}-image`,
        source: imageNodeId,
        sourceHandle: 'out:image',
        target: videoNodeId,
        targetHandle: 'in:images',
      })
    }

    const nodeSettings: Record<string, unknown> = {
      title: `镜头 ${shotNumber}`,
      migratedFromVideoStudio: true,
      ...(shot.borrowed ? { borrowed: true } : {}),
      ...(shot.requestId ? { requestId: shot.requestId } : {}),
      ...(shot.unconfirmed ? { unconfirmed: true } : {}),
      ...(shot.unrecorded ? { unrecorded: true } : {}),
    }

    const videoData: Record<string, unknown> = {
      prompt: shot.prompt,
      model: project.settings.videoModel,
      ...(project.settings.videoGroup ? { group: project.settings.videoGroup } : {}),
      seconds: String(clampedSeconds),
      settings: nodeSettings,
    }
    if (shot.clip) {
      videoData.candidateAssetIds = [shot.clip.assetId]
      videoData.result = {
        kind: 'video',
        assetId: shot.clip.assetId,
        localUrl: `xingmang-asset://video/${shot.clip.assetId}`,
        mimeType: 'video/mp4',
        ...(shot.clip.width !== undefined ? { width: shot.clip.width } : {}),
        ...(shot.clip.height !== undefined ? { height: shot.clip.height } : {}),
        ...(shot.clip.durationSeconds !== undefined ? { durationSeconds: shot.clip.durationSeconds } : {}),
      }
    }

    nodes.push({
      id: videoNodeId,
      kind: 'video-generate',
      definitionVersion: 1,
      position: { x, y: 240 },
      data: videoData,
    })

    let clipId = shot.id
    if (usedClipIds.has(clipId)) clipId = `clip-${shotNumber}-${usedClipIds.size + 1}`
    usedClipIds.add(clipId)

    const sourceDuration = shot.clip?.durationSeconds
    const trimInSeconds = shot.trimStart ?? 0
    // 旧工作台记录从末尾去掉的长度，画布记录源上的绝对出点。未生成的镜头只占一个计划时段。
    const trimOutSeconds = shot.trimEnd ? cutSeconds((sourceDuration ?? 0) - shot.trimEnd) : sourceDuration ?? seconds
    const durationSeconds = cutSeconds(trimOutSeconds - trimInSeconds)
    if (durationSeconds < 0.2) throw new Error(`第 ${shotNumber} 段裁剪后不足 0.2 秒，请在原视频工程中调整裁剪`)
    const isLast = index === shotCount - 1
    const transitionOut: PersistedTimelineClip['transitionOut'] = !isLast && project.settings.transition === 'fade'
      ? { kind: 'dissolve', durationSeconds: 0.5 }
      : isLast && project.settings.fadeOut
        ? { kind: 'fade-black', durationSeconds: 0.8 }
        : { kind: 'cut', durationSeconds: 0 }

    const timelineClip: PersistedTimelineClip = {
      id: clipId,
      sourceNodeId: videoNodeId,
      ...(shot.clip ? { assetId: shot.clip.assetId } : {}),
      mediaKind: 'video',
      label: `镜头 ${shotNumber}`,
      startSeconds: cursorSeconds,
      durationSeconds,
      ...(sourceDuration !== undefined ? { sourceDurationSeconds: sourceDuration } : {}),
      trimInSeconds,
      trimOutSeconds,
      linkMode: 'slot-preserving',
      gain: videoGain,
      muted: videoMuted,
      ...(shot.borrowed ? { borrowed: true } : {}),
      ...(shot.requestId ? { requestId: shot.requestId } : {}),
      ...(shot.unconfirmed ? { unconfirmed: true } : {}),
      ...(shot.unrecorded ? { unrecorded: true } : {}),
      transitionOut,
    }
    clips.push(timelineClip)

    if (project.settings.captions && shot.caption.trim().length > 0) {
      subtitles.push({
        id: `sub-${shotNumber}`,
        clipId,
        text: shot.caption,
        startSeconds: timelineClip.startSeconds,
        durationSeconds: timelineClip.durationSeconds,
        position: mapCaptionPosition(project.settings.captionPosition),
        size: mapCaptionSize(project.settings.captionSize),
      })
    }

    cursorSeconds = cutSeconds(cursorSeconds + durationSeconds)
  }

  const audioClips: PersistedTimelineAudioClip[] = []
  if (project.music) {
    nodes.push({
      id: 'studio-music',
      kind: 'audio-input',
      definitionVersion: 1,
      position: { x: 0, y: 560 },
      data: {
        prompt: '',
        model: '',
        result: {
          kind: 'audio',
          assetId: project.music.assetId,
          localUrl: `xingmang-asset://audio/${project.music.assetId}`,
          durationSeconds: project.music.durationSeconds,
        },
        settings: { title: project.music.name },
      },
    })
    audioClips.push({
      id: 'audio-music-1',
      track: 'a2-music',
      assetId: project.music.assetId,
      label: project.music.name,
      startSeconds: 0,
      durationSeconds: project.music.durationSeconds,
      trimInSeconds: 0,
      gain: musicTrackGain(project.music.clipSound),
      muted: false,
      ...(project.settings.fadeOut ? { fadeOutSeconds: 1.5 } : {}),
    })
  }

  const sequence: PersistedWorkflowSequence = {
    id: DEFAULT_SEQUENCE_ID,
    name: sequenceName,
    aspectRatio: project.settings.aspect,
    fps: DEFAULT_FPS,
    clips,
    ...(subtitles.length > 0 ? { subtitles } : {}),
    ...(audioClips.length > 0 ? { audioClips } : {}),
    ...(project.exported ? { exportedAssetId: project.exported.assetId } : {}),
  }

  const mediaGroups: Record<string, string> = {}
  if (project.settings.imageGroup) mediaGroups.image = project.settings.imageGroup
  if (project.settings.videoGroup) mediaGroups.video = project.settings.videoGroup
  if (project.settings.textGroup) mediaGroups.text = project.settings.textGroup
  if (project.settings.imageModel) mediaGroups.imageModel = project.settings.imageModel
  if (project.settings.videoModel) mediaGroups.videoModel = project.settings.videoModel
  if (project.settings.textModel) mediaGroups.textModel = project.settings.textModel

  const workflow: Record<string, unknown> = {
    schemaVersion: 2,
    name: projectName,
    viewport: { x: 0, y: 0, zoom: 1 },
    ...(Object.keys(mediaGroups).length > 0 ? { mediaGroups } : {}),
    nodes,
    edges,
    sequences: [sequence],
    activeSequenceId: DEFAULT_SEQUENCE_ID,
  }

  const content = JSON.stringify(workflow)
  // 落盘前再走画布自己的持久化白名单。
  const verified = parseCanvasProjectWorkflow(content)
  return {
    content,
    workflow: verified.workflow,
    sequence,
    shotCount,
  }
}

export function createVideoStudioToCanvasOpener(options: VideoStudioToCanvasOpenerOptions): VideoStudioToCanvasOpener {
  function assertCurrent(): void {
    if (!options.isCurrent()) throw new Error('账号已切换，请重新打开原工程')
  }

  return async function openVideoProjectInCanvas(userId, parsed) {
    assertCurrent()
    const converted = buildVideoStudioWorkflow(parsed.project, parsed.name)
    const verified = new Set<string>()
    async function requireOwned(kind: 'image' | 'video' | 'audio', assetId: string): Promise<void> {
      const key = kind + assetId
      if (verified.has(key)) return
      assertCurrent()
      try {
        await options.assets.resolveOwnedFilePath(userId, assetId, kind)
      } catch {
        throw new Error('当前账号的作品库中找不到工程引用的素材，请检查后重试')
      }
      verified.add(key)
    }
    for (const shot of parsed.project.shots) {
      if (shot.imageAssetId) await requireOwned('image', shot.imageAssetId)
      if (shot.clip) await requireOwned('video', shot.clip.assetId)
    }
    if (parsed.project.music) await requireOwned('audio', parsed.project.music.assetId)
    if (parsed.project.exported) await requireOwned('video', parsed.project.exported.assetId)
    assertCurrent()

    let directory: string
    try {
      directory = claimCanvasDefaultProjectFolder(options.defaultProjectsDirectory(), parsed.name)
    } catch (error) {
      throw new Error(`无法在「星芒画布」文件夹中新建工坊项目（${describeCanvasDefaultProjectFolderFailure(error)}），原视频工程未受影响。`)
    }

    let createdProjectId: string | undefined
    try {
      const created = await options.projects.create(userId, parsed.name, directory)
      createdProjectId = created.project.id
      assertCurrent()
      const saved = await options.projects.save(userId, created.project.id, converted.content)
      assertCurrent()
      const opened = await options.openCanvasProject(saved.id)
      return {
        projectId: saved.id,
        projectName: displayCanvasProjectName(saved.name),
        opened,
        shotCount: converted.shotCount,
      }
    } catch (error) {
      if (createdProjectId) {
        await options.projects.setArchived(userId, createdProjectId, true).catch(() => undefined)
        await options.projects.remove(userId, createdProjectId).catch(() => undefined)
      }
      releaseCanvasDefaultProjectFolderTree(directory)
      throw error
    }
  }
}
