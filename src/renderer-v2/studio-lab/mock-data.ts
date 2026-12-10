import type { Edge, Node } from '@xyflow/react'
import type {
  DirectorTemplate,
  LibraryAsset,
  SequenceId,
  SequenceTrackData,
  ShotTake,
  StudioNodeData,
  StudioTaskItem,
  TimelineClip,
} from './types'

export const INITIAL_PROJECT_TITLE = '雨夜橘猫归家记 · 样片'

export const INITIAL_BALANCE_USD = 24.6

function nowTimestamp(offsetMinutes = 0): string {
  const date = new Date(Date.now() - offsetMinutes * 60_000)
  return date.toLocaleString('zh-CN', { hour12: false })
}

function makeTakes(
  prefix: string,
  durations: [number, number, number],
  cameras: [string, string, string],
  colors: [string, string, string],
): ShotTake[] {
  return [
    {
      id: `${prefix}-t1`,
      label: 'T1',
      variantIndex: 0,
      duration: durations[0],
      cameraNote: cameras[0],
      colorNote: colors[0],
      createdAt: nowTimestamp(18),
      costUsd: 0.45,
    },
    {
      id: `${prefix}-t2`,
      label: 'T2',
      variantIndex: 1,
      duration: durations[1],
      cameraNote: cameras[1],
      colorNote: colors[1],
      createdAt: nowTimestamp(10),
      costUsd: 0.45,
    },
    {
      id: `${prefix}-t3`,
      label: 'T3',
      variantIndex: 2,
      duration: durations[2],
      cameraNote: cameras[2],
      colorNote: colors[2],
      createdAt: nowTimestamp(3),
      costUsd: 0.45,
    },
  ]
}

const shot1Takes = makeTakes(
  's1',
  [6.0, 6.4, 3.6],
  ['低机位缓慢跟拍', '中景雨丝推镜', '极短节奏快剪版'],
  ['暖金街灯 · 胶片', '青橙雨夜霓虹', '低饱和冷调'],
)

const shot2Takes = makeTakes(
  's2',
  [5.2, 6.0, 2.5],
  ['微距呼吸推进', '特写雨滴散景', '精炼回眸短镜'],
  ['暖琥珀屋檐', '湿润冷蓝对比', '柔焦复古胶片'],
)

const shot3Takes = makeTakes(
  's3',
  [6.0, 6.8, 4.2],
  ['中景侧移回眸', '长焦街灯光斑', '手持贴近跟拍'],
  ['路灯金辉晕染', '深靛蓝夜色', '微暖怀旧颗粒'],
)

const shot4Takes = makeTakes(
  's4',
  [6.0, 6.2, 4.8],
  ['门缝逆光拉开', '室内暖光缓推', '俯拍拥抱特写'],
  ['居家暖橙柔光', '琥珀夕阳调', '纯净高动态'],
)

const shot5Takes = makeTakes(
  's5',
  [5.0, 5.4, 3.5],
  ['窗台静态凝视', '窗外雨珠焦移', '缓慢拉远定格'],
  ['静谧暖室夜雨', '暗调金边轮廓', '清透自然光'],
)

