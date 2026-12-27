import type { BoardDocument, BoardView } from '../pages/canvas/board/board-model'
import type { EditImageStart } from '../pages/canvas/EditImagePage'
import type { AssistantState, CanvasAsset, CanvasEntry, CanvasFeatures, CanvasSection, CanvasTemplate, ClassicBoard, EditableImage, GenerationBlock, GenerationModel, GenerationOutput, GenerationProvider, GenerationSelection, GenerationTask, GenerationTurn, KitItem, PromptSample, VideoTurn } from '../pages/canvas/types'
import dPer5 from '../assets/canvas/samples/d-per5.webp'
import fOld1 from '../assets/canvas/samples/f-old1.webp'
import fOld2 from '../assets/canvas/samples/f-old2.webp'
import fShoe2 from '../assets/canvas/samples/f-shoe2.webp'
import fShoe5 from '../assets/canvas/samples/f-shoe5.webp'
import pGlaze from '../assets/canvas/samples/p-glaze.webp'
import pHero from '../assets/canvas/samples/p-hero.webp'
import pKids from '../assets/canvas/samples/p-kids.webp'
import pWheel from '../assets/canvas/samples/p-wheel.webp'
import perfume from '../assets/canvas/samples/perfume.webp'
import perfumeClose from '../assets/canvas/samples/perfume-close.webp'
import perfumeMain from '../assets/canvas/samples/perfume-main.webp'
import perfumeSq from '../assets/canvas/samples/perfume-sq.webp'
import sCake from '../assets/canvas/samples/s-cake.webp'
import sHero from '../assets/canvas/samples/s-hero.webp'
import sRoom from '../assets/canvas/samples/s-room.webp'
import sShoe from '../assets/canvas/samples/s-shoe.webp'
import sSkin from '../assets/canvas/samples/s-skin.webp'
import sSkin2 from '../assets/canvas/samples/s-skin2.webp'
import sSkin3 from '../assets/canvas/samples/s-skin3.webp'
import sSkin4 from '../assets/canvas/samples/s-skin4.webp'
import sSkin5 from '../assets/canvas/samples/s-skin5.webp'
import sTea from '../assets/canvas/samples/s-tea.webp'

/** 画布的示例数据：离线预览和截图比对用，不进安装包。 */
export const sampleBoards: ReadonlyArray<CanvasEntry> = [
  { id: 'perfume', name: '香水新品', thumbnailUrl: perfumeSq, coverUrl: dPer5, editedLabel: '刚刚' },
  { id: 'skin', name: '护肤套装', thumbnailUrl: sSkin2, coverUrl: sSkin5, editedLabel: '昨天' },
  { id: 'shoe', name: '跑鞋上新', thumbnailUrl: fShoe2, coverUrl: fShoe5, editedLabel: '12 月 20 日' },
  { id: 'tea', name: '抹茶菜单', thumbnailUrl: sTea, coverUrl: sTea, editedLabel: '12 月 17 日' },
  { id: 'room', name: '客厅布置', thumbnailUrl: sRoom, coverUrl: sRoom, editedLabel: '12 月 9 日' },
]

interface BoardPictures {
  product: string
  reference: string
  poster: string
  banner: string
  text: string
  prompt: string
}

const boardPictures: Readonly<Record<string, BoardPictures>> = {
  perfume: { product: perfumeSq, reference: sHero, poster: perfume, banner: dPer5, text: '橙香，夏日，简洁，预留文字区域', prompt: '将背景改为傍晚海边，保持瓶身不变' },
  skin: { product: sSkin2, reference: sSkin3, poster: sSkin, banner: sSkin5, text: '清爽，蓝绿色调，洁净质感', prompt: '加强水花效果，瓶身移至右侧' },
  shoe: { product: fShoe2, reference: fOld1, poster: sShoe, banner: fShoe5, text: '动感，高饱和配色，强调速度感', prompt: '将粉末改为白色，降低背景亮度' },
  tea: { product: sTea, reference: sCake, poster: sTea, banner: sTea, text: '夏季菜单，清淡配色，文字清晰', prompt: '在旁边添加蛋糕，预留价格区域' },
  room: { product: sRoom, reference: pHero, poster: sRoom, banner: sRoom, text: '暖色调，午后光线，家庭场景', prompt: '将沙发改为米白色，其余保持不变' },
}

