// 主窗口出视频片段、视频剪辑页分镜和存成片这几条通道的入参（I5）。出片段的请求和画布共用一份解析
// （canvas-request-parser.ts 的 parseVideoGenerateInput），这里是剩下几条。
import { isRecord } from '../../input-guards'
import { parseVideoGenerateInput } from '../../canvas-request-parser'
import type { AiVideoGenerationInput } from '../../ai-video-service'
import type { VideoStudioPlanInput } from '../../ipc-contract'
import { videoStudioPlanLimits, type VideoStudioPlanAspect } from '../../video-studio-plan'
import { requiredString } from './common'

// 和作品库一样的上限（ai-video-asset-store.ts / ai-audio-asset-store.ts）：成片与配乐要存进同一处。
export const maximumVideoStudioExportBytes = 512 * 1024 * 1024
export const maximumVideoStudioAudioBytes = 128 * 1024 * 1024
export const maximumVideoStudioStreamChunkBytes = 4 * 1024 * 1024

const assetIdPattern = /^[A-Za-z0-9_-]{43}$/
const exportSessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const planFields = new Set(['requestId', 'group', 'model', 'idea', 'shotCount', 'secondsPerShot', 'aspect', 'captions'])
const rangeReadFields = new Set(['assetId', 'start', 'end'])
const writeExportChunkFields = new Set(['sessionId', 'position', 'bytes'])

export interface AiAssetRangeReadInput {
  assetId: string
  /** 左闭右开区间起点；省略时仅探测总字节数与 MIME。 */
  start?: number
  /** 左闭右开区间终点；与 start 成对出现，单片不超过 4 MB。 */
  end?: number
}

export interface VideoStudioWriteExportChunkInput {
  sessionId: string
  position: number
  bytes: Buffer
}

function isPlanAspect(value: unknown): value is VideoStudioPlanAspect {
  return value === '16:9' || value === '9:16' || value === '1:1'
}

export function parseAiVideoGenerateInput(value: unknown): AiVideoGenerationInput {
  const labels = { video: '视频', miniMax: 'MiniMax', references: 'images' } as const
  // 只有主窗口能标记原号重试，画布共用的字段白名单不变。
  if (!isRecord(value) || !Object.hasOwn(value, 'recoveryRetry')) return parseVideoGenerateInput(value, labels)
  const { recoveryRetry, ...request } = value
  if (typeof recoveryRetry !== 'boolean') throw new Error('视频重试标记格式错误')
  return { ...parseVideoGenerateInput(request, labels), recoveryRetry }
}

export function parseAiVideoAssetId(value: unknown): string {
  if (typeof value !== 'string' || !assetIdPattern.test(value)) throw new Error('视频编号格式错误')
  return value
}

// 文件名里 Windows 不认的字、控制字符和改写显示方向的那几个（防「片名.mp4」显示成别的扩展名）。
const unsafeFileNameCharacters = /[\u0000-\u001f\u007f<>:"/\\|?*\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
// Windows 的保留名：点前面那一截是它们的，整个文件名都不能用（CON.mp4 也不行）。
const reservedWindowsFileNames = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i
export const maximumVideoSaveNameLength = 80

/**
 * 另存成片时系统对话框里默认的文件名（视频剪辑页传片名）。它只是对话框的默认值，存到哪儿仍由用户在系统对话框里点、
 * 落盘照旧走原子写；这里只收一个干净的文件名：路径分隔符和 Windows 不认的字换成空格，去掉首尾的点和空白，
 * 最长 80 个字，接上 .mp4。洗完是空的、是 Windows 保留名就不用（交回 undefined，用作品库里原来的名字）。
 */
export function parseVideoSaveName(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > 200) throw new Error('另存的文件名格式错误')
  const cleaned = value.replace(unsafeFileNameCharacters, ' ').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '')
  const name = Array.from(cleaned).slice(0, maximumVideoSaveNameLength).join('').replace(/[\s.]+$/, '')
  if (!name || reservedWindowsFileNames.test(name.split('.')[0].trim())) return undefined
  return `${name}.mp4`
}

export function parseAiAudioAssetId(value: unknown): string {
  if (typeof value !== 'string' || !assetIdPattern.test(value)) throw new Error('音频编号格式错误')
  return value
}

function wholeNumberBetween(value: unknown, minimum: number, maximum: number, message: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(message)
  return value
}