export function createInitialNodes(): Array<Node<StudioNodeData>> {
  return [
    {
      id: 'node-zone-act1',
      type: 'beatZone',
      position: { x: 28, y: 26 },
      data: {
        kind: 'zone',
        title: '第一幕 · 雨巷归途分镜群',
        actLabel: 'ACT 01 · 序章',
        beatCount: 5,
        estimatedCost: 2.25,
        toneSummary: '35mm 映画雨夜 · 暖金与湿润青灰对照',
      },
    },
    {
      id: 'node-char-cat',
      type: 'characterSheet',
      position: { x: 42, y: 176 },
      data: {
        kind: 'character',
        title: '主角定妆 · 橘猫「阿橘」',
        roleTag: '核心角色三视图',
        artId: 'cat-ref-sheet',
        locked: true,
        consistencyScore: 98,
        promptSummary: '蓬松短毛大橘猫，左耳小缺口，琥珀色圆眼，佩戴旧皮质铜铃项圈。',
      },
    },
    {
      id: 'node-ref-rain',
      type: 'referenceFrame',
      position: { x: 356, y: 108 },
      data: {
        kind: 'reference',
        title: '首帧光影 · 湿润石板巷口',
        frameRole: '首帧参考',
        artId: 'cat-scene-board',
        resolution: '1920 × 1080',
        lensNote: '35mm f/1.8 · 路灯倒影',
      },
    },
    {
      id: 'node-ref-home',
      type: 'referenceFrame',
      position: { x: 356, y: 344 },
      data: {
        kind: 'reference',
        title: '尾帧光影 · 推开暖光家门',
        frameRole: '尾帧参考',
        artId: 'cat-door-embrace',
        resolution: '1920 × 1080',
        lensNote: '50mm f/1.4 · 暖色门廊',
      },
    },
    {
      id: 'node-shot-1',
      type: 'shotVideo',
      position: { x: 696, y: 42 },
      data: {
        kind: 'shot',
        shotCode: 'S01',
        title: '雨夜巷口孤影踱步',
        artId: 'cat-alley-rain',
        status: 'ready',
        progress: 100,
        takes: shot1Takes,
        activeTakeId: shot1Takes[0].id,
        subtitle: '十一点的江南旧巷，细雨刚把青石板浇透。',
        voiceScript: '旁白 · 舒缓低声',
        promptSummary: '低机位贴近湿滑青石板，阿橘踩着倒影穿过暖黄路灯下的深巷，雨丝斜落。',
        inTimeline: true,
      },
    },
    {
      id: 'node-shot-2',
      type: 'shotVideo',
      position: { x: 1038, y: 42 },
      data: {
        kind: 'shot',
        shotCode: 'S02',
        title: '青瓦屋檐抖落雨珠特写',
        artId: 'cat-eaves-closeup',
        status: 'ready',
        progress: 100,
        takes: shot2Takes,
        activeTakeId: shot2Takes[1].id,
        subtitle: '它在茶馆旧檐下停步，轻轻抖落胡须上的水珠。',
        voiceScript: '雨滴声 · 铜铃轻响',
        promptSummary: '微距特写橘猫蜷在木屋檐下躲雨，背景散景化为柔和金点，水珠从耳尖滑落。',
        inTimeline: true,
      },
    },
    {
      id: 'node-shot-3',
      type: 'shotVideo',
      position: { x: 696, y: 348 },
      data: {
        kind: 'shot',
        shotCode: 'S03',
        title: '暖黄路灯下转角回眸',
        artId: 'cat-lamp-lookback',
        status: 'ready',
        progress: 100,
        takes: shot3Takes,
        activeTakeId: shot3Takes[0].id,
        subtitle: '巷尾那盏等人的灯还亮着，橘猫竖起耳朵望向熟悉的方向。',
        voiceScript: '旁白 · 渐入钢琴单音',
        promptSummary: '中景侧移，路灯暖晕洒在湿漉漉的背毛上，猫回头望向远方亮窗，眼神发亮。',
        inTimeline: true,
      },
    },
    {
      id: 'node-shot-4',
      type: 'shotVideo',
      position: { x: 1038, y: 348 },
      data: {
        kind: 'shot',
        shotCode: 'S04',
        title: '木门轻启与暖光怀抱',
        artId: 'cat-door-embrace',
        status: 'ready',
        progress: 100,
        takes: shot4Takes,
        activeTakeId: shot4Takes[0].id,
        subtitle: '门轴轻响，满屋暖灯涌出来——原来回家的路从来不远。',
        voiceScript: '门铃声 · 暖心收尾旁白',
        promptSummary: '木门拉开，大片暖琥珀光洒满台阶，主人递出干毛巾一把抱起橘猫。',
        inTimeline: true,
      },
    },
    {
      id: 'node-shot-5',
      type: 'shotVideo',
      position: { x: 1368, y: 196 },
      data: {
        kind: 'shot',
        shotCode: 'S05',
        title: '彩蛋镜头 · 窗台听雨打盹',
        artId: 'cat-window-warmth',
        status: 'generating',
        progress: 68,
        takes: shot5Takes,
        activeTakeId: shot5Takes[0].id,
        subtitle: '窗外雨声渐歇，毛毯上的小家伙发出绵长呼噜声。',
        voiceScript: '环境音 · 窗雨与轻呼噜',
        promptSummary: '室内暖黄台灯旁，阿橘蜷在针织毯上贴窗小憩，玻璃上缓缓滑落雨痕。',
        inTimeline: false,
      },
    },
  ]
}