/** 五百格、将近五百条线，看拖着卡不卡。 */
function crowdedBoard(): BoardDocument {
  const shown = [perfume, dPer5, sSkin2, sShoe, sRoom, sTea, sCake, sHero]
  const nodes = Array.from({ length: 500 }, (_, index) => ({ id: `node-${index}`, kind: index % 7 === 3 ? 'text' as const : 'image' as const, title: `第 ${index + 1} 格`, x: (index % 25) * 230, y: Math.floor(index / 25) * 230, width: 170, height: 150, text: index % 7 === 3 ? '橙香，夏日，简洁，预留文字区域' : undefined, assetId: index % 7 === 3 ? undefined : `asset-${index}`, previewUrl: index % 7 === 3 ? undefined : shown[index % shown.length] }))
  return { nodes, edges: nodes.flatMap(({ id }, index) => index % 25 === 24 ? [] : [{ id: `edge-${index}`, from: id, to: `node-${index + 1}` }]) }
}

const stateBoard: BoardDocument = {
  nodes: [
    { id: 'running', kind: 'image', title: '正在生成', x: 92, y: 90, width: 240, height: 180, state: 'running', operationId: 'output-1' },
    { id: 'failed', kind: 'image', title: '没做成', x: 380, y: 90, width: 240, height: 180, state: 'failed', charge: 'not-charged' },
    { id: 'unconfirmed', kind: 'image', title: '没查清', x: 668, y: 90, width: 240, height: 180, state: 'unconfirmed', operationId: 'output-2' },
    { id: 'blank', kind: 'image', title: '图片', x: 92, y: 330, width: 240, height: 180 },
  ],
  edges: [],
}

export function sampleBoard(id: string): { document: BoardDocument; prompt: string } {
  if (id === 'crowded') return { document: crowdedBoard(), prompt: '' }
  if (id === 'states') return { document: stateBoard, prompt: '' }
  const pictures = boardPictures[id]
  if (!pictures) return { document: { nodes: [], edges: [] }, prompt: '' }
  return {
    prompt: pictures.prompt,
    document: {
      nodes: [
        { id: 'product', kind: 'image', title: '商品照', x: 92, y: 76, width: 150, height: 136, previewUrl: pictures.product, assetId: 'asset-product' },
        { id: 'reference', kind: 'image', title: '参考图', x: 92, y: 248, width: 150, height: 120, previewUrl: pictures.reference, assetId: 'asset-reference' },
        { id: 'text', kind: 'text', title: '文字', x: 92, y: 404, width: 150, height: 65, text: pictures.text },
        { id: 'poster', kind: 'image', title: '海报', x: 318, y: 118, width: 262, height: 372, previewUrl: pictures.poster, assetId: 'asset-poster' },
        { id: 'banner', kind: 'image', title: '横幅', x: 664, y: 94, width: 300, height: 168, previewUrl: pictures.banner, assetId: 'asset-banner' },
        { id: 'video', kind: 'video', title: '短视频', x: 664, y: 320, width: 300, height: 168, previewUrl: pictures.banner, assetId: 'asset-video', durationLabel: '0:05' },
      ],
      edges: [
        { id: 'product-poster', from: 'product', to: 'poster' },
        { id: 'reference-poster', from: 'reference', to: 'poster' },
        { id: 'text-poster', from: 'text', to: 'poster' },
        { id: 'poster-banner', from: 'poster', to: 'banner' },
        { id: 'poster-video', from: 'poster', to: 'video' },
      ],
    },
  }
}

const plan = [
  { id: 'wide', title: '横版构图', previewUrl: dPer5 },
  { id: 'square', title: '方形构图', previewUrl: perfumeSq },
  { id: 'close', title: '近景特写', previewUrl: perfumeClose },
]

