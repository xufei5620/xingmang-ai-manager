import type {
  PersistedTimelineAudioClip,
  PersistedTimelineClip,
  PersistedTimelineSubtitle,
  PersistedWorkflowSequence,
  WorkflowEdge,
  WorkflowFile,
  WorkflowNode,
  WorkflowSequenceAspectRatio,
} from '../model'
import { maximumWorkflowEdges, maximumWorkflowNodes } from '../persistence/workflow-schema'
import { parseWorkflowFile, serializeWorkflow } from '../persistence/workflow-serializer'
import type { TimelineDocumentState } from './timeline-store'
import { dramaPreflightBlockReasons } from '../library/drama-graph'
import { defaultImageModel, defaultVideoModel } from '../models'
import { videoRequestParameters } from '../lib/video-request-protocol'

export interface DirectorShotSpec {
  title: string
  scene: string
  actionPrompt: string
  subtitle: string
  durationSeconds: number
  actTitle: string
  carryPreviousFrame?: boolean
}

export interface DirectorScriptTemplate {
  id: string
  title: string
  summary: string
  aspectRatio: WorkflowSequenceAspectRatio
  characterName: string
  characterPrompt: string
  sceneName: string
  scenePrompt: string
  musicLabel: string
  shots: readonly DirectorShotSpec[]
}

export interface DirectorStoryboardInput {
  /** One-sentence creative concept or script idea from the user. */
  idea: string
  /** Optional preset template ID from DIRECTOR_SCRIPT_TEMPLATES. */
  templateId?: string
  aspectRatio?: WorkflowSequenceAspectRatio
  imageModel?: string
  videoModel?: string
  /** Existing node IDs to avoid collisions when appending into an open workflow. */
  existingNodeIds?: readonly string[]
  existingEdgeIds?: readonly string[]
  existingSequences?: readonly PersistedWorkflowSequence[]
  /** Origin offset on the infinite canvas. */
  origin?: { x: number; y: number }
  /**
   * Drama gate (G3): by default newly created character/scene reference nodes
   * start unsealed (`draft`) so downstream shots require explicit look-lock
   * confirmation before paid generation. Callers may pass `preSealed: true`
   * only when binding already-confirmed assets.
   */
  preSealed?: boolean
  createdAt?: Date
}

export interface DirectorStoryboardPreflightSummary {
  paidNodeIds: string[]
  imageNodeCount: number
  videoNodeCount: number
  requiresDramaSeal: boolean
  dramaBlockedNodeIds: string[]
  dramaBlockReasons: Record<string, string>
  estimatedPaidSteps: number
  createdAtLabel: string
}

export interface DirectorStoryboardPlan {
  title: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  sequence: PersistedWorkflowSequence
  preflightSummary: DirectorStoryboardPreflightSummary
}