export function createInitialEdges(): Edge[] {
  return [
    { id: 'e-char-ref1', source: 'node-char-cat', target: 'node-ref-rain', animated: false },
    { id: 'e-char-ref2', source: 'node-char-cat', target: 'node-ref-home', animated: false },
    { id: 'e-ref1-s1', source: 'node-ref-rain', target: 'node-shot-1', animated: false },
    { id: 'e-s1-s2', source: 'node-shot-1', target: 'node-shot-2', animated: false },
    { id: 'e-ref1-s3', source: 'node-ref-rain', target: 'node-shot-3', animated: false },
    { id: 'e-ref2-s4', source: 'node-ref-home', target: 'node-shot-4', animated: false },
    { id: 'e-s2-s4', source: 'node-shot-2', target: 'node-shot-4', animated: false },
    { id: 'e-s4-s5', source: 'node-shot-4', target: 'node-shot-5', animated: true },
  ]
}

function makeMainClips(): TimelineClip[] {
  return [
    {
      id: 'clip-1',
      nodeId: 'node-shot-1',
      shotCode: 'S01',
      title: '雨夜巷口孤影踱步',
      artId: 'cat-alley-rain',
      takes: shot1Takes,
      activeTakeId: shot1Takes[0].id,
      slotDuration: 6.0,
      trimStart: 0,
      trimEnd: 6.0,
      subtitle: '十一点的江南旧巷，细雨刚把青石板浇透。',
      voiceLabel: '旁白 · S01 雨巷起笔',
      voiceGain: 92,
      transitionOut: 'dissolve',
      transitionDuration: 0.4,
      speed: 1,
      waveformSeed: 11,
    },
    {
      id: 'clip-2',
      nodeId: 'node-shot-2',
      shotCode: 'S02',
      title: '青瓦屋檐抖落雨珠特写',
      artId: 'cat-eaves-closeup',
      takes: shot2Takes,
      activeTakeId: shot2Takes[1].id,
      slotDuration: 6.0,
      trimStart: 0,
      trimEnd: 6.0,
      subtitle: '它在茶馆旧檐下停步，轻轻抖落胡须上的水珠。',
      voiceLabel: '原声 · 檐雨与铜铃',
      voiceGain: 88,
      transitionOut: 'cut',
      transitionDuration: 0,
      speed: 1,
      waveformSeed: 27,
    },
    {
      id: 'clip-3',
      nodeId: 'node-shot-3',
      shotCode: 'S03',
      title: '暖黄路灯下转角回眸',
      artId: 'cat-lamp-lookback',
      takes: shot3Takes,
      activeTakeId: shot3Takes[0].id,
      slotDuration: 6.0,
      trimStart: 0,
      trimEnd: 6.0,
      subtitle: '巷尾那盏等人的灯还亮着，橘猫竖起耳朵望向熟悉的方向。',
      voiceLabel: '旁白 · 街灯回眸',
      voiceGain: 95,
      transitionOut: 'fadeBlack',
      transitionDuration: 0.4,
      speed: 1,
      waveformSeed: 43,
    },
    {
      id: 'clip-4',
      nodeId: 'node-shot-4',
      shotCode: 'S04',
      title: '木门轻启与暖光怀抱',
      artId: 'cat-door-embrace',
      takes: shot4Takes,
      activeTakeId: shot4Takes[0].id,
      slotDuration: 6.0,
      trimStart: 0,
      trimEnd: 6.0,
      subtitle: '门轴轻响，满屋暖灯涌出来——原来回家的路从来不远。',
      voiceLabel: '旁白 · 暖灯归家',
      voiceGain: 96,
      transitionOut: 'cut',
      transitionDuration: 0,
      speed: 1,
      waveformSeed: 64,
    },
  ]
}