/** 助手排好的三张，放上画布以后的位置。 */
export function withPlannedNodes(document: BoardDocument, state: 'planned' | 'running' | undefined): BoardDocument {
  return {
    ...document,
    nodes: [...document.nodes, ...plan.map(({ id, title, previewUrl }, index) => ({ id, kind: 'image' as const, title, previewUrl, x: 318 + index * 216, y: 556, width: 198, height: 150, assetId: `asset-${id}`, state }))],
  }
}

export const idleAssistant: AssistantState = { status: 'idle', items: [] }

export function sampleAssistant(status: AssistantState['status'], question = '再制作 3 种不同构图'): AssistantState {
  if (status === 'idle' || status === 'planning') return { status, question, items: [] }
  return { status, question, summary: '已规划 3 张图片，以“海报”为参考图。', items: plan.map((item) => ({ ...item, status: status === 'done' ? 'done' as const : status === 'generating' ? 'running' as const : 'planned' as const })) }
}

const resolutions = ['1K', '2K', '4K']
const pictureTasks: ReadonlyArray<GenerationTask> = ['image', 'edit']

function pictureModel(id: string, name: string, detail?: string, change: Partial<GenerationModel> = {}): GenerationModel {
  return { id, name, detail, resolutions: [], tasks: pictureTasks, ...change }
}

export const sampleImageProviders: ReadonlyArray<GenerationProvider> = [
  {
    id: 'openai', name: 'OpenAI', logo: 'openai', models: [
      pictureModel('gpt-image-2.6-flare', 'GPT Image 2.6 Flare', '速度与质量均衡，推荐', { resolutions }),
      pictureModel('gpt-image-2.5-flare', 'GPT Image 2.5 Flare', '上一代，速度快', { resolutions }),
      pictureModel('gpt-image-2', 'GPT Image 2', '支持局部重绘', { resolutions, tasks: ['image', 'edit', 'mask'] }),
      pictureModel('gpt-image-2.6-sunburst', 'GPT Image 2.6 Sunburst', '高质量，适合精修', { resolutions }),
      pictureModel('gpt-image-2.5-sunburst', 'GPT Image 2.5 Sunburst', '上一代高质量模型', { resolutions }),
    ],
  },
  { id: 'google', name: 'Google', logo: 'google', models: [pictureModel('nano-banana-3', 'Nano Banana 3'), pictureModel('nano-banana-2.1', 'Nano Banana 2.1'), pictureModel('nano-banana-pro', 'Nano Banana Pro'), pictureModel('nano-banana-2', 'Nano Banana 2', undefined, { resolutions })] },
  { id: 'jimeng', name: '即梦', logo: 'jimeng', automaticRatio: true, models: [pictureModel('jimeng', '即梦', '生成快，擅长中文文字', { tasks: ['image'] })] },
  { id: 'grok', name: 'Grok', logo: 'grok', automaticRatio: true, models: [pictureModel('grok-imagine-2.0', 'Grok Imagine 2.0'), pictureModel('grok-imagine-quality', 'Grok Imagine Quality', '画质更好'), pictureModel('grok-imagine', 'Grok Imagine')] },
]

export const sampleVideoProviders: ReadonlyArray<GenerationProvider> = [
  { id: 'grok', name: 'Grok', logo: 'grok', models: [pictureModel('grok-imagine-video-1.5', 'Grok Imagine Video 1.5', undefined, { tasks: ['video'] }), pictureModel('grok-imagine-video', 'Grok Imagine Video', undefined, { tasks: ['video'] })] },
  { id: 'minimax', name: 'MiniMax', logo: 'minimax', lastFrame: true, models: [['H3 Base', '画质最好'], ['H3 Fast', '更快'], ['H3 Mini', '最省']].map(([name = '', detail]) => pictureModel(name, name, detail, { tasks: ['video'], resolutions: ['480p', '720p'] })) },
]