export function parseVideoStudioPlanInput(value: unknown): VideoStudioPlanInput {
  if (!isRecord(value)) throw new Error('分镜请求格式错误')
  if (Object.keys(value).some((key) => !planFields.has(key))) throw new Error('分镜请求包含未知字段')
  const { maximumIdeaLength, minimumShots, maximumShots, minimumSecondsPerShot, maximumSecondsPerShot } = videoStudioPlanLimits
  // 想法是多行输入框里打的字，换行和制表照收，别的控制字符拒掉。
  if (typeof value.idea !== 'string' || !value.idea.trim() || value.idea.length > maximumIdeaLength
    || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value.idea)) {
    throw new Error(`想法要写 1 到 ${maximumIdeaLength} 个字`)
  }
  const aspect = value.aspect
  if (!isPlanAspect(aspect)) throw new Error('成片画面比例不受支持')
  if (typeof value.captions !== 'boolean') throw new Error('字幕开关格式错误')
  return {
    requestId: requiredString(value.requestId, '分镜请求标识', 160),
    group: requiredString(value.group, '分镜分组', 128),
    model: requiredString(value.model, '分镜模型', 128),
    idea: value.idea,
    shotCount: wholeNumberBetween(value.shotCount, minimumShots, maximumShots, `镜头数要在 ${minimumShots} 到 ${maximumShots} 个之间`),
    secondsPerShot: wholeNumberBetween(value.secondsPerShot, minimumSecondsPerShot, maximumSecondsPerShot,
      `每个镜头要在 ${minimumSecondsPerShot} 到 ${maximumSecondsPerShot} 秒之间`),
    aspect,
    captions: value.captions,
  }
}

/**
 * 页面拼好的成片字节（渲染层的 Uint8Array 过 IPC 到这边还是 Uint8Array，几百 MB 也一次过得来）。
 * 是不是 MP4 由作品库按文件头再核一遍。
 */
export function parseVideoStudioExportBytes(value: unknown): Buffer {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value
  if (!(bytes instanceof Uint8Array)) throw new Error('成片内容格式错误')
  if (bytes.byteLength === 0) throw new Error('成片内容为空，请重新导出')
  if (bytes.byteLength > maximumVideoStudioExportBytes) throw new Error('成片超过 512 MB，无法存入作品库；请调低清晰度或减少片段后重试')
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function parseAssetRangeReadInput(
  value: unknown,
  parseAssetId: (assetId: unknown) => string,
  maximumAssetBytes: number,
  label: string,
): AiAssetRangeReadInput {
  if (!isRecord(value)) throw new Error(`${label}分片读取请求格式错误`)
  if (Object.keys(value).some((key) => !rangeReadFields.has(key))) throw new Error(`${label}分片读取请求包含未知字段`)
  const assetId = parseAssetId(value.assetId)
  const hasStart = value.start !== undefined
  const hasEnd = value.end !== undefined
  if (!hasStart && !hasEnd) return { assetId }
  if (!hasStart || !hasEnd) throw new Error(`${label}分片读取范围必须同时指定起止偏移`)
  const start = wholeNumberBetween(value.start, 0, maximumAssetBytes - 1, `${label}分片读取起始偏移无效`)
  const end = wholeNumberBetween(value.end, start + 1, maximumAssetBytes, `${label}分片读取结束偏移无效`)
  if (end - start > maximumVideoStudioStreamChunkBytes) {
    throw new Error(`${label}单次分片读取不能超过 4 MB`)
  }
  return { assetId, start, end }
}

/** 视频片段按需分片读取入参（[start, end) 左闭右开，单片 ≤ 4 MB；省略起止偏移时仅探测大小）。 */
export function parseAiVideoRangeReadInput(value: unknown): AiAssetRangeReadInput {
  return parseAssetRangeReadInput(value, parseAiVideoAssetId, maximumVideoStudioExportBytes, '视频')
}

/** 背景音乐按需分片读取入参（[start, end) 左闭右开，单片 ≤ 4 MB；省略起止偏移时仅探测大小）。 */
export function parseAiAudioRangeReadInput(value: unknown): AiAssetRangeReadInput {
  return parseAssetRangeReadInput(value, parseAiAudioAssetId, maximumVideoStudioAudioBytes, '音频')
}

/** 流式导出会话编号：严格 UUID 格式，拒绝任意路径字符。 */
export function parseVideoStudioExportSessionId(value: unknown): string {
  if (typeof value !== 'string' || !exportSessionIdPattern.test(value)) throw new Error('视频导出会话编号格式错误')
  return value
}

/** 流式导出分片写入入参：校验会话 UUID、非负安全整数偏移、单片 1 B–4 MB 且不越 512 MB 总上限，零拷贝返回 Buffer。 */
export function parseVideoStudioWriteExportChunkInput(value: unknown): VideoStudioWriteExportChunkInput {
  if (!isRecord(value)) throw new Error('流式导出写入请求格式错误')
  if (Object.keys(value).some((key) => !writeExportChunkFields.has(key))) throw new Error('流式导出写入请求包含未知字段')
  const sessionId = parseVideoStudioExportSessionId(value.sessionId)
  const position = wholeNumberBetween(value.position, 0, maximumVideoStudioExportBytes - 1, '视频写入偏移无效')
  const raw = value.bytes instanceof ArrayBuffer ? new Uint8Array(value.bytes) : value.bytes
  if (!(raw instanceof Uint8Array)) throw new Error('视频写入分片格式错误')
  if (raw.byteLength === 0) throw new Error('视频写入分片为空')
  if (raw.byteLength > maximumVideoStudioStreamChunkBytes) throw new Error('视频写入分片不能超过 4 MB')
  if (!Number.isSafeInteger(position + raw.byteLength) || position + raw.byteLength > maximumVideoStudioExportBytes) {
    throw new Error('成片超过 512 MB，无法存入作品库；请调低清晰度或减少片段后重试')
  }
  return {
    sessionId,
    position,
    bytes: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength),
  }
}