function makeTeaserClips(): TimelineClip[] {
  return [
    {
      id: 'teaser-clip-1',
      nodeId: 'node-shot-2',
      shotCode: 'S02',
      title: '屋檐避雨特写',
      artId: 'cat-eaves-closeup',
      takes: shot2Takes,
      activeTakeId: shot2Takes[1].id,
      slotDuration: 4.5,
      trimStart: 0.4,
      trimEnd: 4.9,
      subtitle: '下大雨的夜晚，别让等你的小家伙淋湿太久。',
      voiceLabel: '短视频开场钩子',
      voiceGain: 96,
      transitionOut: 'dissolve',
      transitionDuration: 0.4,
      speed: 1,
      waveformSeed: 19,
    },
    {
      id: 'teaser-clip-2',
      nodeId: 'node-shot-3',
      shotCode: 'S03',
      title: '路灯转角回眸',
      artId: 'cat-lamp-lookback',
      takes: shot3Takes,
      activeTakeId: shot3Takes[0].id,
      slotDuration: 4.0,
      trimStart: 0.5,
      trimEnd: 4.5,
      subtitle: '转过最后一个拐角，熟悉的暖光亮了。',
      voiceLabel: '短视频转折句',
      voiceGain: 92,
      transitionOut: 'fadeBlack',
      transitionDuration: 0.4,
      speed: 1,
      waveformSeed: 51,
    },
    {
      id: 'teaser-clip-3',
      nodeId: 'node-shot-4',
      shotCode: 'S04',
      title: '开门暖光拥抱',
      artId: 'cat-door-embrace',
      takes: shot4Takes,
      activeTakeId: shot4Takes[0].id,
      slotDuration: 4.5,
      trimStart: 0,
      trimEnd: 4.5,
      subtitle: '欢迎回家，我的小橘。',
      voiceLabel: '短视频收尾金句',
      voiceGain: 98,
      transitionOut: 'cut',
      transitionDuration: 0,
      speed: 1,
      waveformSeed: 77,
    },
  ]
}

export function createInitialSequences(): Record<SequenceId, SequenceTrackData> {
  return {
    'main-16-9': {
      id: 'main-16-9',
      name: '主成片 (16:9 横屏)',
      shortLabel: '主成片 (16:9)',
      aspect: '16:9',
      clips: makeMainClips(),
      bgmTitle: '雨夜归途 · 轻钢琴与细雨氛围.wav',
      bgmGain: 58,
      bgmFadeOutSec: 2.0,
      bgmSeed: 108,
      subtitlePosition: 'bottom',
    },
    'teaser-9-16': {
      id: 'teaser-9-16',
      name: '短视频预告 (9:16 竖屏)',
      shortLabel: '短视频预告 (9:16)',
      aspect: '9:16',
      clips: makeTeaserClips(),
      bgmTitle: '暖灯短片 · 轻快竖屏节拍版.wav',
      bgmGain: 64,
      bgmFadeOutSec: 2.0,
      bgmSeed: 214,
      subtitlePosition: 'bottom',
    },
  }
}