export const sampleSelections: Readonly<Record<GenerationTask, GenerationSelection>> = {
  image: { providerId: 'openai', modelIds: {}, resolution: '1K', ratio: '1:1', amount: 4 },
  edit: { providerId: 'openai', modelIds: {}, resolution: '1K', ratio: '1:1', amount: 4 },
  mask: { providerId: 'openai', modelIds: {}, resolution: '1K', ratio: '1:1', amount: 2 },
  video: { providerId: 'grok', modelIds: {}, ratio: '16:9', amount: 5 },
}

export function sampleTurns(second: GenerationOutput = { id: 'second-2', status: 'running', percent: 62, remainingSeconds: 8 }): ReadonlyArray<GenerationTurn> {
  return [
    {
      id: 'first', prompt: '水面场景，清爽风格，瓶身居中', detail: 'GPT Image 2.6 Flare，4 张', referenceUrl: sSkin2,
      outputs: [
        { id: 'first-1', status: 'done', url: sSkin2 },
        { id: 'first-2', status: 'done', url: sSkin, position: '50% 56%' },
        { id: 'first-3', status: 'done', url: sSkin4 },
        { id: 'first-4', status: 'done', url: sSkin5, position: '88% 50%' },
      ],
    },
    { id: 'second', prompt: '第一张改为沙滩背景，使用暖色光线', detail: 'GPT Image 2.6 Flare，2 张', referenceUrl: sSkin2, outputs: [{ id: 'second-1', status: 'done', url: sSkin3 }, second] },
  ]
}

export const sampleVideoTurns: ReadonlyArray<VideoTurn> = [
  { id: 'video', prompt: '跑鞋缓慢旋转，粉末扩散', detail: 'MiniMax H3 Base，5 秒', referenceUrl: sShoe, posterUrl: fShoe5, durationLabel: '0:05', firstFrameUrl: fShoe2, lastFrameUrl: sShoe, output: { id: 'video-1', status: 'done', url: fShoe5 } },
]

export const sampleEditable: EditableImage = { id: 'poster', url: perfume, width: 1024, height: 1536 }
export const sampleWideImage: EditableImage = { id: 'banner', url: dPer5, width: 1536, height: 1024 }
export const sampleVersions = [{ id: 'current', label: '当前', url: perfume }, { id: 'earlier', label: '18:42', url: dPer5 }, { id: 'original', label: '原图', url: perfumeSq }]
export const sampleBackgrounds = [{ id: 'sea', url: sHero, label: '海边拱门' }, { id: 'room', url: sRoom, label: '傍晚客厅' }, { id: 'desk', url: pGlaze, label: '工作台' }]
export const sampleMask: EditImageStart['strokes'] = [{ tool: 'lasso', width: 0, points: [[0.0874, 0.7249], [0.1003, 0.7075], [0.1171, 0.6923], [0.1371, 0.6795], [0.1598, 0.6689], [0.1849, 0.6608], [0.2118, 0.6549], [0.2400, 0.6515], [0.2690, 0.6504], [0.2983, 0.6516], [0.3275, 0.6553], [0.3561, 0.6614], [0.3835, 0.6699], [0.4060, 0.6798], [0.4251, 0.6916], [0.4406, 0.7049], [0.4525, 0.7194], [0.4608, 0.7348], [0.4654, 0.7508], [0.4663, 0.7671], [0.4633, 0.7833], [0.4565, 0.7992], [0.4459, 0.8143], [0.4312, 0.8285], [0.4126, 0.8414], [0.3882, 0.8531], [0.3616, 0.8623], [0.3334, 0.8690], [0.3040, 0.8733], [0.2742, 0.8753], [0.2445, 0.8750], [0.2156, 0.8725], [0.1879, 0.8678], [0.1621, 0.8610], [0.1388, 0.8521], [0.1185, 0.8413], [0.1019, 0.8285], [0.0941, 0.8203], [0.0877, 0.8118], [0.0826, 0.8032], [0.0787, 0.7944], [0.0761, 0.7856], [0.0746, 0.7767], [0.0743, 0.7678], [0.0750, 0.7590], [0.0767, 0.7502], [0.0794, 0.7416], [0.0829, 0.7331]] }]
/** 按原图 1024 × 1536 的像素。 */
export const sampleCrop = { x: 46 * 1024 / 412, y: 180 * 1024 / 412, width: 320 * 1024 / 412, height: 320 * 1024 / 412 }