export const DIRECTOR_SCRIPT_TEMPLATES: readonly DirectorScriptTemplate[] = [
  {
    id: 'rainy-orange-cat',
    title: '雨夜橘猫归家记',
    summary: '4 镜温情电影感短片 · 霓虹雨街到暖光推门',
    aspectRatio: '16:9',
    characterName: '雨夜橘猫',
    characterPrompt: '毛发湿润蓬松的胖橘猫，琥珀色大眼睛，脖戴褪色红布铃铛项圈，电影级写实光影',
    sceneName: '旧城雨夜巷口',
    scenePrompt: '潮湿青石板老街，暖黄路灯与微弱霓虹倒影在水洼中，细密雨丝，温暖电影调色',
    musicLabel: '配乐占位：雨夜钢琴轻吟（未选音频）',
    shots: [
      {
        title: '镜头 1 · 霓虹雨街远景',
        scene: '第一幕 · 寻路',
        actTitle: '第一幕 · 雨夜寻路',
        actionPrompt: '广角低机位跟拍，橘猫踩过倒映暖黄街灯的雨洼，轻盈穿行老街巷口',
        subtitle: '雨落下来的时候，整条街只剩暖黄的灯还在等它。',
        durationSeconds: 5,
      },
      {
        title: '镜头 2 · 屋檐躲雨特写',
        scene: '第一幕 · 寻路',
        actTitle: '第一幕 · 雨夜寻路',
        actionPrompt: '近景浅景深特写，橘猫缩在木屋檐下轻轻甩落胡须上的雨珠，望向远处亮灯的窗',
        subtitle: '它抖了抖耳朵，记住那扇窗里飘出的饭菜香。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 3 · 街灯回眸',
        scene: '第二幕 · 归家',
        actTitle: '第二幕 · 推门重逢',
        actionPrompt: '中景慢推镜头，橘猫跑上石阶在暖灯下回眸轻叫一声，雨幕在逆光中泛起金色光斑',
        subtitle: '拐过最后一级石阶，熟悉的声音就在门后。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 4 · 推门抱起定格',
        scene: '第二幕 · 归家',
        actTitle: '第二幕 · 推门重逢',
        actionPrompt: '室内暖调逆光，木门打开，主人弯腰用干毛巾将橘猫稳稳抱入怀中，镜头缓缓拉远',
        subtitle: '无论淋了多远的雨，总有一盏灯为你留着门。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
    ],
  },
  {
    id: 'artisan-coffee-ad',
    title: '精品手冲咖啡商业片',
    summary: '4 镜高质感商业广告 · 磨豆到拉花慢动作',
    aspectRatio: '16:9',
    characterName: '咖啡师手部与器皿',
    characterPrompt: '极简陶土手冲滤杯与细口手冲壶，深色胡桃木吧台，商业级高速微距布光',
    sceneName: '清晨精品咖啡馆',
    scenePrompt: '晨光斜射穿过落地窗，空气中飘散柔和蒸汽与光柱，温润极简木质空间',
    musicLabel: '配乐占位：慵懒爵士律动（未选音频）',
    shots: [
      {
        title: '镜头 1 · 烘焙豆落入磨豆机',
        scene: '第一幕 · 唤醒',
        actTitle: '第一幕 · 晨光唤醒',
        actionPrompt: '超微距慢动作，深烘咖啡豆倾泻落入铜色豆仓，金色晨光勾勒油脂纹理',
        subtitle: '清晨的第一缕香气，从这一颗埃塞俄比亚豆开始。',
        durationSeconds: 4,
      },
      {
        title: '镜头 2 · 热水焖蒸开花',
        scene: '第一幕 · 唤醒',
        actTitle: '第一幕 · 晨光唤醒',
        actionPrompt: '俯拍慢镜头，细水流画圈注入咖啡粉床，粉层均匀鼓起细腻泡沫并升腾白雾',
        subtitle: '九十二度的耐心，让风味在三十秒里慢慢苏醒。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 3 · 琥珀液滴落杯',
        scene: '第二幕 · 呈现',
        actTitle: '第二幕 · 醇香定格',
        actionPrompt: '侧逆光特写，晶莹琥珀色咖啡液顺着玻璃分享壶壁滑落，映出温暖星芒高光',
        subtitle: '柑橘与焦糖的尾韵，干净得像清晨的阳光。',
        durationSeconds: 4,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 4 · 端杯举镜收尾',
        scene: '第二幕 · 呈现',
        actTitle: '第二幕 · 醇香定格',
        actionPrompt: '平滑横移中景，咖啡杯静置在阳光洒落的木桌中央，热气袅袅，留出品牌落版空间',
        subtitle: '这一杯，献给认真开始的一天。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
    ],
  },
  {
    id: 'shan-hai-donghua',
    title: '国风山海漫剧预告',
    summary: '4 镜东方奇幻竖屏漫剧 · 云海灵鹿与星河古卷',
    aspectRatio: '9:16',
    characterName: '青衫旅人与九色灵鹿',
    characterPrompt: '国风厚涂动画风格，青衫墨发少年与周身泛起柔金星辉的白鹿，线条克制高级',
    sceneName: '云海昆仑古阙',
    scenePrompt: '层峦叠嶂的丹青云海，悬空古石桥与飘浮星灯，水墨与鎏金交融的光影质感',
    musicLabel: '配乐占位：古筝箫声意境（未选音频）',
    shots: [
      {
        title: '镜头 1 · 云海古卷舒展',
        scene: '第一幕 · 启卷',
        actTitle: '第一幕 · 山海启卷',
        actionPrompt: '竖屏大远景，水墨云海翻涌散开，金色星纹在群峰间铺展成山海古图',
        subtitle: '山海之外，有灵境藏于云雾深处。',
        durationSeconds: 5,
      },
      {
        title: '镜头 2 · 灵鹿踏云现身',
        scene: '第一幕 · 启卷',
        actTitle: '第一幕 · 山海启卷',
        actionPrompt: '中景仰拍，九色灵鹿轻跃古桥，蹄下绽开点点鎏金萤光，衣袂随风翻飞',
        subtitle: '传闻见鹿者，能听见千年前的风声。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 3 · 少年执灯对望',
        scene: '第二幕 · 赴约',
        actTitle: '第二幕 · 星河赴约',
        actionPrompt: '正反打近景特写，青衫少年抬起纸灯照亮鹿眸，灯火映出星辰流转',
        subtitle: '这一次，我们不再只是过客。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 4 · 并肩奔赴星河',
        scene: '第二幕 · 赴约',
        actTitle: '第二幕 · 星河赴约',
        actionPrompt: '大纵深航拍拉镜，少年与灵鹿并肩踏上云桥，前方星河渐明，画面定格留白',
        subtitle: '山海新章，此刻启程。',
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
    ],
  },
]

export function formatStoryboardTimestamp(date: Date = new Date()): string {
  return date.toLocaleString('zh-CN', { hour12: false })
}

function splitIdeaSentences(idea: string): string[] {
  return idea
    .replace(/\r\n/g, '\n')
    .split(/[。！？!?\n；;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function buildCustomShots(idea: string): {
  title: string
  characterName: string
  characterPrompt: string
  sceneName: string
  scenePrompt: string
  musicLabel: string
  shots: DirectorShotSpec[]
} {
  const trimmed = idea.trim() || '雨夜城市里的温暖相遇'
  const sentences = splitIdeaSentences(trimmed)
  const title = (sentences[0] ?? trimmed).slice(0, 24)
  const beat1 = sentences[0] ?? trimmed
  const beat2 = sentences[1] ?? `近景刻画细节：${beat1}`
  const beat3 = sentences[2] ?? `情绪转折推进：${beat1}`
  const beat4 = sentences[3] ?? `温暖定格收尾：${beat1}`
  // 补位的镜头描述只喂给生成，字幕只放客户自己写的句子：短创意不把「近景刻画细节：…」这类提示词打在画面上。
  function writtenSubtitle(index: number): string {
    return (sentences[index] ?? '').slice(0, 60)
  }
  return {
    title,
    characterName: '主角定妆',
    characterPrompt: `围绕「${title}」设计的主角定妆照，服装与五官保持跨镜一致，自然电影光影`,
    sceneName: '主场景定妆',
    scenePrompt: `围绕「${title}」设计的核心环境空镜，统一色调与光线方向，层次分明`,
    musicLabel: '配乐占位：轻盈电影氛围（未选音频）',
    shots: [
      {
        title: '镜头 1 · 建立全景',
        scene: '第一幕 · 开篇',
        actTitle: '第一幕 · 氛围建立',
        actionPrompt: `广角建立镜头，自然光线铺陈场景氛围：${beat1}`,
        subtitle: beat1.slice(0, 60),
        durationSeconds: 5,
      },
      {
        title: '镜头 2 · 人物近景',
        scene: '第一幕 · 开篇',
        actTitle: '第一幕 · 氛围建立',
        actionPrompt: `中近景柔和推镜，突出主体神态与细节：${beat2}`,
        subtitle: writtenSubtitle(1),
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 3 · 动作推进',
        scene: '第二幕 · 展开',
        actTitle: '第二幕 · 情绪收束',
        actionPrompt: `平滑跟拍镜头，承接上一镜尾帧继续推进：${beat3}`,
        subtitle: writtenSubtitle(2),
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
      {
        title: '镜头 4 · 定格落版',
        scene: '第二幕 · 展开',
        actTitle: '第二幕 · 情绪收束',
        actionPrompt: `缓慢拉远定格，留出干净呼吸空间与光影余韵：${beat4}`,
        subtitle: writtenSubtitle(3),
        durationSeconds: 5,
        carryPreviousFrame: true,
      },
    ],
  }
}

function layerIds(sequence: PersistedWorkflowSequence): string[] {
  return [sequence.id, ...sequence.clips.map((clip) => clip.id),
    ...(sequence.subtitles ?? []).map((sub) => sub.id), ...(sequence.audioClips ?? []).map((audio) => audio.id)]
}

function reservedIds(graphIds: string[], sequences: readonly PersistedWorkflowSequence[]): Set<string> {
  const ids = new Set(graphIds)
  for (const sequence of sequences) {
    for (const id of layerIds(sequence)) ids.add(id)
    // A retained edit may still refer to a deleted node. Never reconnect it by accident.
    for (const clip of sequence.clips) if (clip.sourceNodeId) ids.add(clip.sourceNodeId)
  }
  return ids
}

function allocateId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
  }
}

/**
 * Whether the chosen video model takes a first and a last frame, so a shot can
 * start on the previous shot's keyframe. Grok takes one picture only, and the
 * run preflight refuses a second one; such shots start from their own keyframe.
 */
export function directorVideoModelTakesStartEndFrames(model: string): boolean {
  try {
    videoRequestParameters({ model, prompt: '首尾帧检查', seconds: '5', imageCount: 2 })
    return true
  } catch {
    return false
  }
}

/**
 * The shortest length the chosen video model accepts that is at least the
 * shot's planned length. MiniMax takes 5 to 15 seconds only; a 4-second shot
 * would be refused before it runs. Unknown models keep the planned length.
 */
export function directorShotSecondsForModel(model: string, plannedSeconds: number): number {
  const planned = Math.min(15, Math.max(1, Math.round(plannedSeconds)))
  for (let seconds = planned; seconds <= 15; seconds += 1) {
    try {
      videoRequestParameters({ model, prompt: '时长检查', seconds: String(seconds), imageCount: 1 })
      return seconds
    } catch {
      // Try the next whole second.
    }
  }
  return planned
}

function imageSizeForAspectRatio(aspectRatio: WorkflowSequenceAspectRatio): string {
  switch (aspectRatio) {
    case '9:16': return '720x1280'
    case '1:1': return '1024x1024'
    case '4:3': return '1536x1152'
    case '3:4': return '1152x1536'
    default: return '1280x720'
  }
}

/**
 * Generates an offline structured canvas graph (with Section groups, drama
 * look-lock reference nodes respecting G3, shot/image/video chain with
 * start/end frame linking) plus a free Animatic timeline sequence ready for
 * immediate preview. Never starts any paid request; callers must route
 * `preflightSummary.paidNodeIds` through RunPreflight (G1).
 */
export function buildDirectorStoryboardPlan(input: DirectorStoryboardInput): DirectorStoryboardPlan {
  const template = input.templateId
    ? DIRECTOR_SCRIPT_TEMPLATES.find((entry) => entry.id === input.templateId)
    : undefined
  const spec = template ?? buildCustomShots(input.idea)
  const aspectRatio = input.aspectRatio ?? template?.aspectRatio ?? '16:9'
  const imageModel = input.imageModel?.trim() || defaultImageModel
  const videoModel = input.videoModel?.trim() || defaultVideoModel
  const carriesPreviousFrame = directorVideoModelTakesStartEndFrames(videoModel)
  const imageSize = imageSizeForAspectRatio(aspectRatio)
  const originX = input.origin?.x ?? 80
  const originY = input.origin?.y ?? 80
  const takenIds = reservedIds([...(input.existingNodeIds ?? []), ...(input.existingEdgeIds ?? [])], input.existingSequences ?? [])
  const nodes: WorkflowNode[] = []
  const edges: WorkflowEdge[] = []

  // Section 0: Look-lock / asset seal group (respects drama-gate G3).
  const sealGroupId = allocateId('dir-group-looklock', takenIds)
  const charNodeId = allocateId('dir-character', takenIds)
  const sceneNodeId = allocateId('dir-scene', takenIds)
  const isSealed = input.preSealed === true

  nodes.push(
    {
      id: sealGroupId,
      kind: 'group',
      definitionVersion: 1,
      position: { x: originX, y: originY },
      width: 340,
      height: 460,
      data: {
        prompt: '',
        model: '',
        status: 'idle',
        settings: { title: '定妆封板区 · 保持跨镜头形象一致' },
      },
    },
    {
      id: charNodeId,
      kind: 'drama-character',
      definitionVersion: 1,
      parentId: sealGroupId,
      position: { x: 24, y: 56 },
      data: {
        prompt: spec.characterPrompt,
        model: imageModel,
        size: imageSize,
        status: 'idle',
        settings: {
          title: spec.characterName,
          name: spec.characterName,
          elementId: charNodeId,
          assetKind: 'character',
          appearance: spec.characterPrompt,
          locked: isSealed,
        },
      },
    },
    {
      id: sceneNodeId,
      kind: 'drama-scene',
      definitionVersion: 1,
      parentId: sealGroupId,
      position: { x: 24, y: 248 },
      data: {
        prompt: spec.scenePrompt,
        model: imageModel,
        size: imageSize,
        status: 'idle',
        settings: {
          title: spec.sceneName,
          name: spec.sceneName,
          elementId: sceneNodeId,
          assetKind: 'scene',
          appearance: spec.scenePrompt,
          locked: isSealed,
        },
      },
    },
  )

  const actOrder: string[] = []
  for (const shot of spec.shots) {
    if (!actOrder.includes(shot.actTitle)) actOrder.push(shot.actTitle)
  }
  const actGroups = new Map<string, { groupId: string; x: number; count: number }>()
  actOrder.forEach((actTitle, actIndex) => {
    const groupId = allocateId(`dir-group-act-${actIndex + 1}`, takenIds)
    const x = originX + 400 + actIndex * 760
    const shotsInAct = spec.shots.filter((shot) => shot.actTitle === actTitle).length
    actGroups.set(actTitle, { groupId, x, count: 0 })
    nodes.push({
      id: groupId,
      kind: 'group',
      definitionVersion: 1,
      position: { x, y: originY },
      width: 710,
      height: Math.max(300, shotsInAct * 210 + 90),
      data: {
        prompt: '',
        model: '',
        status: 'idle',
        settings: { title: actTitle },
      },
    })
  })

  const clips: PersistedTimelineClip[] = []
  const subtitles: PersistedTimelineSubtitle[] = []
  const paidNodeIds: string[] = []
  let imageNodeCount = 0
  let videoNodeCount = 0
  let cursorSeconds = 0
  let previousImageNodeId: string | null = null

  spec.shots.forEach((shot, shotIndex) => {
    const act = actGroups.get(shot.actTitle)!
    const rowY = 60 + act.count * 205
    act.count += 1

    const shotSeconds = directorShotSecondsForModel(videoModel, shot.durationSeconds)
    const shotNodeId = allocateId(`dir-shot-${shotIndex + 1}`, takenIds)
    const frameNodeId = allocateId(`dir-frame-${shotIndex + 1}`, takenIds)
    const videoNodeId = allocateId(`dir-video-${shotIndex + 1}`, takenIds)

    nodes.push(
      {
        id: shotNodeId,
        kind: 'drama-shot',
        definitionVersion: 1,
        parentId: act.groupId,
        position: { x: 24, y: rowY },
        data: {
          prompt: shot.actionPrompt,
          model: '',
          status: 'idle',
          settings: {
            title: shot.title,
            shotId: `S${String(shotIndex + 1).padStart(2, '0')}`,
            scene: shot.scene,
            action: shot.actionPrompt,
            subtitle: shot.subtitle,
            gate: input.preSealed ? 'ready' : 'blocked',
          },
        },
      },
      {
        id: frameNodeId,
        kind: 'image-generate',
        definitionVersion: 1,
        parentId: act.groupId,
        position: { x: 256, y: rowY },
        data: {
          prompt: `${shot.actionPrompt}（参考定妆与环境保持画面连贯）`,
          model: imageModel,
          size: imageSize,
          status: 'idle',
          settings: { title: `${shot.title} · 首帧` },
        },
      },
      {
        id: videoNodeId,
        kind: 'video-generate',
        definitionVersion: 1,
        parentId: act.groupId,
        position: { x: 486, y: rowY },
        data: {
          prompt: shot.actionPrompt,
          model: videoModel,
          seconds: String(shotSeconds),
          size: imageSize,
          status: 'idle',
          settings: { title: `${shot.title} · 视频` },
        },
      },
    )

    paidNodeIds.push(frameNodeId, videoNodeId)
    imageNodeCount += 1
    videoNodeCount += 1

    // Wire character & scene seal nodes -> shot -> first-frame image -> video.
    edges.push(
      {
        id: allocateId(`dir-edge-char-${shotIndex + 1}`, takenIds),
        source: charNodeId,
        sourceHandle: 'out:image',
        target: shotNodeId,
        targetHandle: 'in:images',
      },
      {
        id: allocateId(`dir-edge-scene-${shotIndex + 1}`, takenIds),
        source: sceneNodeId,
        sourceHandle: 'out:image',
        target: shotNodeId,
        targetHandle: 'in:images',
      },
      {
        id: allocateId(`dir-edge-shot-frame-${shotIndex + 1}`, takenIds),
        source: shotNodeId,
        sourceHandle: 'out:text',
        target: frameNodeId,
        targetHandle: 'in:text',
      },
    )

    // Start/end frame continuity: the video's pictures go in connection order,
    // so the previous keyframe is connected first (start frame) and this
    // shot's keyframe second (end frame). Each shot then ends where the next
    // one starts. Connected the other way round, every shot played backwards
    // into the previous one.
    if (shot.carryPreviousFrame && previousImageNodeId && carriesPreviousFrame) {
      edges.push({
        id: allocateId(`dir-edge-continuity-${shotIndex + 1}`, takenIds),
        source: previousImageNodeId,
        sourceHandle: 'out:image',
        target: videoNodeId,
        targetHandle: 'in:images',
      })
    }
    edges.push({
      id: allocateId(`dir-edge-frame-video-${shotIndex + 1}`, takenIds),
      source: frameNodeId,
      sourceHandle: 'out:image',
      target: videoNodeId,
      targetHandle: 'in:images',
    })
    previousImageNodeId = frameNodeId

    const clipId = allocateId(`animatic-clip-${shotIndex + 1}`, takenIds)
    clips.push({
      id: clipId,
      sourceNodeId: videoNodeId,
      takeId: 'animatic',
      mediaKind: 'video',
      label: shot.title,
      startSeconds: cursorSeconds,
      durationSeconds: shotSeconds,
      sourceDurationSeconds: shotSeconds,
      trimInSeconds: 0,
      trimOutSeconds: shotSeconds,
      linkMode: 'slot-preserving',
      gain: 1,
      muted: false,
      transitionOut: shotIndex < spec.shots.length - 1
        ? { kind: 'dissolve', durationSeconds: 0.4 }
        : { kind: 'cut', durationSeconds: 0 },
    })

    if (shot.subtitle) {
      subtitles.push({
        id: allocateId(`animatic-sub-${shotIndex + 1}`, takenIds),
        clipId,
        text: shot.subtitle,
        startSeconds: cursorSeconds,
        durationSeconds: shotSeconds,
        position: aspectRatio === '9:16' ? 'center' : 'bottom',
        size: 'md',
      })
    }
    cursorSeconds += shotSeconds
  })

  const audioClips: PersistedTimelineAudioClip[] = cursorSeconds > 0
    ? [{
      id: allocateId('animatic-bgm-1', takenIds),
      track: 'a2-music',
      label: spec.musicLabel,
      startSeconds: 0,
      durationSeconds: cursorSeconds,
      trimInSeconds: 0,
      gain: 0.65,
      muted: false,
      fadeOutSeconds: Math.min(2, cursorSeconds / 2),
    }]
    : []

  const sequence: PersistedWorkflowSequence = {
    id: allocateId(`seq-animatic-${aspectRatio.replace(':', 'x')}`, takenIds),
    name: `${spec.title} · 动态分镜（${aspectRatio}）`,
    aspectRatio,
    fps: 24,
    clips,
    subtitles,
    audioClips,
  }

  // Evaluate G3 drama gate using the kernel's own drama-graph module.
  const dramaNodes = nodes.map((node) => ({ id: node.id, type: node.kind, data: node.data }))
  const dramaBlockReasons = dramaPreflightBlockReasons(dramaNodes, edges)
  const dramaBlockedNodeIds = Object.keys(dramaBlockReasons)

  return {
    title: spec.title,
    nodes,
    edges,
    sequence,
    preflightSummary: {
      paidNodeIds,
      imageNodeCount,
      videoNodeCount,
      requiresDramaSeal: dramaBlockedNodeIds.length > 0,
      dramaBlockedNodeIds,
      dramaBlockReasons,
      estimatedPaidSteps: paidNodeIds.length,
      createdAtLabel: formatStoryboardTimestamp(input.createdAt),
    },
  }
}

/** Recheck the live graph, including edits made after the preview was built. */
export function validateDirectorAppend(
  current: WorkflowFile,
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  next: TimelineDocumentState,
): void {
  if (current.nodes.length + nodes.length > maximumWorkflowNodes || current.edges.length + edges.length > maximumWorkflowEdges) {
    throw new Error('画布节点或连线已达上限，未添加分镜')
  }
  const proposed = { ...current, nodes: [...current.nodes, ...nodes], edges: [...current.edges, ...edges], ...next }
  const sequence = next.sequences.at(-1)
  if (!sequence || sequence.id !== next.activeSequenceId || !sequence.clips.length) throw new Error('分镜序列无效，未添加分镜')
  const ids = reservedIds([...current.nodes, ...current.edges].map(({ id }) => id), next.sequences.slice(0, -1))
  for (const id of [...nodes.map((node) => node.id), ...edges.map((edge) => edge.id), ...layerIds(sequence)]) {
    if (ids.has(id)) throw new Error('工程内容已变化，请重新规划分镜')
    ids.add(id)
  }
  const newNodes = new Set(nodes.map(({ id }) => id))
  const clipIds = new Set(sequence.clips.map((clip) => clip.id))
  if (sequence.clips.some((clip) => !clip.sourceNodeId || !newNodes.has(clip.sourceNodeId))
    || sequence.subtitles?.some((sub) => sub.clipId && !clipIds.has(sub.clipId))
    || edges.some((edge) => !newNodes.has(edge.source) || !newNodes.has(edge.target))) {
    throw new Error('分镜与画布节点不匹配，未添加分镜')
  }
  // Exercise the same byte limit and sanitizer as a subsequent project open.
  const saved = parseWorkflowFile(serializeWorkflow(proposed))
  if (!saved || saved.nodes.length !== proposed.nodes.length || saved.edges.length !== proposed.edges.length
    || saved.sequences?.length !== next.sequences.length || saved.activeSequenceId !== next.activeSequenceId) {
    throw new Error('工程无法完整保存，请检查内容和大小后再添加分镜')
  }
}