export function createInitialTasks(): StudioTaskItem[] {
  return [
    {
      id: 'task-s05',
      title: 'S05 窗台听雨打盹 · 镜头渲染',
      nodeId: 'node-shot-5',
      shotCode: 'S05',
      status: 'running',
      progress: 68,
      stageText: '云端渲染已续接，正在精修窗面雨痕与柔光',
      costUsd: 0.45,
      charged: true,
      updatedAt: nowTimestamp(1),
    },
    {
      id: 'task-s03-t2',
      title: 'S03 暖黄路灯回眸 · 备用版本 T2',
      nodeId: 'node-shot-3',
      shotCode: 'S03',
      status: 'download_failed',
      progress: 100,
      stageText: '成片已在云端保留，本机下载中途断开',
      costUsd: 0.45,
      charged: true,
      updatedAt: nowTimestamp(4),
      errorHint: '点击「重新下载」直接取回原文件，不会再次扣费。',
    },
    {
      id: 'task-s04',
      title: 'S04 木门轻启与暖光怀抱 · T1',
      nodeId: 'node-shot-4',
      shotCode: 'S04',
      status: 'completed',
      progress: 100,
      stageText: '已入库并自动绑定时间轴槽位',
      costUsd: 0.45,
      charged: true,
      updatedAt: nowTimestamp(12),
    },
  ]
}

export const INITIAL_ASSETS: LibraryAsset[] = [
  {
    id: 'asset-vid-1',
    kind: 'video',
    title: 'S01 雨夜巷口孤影踱步',
    subtitle: '已有片段 · 免费复用 · 6.0s',
    artId: 'cat-alley-rain',
    duration: 6.0,
    resolution: '1080p',
    freeReuse: true,
    tag: '已生成成片',
    nodeId: 'node-shot-1',
  },
  {
    id: 'asset-vid-2',
    kind: 'video',
    title: 'S02 青瓦屋檐抖落雨珠',
    subtitle: '已有片段 · 免费复用 · 6.0s',
    artId: 'cat-eaves-closeup',
    duration: 6.0,
    resolution: '1080p',
    freeReuse: true,
    tag: '已生成成片',
    nodeId: 'node-shot-2',
  },
  {
    id: 'asset-vid-3',
    kind: 'video',
    title: 'S04 木门轻启与暖光怀抱',
    subtitle: '已有片段 · 免费复用 · 6.0s',
    artId: 'cat-door-embrace',
    duration: 6.0,
    resolution: '1080p',
    freeReuse: true,
    tag: '已生成成片',
    nodeId: 'node-shot-4',
  },
  {
    id: 'asset-vid-4',
    kind: 'video',
    title: '彩蛋素材 · 暖室窗台听雨',
    subtitle: '已有片段 · 免费复用 · 5.0s',
    artId: 'cat-window-warmth',
    duration: 5.0,
    resolution: '1080p',
    freeReuse: true,
    tag: '备用片尾',
    nodeId: 'node-shot-5',
  },
  {
    id: 'asset-img-1',
    kind: 'image',
    title: '橘猫阿橘 · 角色定妆三视图',
    subtitle: '参考定妆图 · 1920 × 1080',
    artId: 'cat-ref-sheet',
    resolution: '1920 × 1080',
    freeReuse: true,
    tag: '定妆封板',
  },
  {
    id: 'asset-img-2',
    kind: 'image',
    title: '江南旧巷雨夜氛围概念板',
    subtitle: '环境光参考 · 1920 × 1080',
    artId: 'cat-scene-board',
    resolution: '1920 × 1080',
    freeReuse: true,
    tag: '场景光影',
  },
  {
    id: 'asset-img-3',
    kind: 'image',
    title: '手冲精品咖啡豆烘烤特写',
    subtitle: '商业片样图 · 1920 × 1080',
    artId: 'coffee-bean-roast',
    resolution: '1920 × 1080',
    freeReuse: true,
    tag: '商业质感',
  },
  {
    id: 'asset-aud-1',
    kind: 'audio',
    title: '雨夜归途 · 轻钢琴与细雨氛围',
    subtitle: '立体声配乐 · 00:48 · 免费内置',
    artId: 'cat-lamp-lookback',
    duration: 48,
    freeReuse: true,
    tag: '氛围配乐',
  },
  {
    id: 'asset-aud-2',
    kind: 'audio',
    title: '清晨烘焙室 · 温暖爵士吉他',
    subtitle: '商业配乐 · 00:36 · 免费内置',
    artId: 'coffee-pour-over',
    duration: 36,
    freeReuse: true,
    tag: '商业配乐',
  },
  {
    id: 'asset-aud-3',
    kind: 'audio',
    title: '云海山林 · 笛声与古筝空灵版',
    subtitle: '国风配乐 · 00:42 · 免费内置',
    artId: 'shanhai-mist-peak',
    duration: 42,
    freeReuse: true,
    tag: '国风漫剧',
  },
]