export const sampleKit = { productUrl: perfumeSq, styleUrl: pKids }
export const sampleKitItems: ReadonlyArray<KitItem> = [
  { id: 'main', output: { id: 'kit-main', status: 'done', url: perfumeMain } },
  { id: 'poster', output: { id: 'kit-poster', status: 'done', url: perfume, position: '50% 60%' } },
  { id: 'banner', output: { id: 'kit-banner', status: 'done', url: dPer5, position: '50% 74%' } },
]

export const sampleUpscale: EditableImage = { id: 'room', url: sRoom, width: 700, height: 467 }
export const sampleUpscaleRecent = [['room', sRoom], ['tea', sTea], ['shoe', fShoe5], ['cake', sCake], ['skin', sSkin5], ['banner', dPer5]].map(([id = '', url = '']) => ({ id, url }))

export const sampleAssets: ReadonlyArray<CanvasAsset> = [
  { id: 'asset-0', kind: 'image', title: '水面场景，清爽风格，瓶身居中', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 22 日', url: sSkin2, tileHeight: 210 },
  { id: 'asset-1', kind: 'image', title: '深蓝背景，彩色粉末飞溅', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 21 日', url: sShoe, tileHeight: 160 },
  { id: 'asset-2', kind: 'image', title: '暖橙背景，橙子切片', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 20 日', url: perfume, tileHeight: 260 },
  { id: 'asset-3', kind: 'image', title: '傍晚客厅，落日光线', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 19 日', url: sRoom, tileHeight: 150 },
  { id: 'asset-4', kind: 'image', title: '奶油蛋糕，草莓点缀', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 18 日', url: sCake, tileHeight: 180 },
  { id: 'asset-5', kind: 'image', title: '老照片修复，保留颗粒', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 17 日', url: fOld2, tileHeight: 170 },
  { id: 'asset-6', kind: 'image', title: '抹茶拿铁，竹叶光影', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 16 日', url: sTea, tileHeight: 250 },
  { id: 'asset-7', kind: 'video', title: '夏季香水横幅，橙花与果汁', detail: 'MiniMax H3 Base，5 秒，12 月 15 日', url: dPer5, tileHeight: 140, durationLabel: '0:05' },
  { id: 'asset-8', kind: 'image', title: '水面场景，清爽风格，瓶身居中', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 14 日', url: sSkin4, tileHeight: 190 },
  { id: 'asset-9', kind: 'image', title: '跑鞋缓慢旋转，粉末扩散', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 22 日', url: fShoe2, tileHeight: 180 },
  { id: 'asset-10', kind: 'image', title: '海边拱门，清晰光影', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 21 日', url: sHero, tileHeight: 130 },
  { id: 'asset-11', kind: 'image', title: '釉下彩绘，工作台俯拍', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 20 日', url: pGlaze, tileHeight: 190 },
  { id: 'asset-12', kind: 'image', title: '水面场景，清爽风格，瓶身居中', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 19 日', url: sSkin3, tileHeight: 200 },
  { id: 'asset-13', kind: 'image', title: '老照片修复，保留颗粒', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 18 日', url: fOld1, tileHeight: 210 },
  { id: 'asset-14', kind: 'image', title: '亲子陶艺，自然光', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 17 日', url: pKids, tileHeight: 160 },
  { id: 'asset-15', kind: 'video', title: '跑鞋缓慢旋转，粉末扩散', detail: 'MiniMax H3 Base，5 秒，12 月 16 日', url: fShoe5, tileHeight: 150, durationLabel: '0:05' },
  { id: 'asset-16', kind: 'image', title: '拉坯特写，手部细节', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 15 日', url: pWheel, tileHeight: 170 },
  { id: 'asset-17', kind: 'image', title: '水面场景，清爽风格，瓶身居中', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 14 日', url: sSkin5, tileHeight: 150 },
  { id: 'asset-18', kind: 'image', title: '陶艺工作室，晨光', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 22 日', url: pHero, tileHeight: 140 },
  { id: 'asset-19', kind: 'image', title: '水面场景，清爽风格，瓶身居中', detail: 'GPT Image 2.6 Flare，1536 × 1024，12 月 21 日', url: sSkin, tileHeight: 240 },
]

export const samplePrompts: ReadonlyArray<PromptSample> = [
  { id: 'prompt-0', category: '商品图', title: '圆台展示', url: fShoe2, text: '淡紫背景，圆形展台，均匀光线' },
  { id: 'prompt-1', category: '商品图', title: '水中场景', url: sSkin, text: '透明水面，水花飞溅，蓝绿色调' },
  { id: 'prompt-2', category: '海报', title: '夏天橙子', url: perfume, text: '暖橙背景，橙子切片，预留文字区域' },
  { id: 'prompt-3', category: '海报', title: '粉末飞溅', url: sShoe, text: '深蓝背景，彩色粉末飞溅，动感构图' },
  { id: 'prompt-4', category: '场景', title: '傍晚客厅', url: sRoom, text: '落日光线，红色沙发，静谧氛围' },
  { id: 'prompt-5', category: '场景', title: '海边拱门', url: sHero, text: '白墙拱门，海景，清晰光影' },
  { id: 'prompt-6', category: '食物', title: '奶油蛋糕', url: sCake, text: '粉色背景，草莓点缀，展示切面' },
  { id: 'prompt-7', category: '食物', title: '抹茶拿铁', url: sTea, text: '玻璃杯，奶茶分层渐变，竹叶光影' },
]

export const sampleFeatured = { id: 'ecommerce', title: '电商商品宣传图', description: ['上传参考图和商品图，', '批量生成海报、横幅和主图。'] }
export const sampleTemplates: ReadonlyArray<CanvasTemplate> = [
  { id: 'skin', name: '护肤四件套', thumbnailUrl: sSkin4, savedLabel: '12 月 20 日' },
  { id: 'shoe', name: '跑鞋首图', thumbnailUrl: fShoe5, savedLabel: '12 月 12 日' },
  { id: 'cake', name: '甜品菜单', thumbnailUrl: sCake, savedLabel: '11 月 30 日' },
]

/** 一张画面打开时是什么样。 */
export interface CanvasScreen {
  section: CanvasSection
  /** 不给就是一个新画布。 */
  boardId?: string
  assistant?: AssistantState
  view?: BoardView
  planned?: 'planned' | 'running' | 'done'
  output?: GenerationOutput
  edit?: EditImageStart & { wide?: boolean; cropped?: boolean }
  assetId?: string
  /** 关掉哪几样，看入口是不是整个不见。 */
  features?: Partial<CanvasFeatures>
  block?: GenerationBlock
  saveProblem?: 'failed' | 'changed-elsewhere'
  editOutputs?: ReadonlyArray<GenerationOutput>
  /** 旧版画布里还有没导入的。 */
  classic?: ReadonlyArray<ClassicBoard>
  /** 上一次没查清又点了生成。 */
  unresolved?: boolean
  /** 点「停止」时最后一张正好做完，按钮就地换成「重新生成」。 */
  finishesOnStop?: boolean
  /** 素材一页一页拿。 */
  pagedAssets?: boolean
  /** 已经放大好了。 */
  upscaled?: boolean
  /** 有一种做了新的，之前那张还没查清。 */
  kitEarlier?: boolean
  /** 从应用中心进来的；不写就是从首页。 */
  fromApps?: boolean
}

/** 助手打开时往左缩一点，让出右边。 */
const besideAssistant: BoardView = { x: 84, y: 28, scale: .72 }
const board: CanvasScreen = { section: 'board', boardId: 'perfume', view: { x: 84, y: 0, scale: 1 } }

function besideOpenAssistant(status: AssistantState['status'], planned?: CanvasScreen['planned']): CanvasScreen {
  return { ...board, view: besideAssistant, assistant: sampleAssistant(status), planned }
}

export const canvasScreens = {
  board,
  boardMenu: { ...board, fromApps: true },
  newBoard: { section: 'board' },
  all: { section: 'all' },
  image: { section: 'image' },
  imageRejected: { section: 'image', fromApps: true, output: { id: 'second-2', status: 'rejected', charge: 'not-charged' } },
  imageFailed: { section: 'image', fromApps: true, output: { id: 'second-2', status: 'failed', charge: 'not-charged' } },
  video: { section: 'video' },
  editMask: { section: 'edit', edit: { tool: 'mask', prompts: { mask: '替换为薄荷叶' }, strokes: sampleMask } },
  editBrush: { section: 'edit', edit: { tool: 'mask', maskTool: 'brush', prompts: { mask: '替换为薄荷叶' }, strokes: sampleMask } },
  editCrop: { section: 'edit', edit: { tool: 'crop', crop: sampleCrop } },
  editCropped: { section: 'edit', edit: { tool: 'crop', crop: sampleCrop, cropped: true } },
  editAngle: { section: 'edit', edit: { tool: 'angle' } },
  editBackground: { section: 'edit', edit: { tool: 'background', prompts: { background: '傍晚海边，微风' } } },
  editExtend: { section: 'edit', edit: { tool: 'extend', wide: true } },
  kit: { section: 'kit' },
  upscale: { section: 'upscale' },
  assets: { section: 'assets' },
  assetOpen: { section: 'assets', fromApps: true, assetId: 'asset-3' },
  prompts: { section: 'prompts' },
  templates: { section: 'templates' },
  assistantOpen: besideOpenAssistant('idle'),
  assistantPlanned: besideOpenAssistant('planned'),
  assistantAdded: besideOpenAssistant('added', 'planned'),
  assistantDone: besideOpenAssistant('done', 'done'),
} satisfies Record<string, CanvasScreen>

/** 界面稿没有画的几种，给用例和人工看。 */
export const canvasExtraScreens: Readonly<Record<string, CanvasScreen>> = {
  nothingPaid: { ...board, features: { image: false, video: false, kit: false, upscale: false, cutout: false, prompts: false, templates: false, assistant: false, audio: false } },
  noVideo: { ...board, features: { video: false, audio: false } },
  noVideoAssets: { section: 'assets', features: { video: false } },
  noVideoAssistant: { ...board, view: besideAssistant, assistant: idleAssistant, features: { video: false } },
  offline: { ...board, block: 'offline' },
  noBalance: { section: 'edit', block: 'insufficient-balance', edit: { tool: 'background', prompts: { background: '傍晚海边，微风' } } },
  notSaved: { ...board, saveProblem: 'failed' },
  imageUnconfirmed: { section: 'image', output: { id: 'second-2', status: 'unconfirmed' } },
  editQueued: { section: 'edit', edit: { tool: 'angle' }, editOutputs: [{ id: 'edit-1', status: 'queued' }] },
  editFailed: { section: 'edit', edit: { tool: 'angle' }, editOutputs: [{ id: 'edit-1', status: 'failed', charge: 'not-charged' }] },
  editUnconfirmed: { section: 'edit', edit: { tool: 'angle' }, editOutputs: [{ id: 'edit-1', status: 'unconfirmed' }, { id: 'edit-2', status: 'failed', charge: 'not-charged', message: '图片太大，换一张再试' }] },
  nodeStates: { ...board, boardId: 'states' },
  upscaled: { section: 'upscale', upscaled: true },
  kitEarlier: { section: 'kit', kitEarlier: true },
  classic: { section: 'all', classic: [{ id: 'old-1', name: '春季海报', editedLabel: '11 月 3 日', nodeCount: 18 }, { id: 'old-2', name: '门店菜单，第二版', editedLabel: '10 月 21 日', nodeCount: 7 }] },
  unresolved: { section: 'image', unresolved: true },
  finishesOnStop: { section: 'image', finishesOnStop: true },
  pagedAssets: { section: 'assets', pagedAssets: true },
  crowded: { section: 'board', boardId: 'crowded' },
}