export const DIRECTOR_TEMPLATES: DirectorTemplate[] = [
  {
    id: 'tpl-cat-rain',
    name: '雨夜橘猫归家',
    badge: '治愈短片 · 3 镜',
    prompt: '雨夜江南旧巷，一只戴铜铃的橘猫穿过暖黄路灯和水洼，最终回到亮灯温暖的家。',
    actTitle: '第二幕 · 归家尾声新分镜',
    toneSummary: '延续暖金与青石雨夜色调 · 自动组装故事板',
    unitCostUsd: 0.45,
    shots: [
      {
        shotCode: 'N01',
        title: '热毛巾擦拭湿润猫耳',
        artId: 'cat-door-embrace',
        duration: 4.0,
        subtitle: '热腾腾的毛巾裹住寒意，阿橘舒服地眯起双眼。',
        voiceScript: '旁白 · 温柔轻述',
        promptSummary: '近景暖光，轻柔擦拭橘猫发梢雨珠，背景暖色台灯光斑柔和。',
      },
      {
        shotCode: 'N02',
        title: '窗台毛毯打盹听雨声',
        artId: 'cat-window-warmth',
        duration: 4.5,
        subtitle: '雨滴在玻璃上写完今晚的故事，屋里只剩安稳的呼吸。',
        voiceScript: '原声 · 细雨与呼噜声',
        promptSummary: '中景慢推，橘猫在窗台针织毯入睡，玻璃雨痕缓缓滑落。',
      },
      {
        shotCode: 'N03',
        title: '暖灯渐暗 · 片尾留白',
        artId: 'cat-lamp-lookback',
        duration: 3.5,
        subtitle: '无论走多远，总有一盏灯为你亮着。',
        voiceScript: '片尾钢琴尾音淡出',
        promptSummary: '镜头缓慢拉出窗外雨夜，唯独二楼一扇暖黄小窗温柔常亮。',
      },
    ],
  },
  {
    id: 'tpl-coffee-ad',
    name: '精品咖啡商业片',
    badge: 'TVC 质感 · 3 镜',
    prompt: '清晨阳光斜射进极简木质烘焙室，深烘咖啡豆翻滚、细水流手冲萃取与金棕油脂慢动作微距。',
    actTitle: '商业样片 · 精品手冲 15 秒',
    toneSummary: '高反差晨光琥珀 · 120fps 慢镜头微距',
    unitCostUsd: 0.45,
    shots: [
      {
        shotCode: 'C01',
        title: '深烘豆滚落微距慢镜',
        artId: 'coffee-bean-roast',
        duration: 4.0,
        subtitle: '海拔一千八百米的晨光，锁进每一粒烘焙香气。',
        voiceScript: '质感低音旁白 · 豆落清脆声',
        promptSummary: '极近微距俯拍，深烘咖啡豆在琥珀晨光中翻滚升起轻烟。',
      },
      {
        shotCode: 'C02',
        title: '鹅颈壶细水流手冲萃取',
        artId: 'coffee-pour-over',
        duration: 4.5,
        subtitle: '九十二度精准注水，唤醒层层花果回甘。',
        voiceScript: '原声 · 细水流与闷蒸气泡',
        promptSummary: '侧面逆光中景，细亮水柱画圆注入滤杯，热气在光束中袅袅舒展。',
      },
      {
        shotCode: 'C03',
        title: '金棕油脂漩涡举杯定格',
        artId: 'coffee-crema-macro',
        duration: 4.0,
        subtitle: '这一刻，把清晨的从容留给自己。',
        voiceScript: '品牌尾声旁白',
        promptSummary: '俯拍玻璃分享壶与瓷杯，琥珀液面泛起细腻金棕油脂涟漪。',
      },
    ],
  },
  {
    id: 'tpl-shanhai-anime',
    name: '国风山海漫剧',
    badge: '水墨奇幻 · 3 镜',
    prompt: '青绿山水云海翻涌，九色灵鹿踏云跃过悬崖松林，金线祥云流转展现出东方山海画卷。',
    actTitle: '山海序章 · 云崖遇灵鹿',
    toneSummary: '青绿重彩与鎏金宣纸 · 史诗航拍推镜',
    unitCostUsd: 0.45,
    shots: [
      {
        shotCode: 'M01',
        title: '青绿云海破晓俯冲',
        artId: 'shanhai-mist-peak',
        duration: 4.5,
        subtitle: '昆仑极东，晨雾初开，万丈云崖藏着上古秘境。',
        voiceScript: '史诗女声旁白 · 古筝轻拨',
        promptSummary: '广角穿梭青绿山峰与滚滚白雾，一缕鎏金晨光穿透层云。',
      },
      {
        shotCode: 'M02',
        title: '灵鹿回眸金角生辉',
        artId: 'shanhai-spirit-deer',
        duration: 4.5,
        subtitle: '踏雾而来的灵鹿驻足崖边，金角微亮映照松林。',
        voiceScript: '清脆铃音 · 灵鹿低鸣',
        promptSummary: '中近景水墨重彩，白鹿角绽淡金光晕，花瓣随风掠过镜头。',
      },
      {
        shotCode: 'M03',
        title: '墨浪乘风扶摇入画',
        artId: 'shanhai-ink-flight',
        duration: 4.0,
        subtitle: '山海无尽，旅人御风再启新章。',
        voiceScript: '笛声悠扬收尾',
        promptSummary: '流畅横摇跟拍，水墨飞羽与鎏金云纹融成一幅流动长卷。',
      },
    ],
  },
]

export function getActiveTake(takes: ShotTake[], activeTakeId: string): ShotTake {
  return takes.find((item) => item.id === activeTakeId) ?? takes[0]
}

export function getEffectiveClipDuration(clip: TimelineClip): number {
  const take = getActiveTake(clip.takes, clip.activeTakeId)
  const trimmed = Math.max(0.6, Math.min(clip.trimEnd, take.duration) - clip.trimStart)
  const scaled = trimmed / Math.max(0.5, clip.speed)
  return Math.min(clip.slotDuration, scaled)
}

export function getClipGapDuration(clip: TimelineClip): number {
  const effective = getEffectiveClipDuration(clip)
  const gap = clip.slotDuration - effective
  return gap > 0.12 ? Number(gap.toFixed(2)) : 0
}

export function getSequenceTotalDuration(clips: TimelineClip[]): number {
  return clips.reduce((acc, clip) => acc + clip.slotDuration, 0)
}

export function formatTimecode(seconds: number): string {
  const clamped = Math.max(0, seconds)
  const mins = Math.floor(clamped / 60)
  const secs = Math.floor(clamped % 60)
  const frames = Math.floor((clamped - Math.floor(clamped)) * 24)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(frames).padStart(2, '0')}`
}

export function formatShortDuration(seconds: number): string {
  const clamped = Math.max(0, seconds)
  const mins = Math.floor(clamped / 60)
  const secs = (clamped % 60).toFixed(1).padStart(4, '0')
  return `${String(mins).padStart(2, '0')}:${secs}`
}
