import { resolveAiModelCapability, type ImageResolution } from '../ai-chat-protocol'
import { ChatGroupPreparationRequiredError } from '../chat-credential-coordinator'
import { classifyImageModelFamily, imageModelAliasRank, imageModelDisplayName, supportsImageModelEdits, supportsImageModelMask } from '../ai-image-model-catalog'
import type {
  CanvasGenerationModel, CanvasGenerationOptions, CanvasGenerationProvider, CanvasGenerationTask, CanvasProviderLogo,
} from '../ui-bridge/core/canvas-contract'
import { CanvasFailure, canvasMessages } from './canvas-failure'

interface ModelGroup {
  readonly name: string
  readonly ratio: number | string
  readonly image?: true
}

export interface CanvasModelSource {
  /** 账号能用的分组，`image` 是专门出图的。 */
  listGroups(): Promise<readonly ModelGroup[]>
  listModels(group: string): Promise<readonly string[]>
  /** 仅限点「生成」后补齐历史账号缺少的密钥，普通读取不调用。 */
  prepareModels?(group: string): Promise<readonly string[]>
}

/** 一个型号在哪个分组里用。同一个型号几个分组都有时，用倍率最低的那个。 */
export interface CanvasImageModel {
  readonly id: string
  readonly group: string
  readonly name: string
  readonly providerId: string
  readonly automaticRatio: boolean
  readonly resolutions: readonly ImageResolution[]
  readonly tasks: readonly CanvasGenerationTask[]
}

const providers: readonly { readonly id: string; readonly name: string; readonly logo: CanvasProviderLogo; readonly automaticRatio?: true }[] = [
  { id: 'openai', name: 'OpenAI', logo: 'openai' },
  { id: 'google', name: 'Google', logo: 'google' },
  { id: 'jimeng', name: '即梦', logo: 'jimeng', automaticRatio: true },
  { id: 'grok', name: 'Grok', logo: 'grok', automaticRatio: true },
]

/** 界面上的比例换成发给模型的尺寸。两边只认这五种。 */
export const canvasSizeByRatio: Readonly<Record<string, string>> = {
  '1:1': '1024x1024',
  '3:4': '1152x1536',
  '4:3': '1536x1152',
  '9:16': '720x1280',
  '16:9': '1280x720',
}

/** 扩图、套图还会用到的几档，不放给客户选。 */
const extraSizeByRatio: Readonly<Record<string, string>> = {
  '3:2': '1536x1024', '2:3': '1024x1536', '5:4': '1280x1024', '4:5': '1024x1280', '21:9': '1792x768',
}

export function resolveCanvasSize(ratio: string): string | null {
  return canvasSizeByRatio[ratio] ?? extraSizeByRatio[ratio] ?? null
}

/** 改图时出来的图要跟原图一个形状，不然局部重绘会错位、换背景会被裁掉一截。 */
export function resolveMatchingSize(model: Pick<CanvasImageModel, 'providerId'>, width: number, height: number, resolution?: string): string {
  const ratio = width / height
  if (model.providerId === 'openai' && (resolution ?? '1K') === '1K' && ratio <= 3 && ratio >= 1 / 3) {
    const scale = Math.sqrt((1024 * 1024) / (width * height))
    const side = (length: number) => Math.max(256, Math.round((length * scale) / 16) * 16)
    return `${side(width)}x${side(height)}`
  }
  const known = Object.entries({ ...canvasSizeByRatio, ...extraSizeByRatio })
  const distance = (name: string) => {
    const [across, down] = name.split(':').map(Number)
    return Math.abs(Math.log((across / down) / ratio))
  }
  return known.reduce((best, entry) => distance(entry[0]) < distance(best[0]) ? entry : best)[1]
}

function providerOf(model: string): string | null {
  switch (classifyImageModelFamily(model)) {
    case 'gpt-image': return 'openai'
    case 'gemini-image': return 'google'
    case 'jimeng': return 'jimeng'
    case 'grok-image': return 'grok'
    // 名字里带 seedream 的就是即梦；别家的没有图标也没核对过尺寸，先不列。
    case 'images-api': return /seedream/i.test(model) ? 'jimeng' : null
    case null: return null
  }
}

function displayName(model: string): string {
  const alias = imageModelDisplayName(model)
  if (alias !== model) return alias
  if (/^jimeng_/i.test(model)) return '即梦'
  // gpt-image-2.6-flare 写成 GPT Image 2.6 Flare，别的照同样的规矩。
  return model.split('/').at(-1)!.split(/[-_]/).filter(Boolean)
    .map((word) => /^gpt$/i.test(word) ? 'GPT' : /^\d/.test(word) ? word : word[0].toUpperCase() + word.slice(1)).join(' ')
}

export function describeImageModel(model: string, group: string): CanvasImageModel | null {
  const providerId = providerOf(model)
  if (!providerId) return null
  let capability: ReturnType<typeof resolveAiModelCapability>
  try { capability = resolveAiModelCapability(model) } catch { return null }
  if (capability.kind !== 'image' || !capability.available || capability.hidden) return null
  return {
    id: model, group, name: displayName(model), providerId,
    automaticRatio: providers.some(({ id, automaticRatio }) => id === providerId && automaticRatio),
    resolutions: capability.resolutions.length > 1 ? capability.resolutions : [],
    tasks: [
      'image',
      ...(supportsImageModelEdits(model) ? ['edit' as const] : []),
      ...(supportsImageModelMask(model) ? ['mask' as const] : []),
    ],
  }
}

export function costOf(ratio: number | string): number {
  if (typeof ratio === 'string' && !ratio.trim()) return Number.POSITIVE_INFINITY
  const value = typeof ratio === 'number' ? ratio : Number(ratio)
  return Number.isFinite(value) && value >= 0 ? value : Number.POSITIVE_INFINITY
}

interface GroupListing {
  readonly name: string
  readonly cost: number
  readonly models: readonly string[] | null
  readonly preparation?: ChatGroupPreparationRequiredError
}

/**
 * 服务端答了一个型号都没有，就是这个分组现在没开，重试多少次都一样，不算没读到，也不该挡住别的分组。
 * 打开星芒以后它明明给出过这一类型号、这次却空了的，照没读到算，免得悄悄换去更贵的分组。
 */
export async function readModelGroup(
  source: CanvasModelSource, { name, ratio }: ModelGroup, offered: Set<string>, offers: (model: string) => boolean,
): Promise<GroupListing> {
  const cost = costOf(ratio)
  try {
    const models = await source.listModels(name)
    if (models.some(offers)) offered.add(name)
    return { name, cost, models: models.length || !offered.has(name) ? models : null }
  } catch (error) {
    return { name, cost, models: null, preparation: error instanceof ChatGroupPreparationRequiredError ? error : undefined }
  }
}

/** 有分组没读到时，只用不比它贵的报价，不能把未知倍率当成高价。 */
export function confirmedModelGroups(listed: readonly GroupListing[]) {
  const missing = listed.filter(({ models }) => !models)
  if (!missing.length) return { groups: listed, incomplete: false }
  if (missing.some(({ cost }) => !Number.isFinite(cost))) return { groups: [], incomplete: true }
  const limit = missing.reduce((lowest, { cost }) => Math.min(lowest, cost), Infinity)
  return { groups: listed.filter(({ cost }) => cost <= limit), incomplete: true }
}

interface ModelCatalog<T> {
  readonly models: readonly T[]
  readonly incomplete: boolean
}

const maximumImageGroups = 12
/** 历史账号站上问一个分组有哪些型号，要先有那个分组的密钥，没有就会新建一个。所以别的分组只问最便宜的几个。 */
const maximumOtherGroups = 4
const keepListMs = 5 * 60_000

/** 账号现在真能用的出图型号。先看专门出图的分组，一个都没有再看别的分组。 */
async function readImageCatalog(source: CanvasModelSource, offered: Set<string>): Promise<ModelCatalog<CanvasImageModel>> {
  const groups = [...await source.listGroups()].sort((left, right) => costOf(left.ratio) - costOf(right.ratio))
  const dedicated = groups.filter(({ image }) => image)
  for (const candidates of [dedicated.slice(0, maximumImageGroups), groups.filter(({ image }) => !image).slice(0, maximumOtherGroups)]) {
    const listed = await Promise.all(candidates.map((group) => readModelGroup(source, group, offered, (model) => describeImageModel(model, group.name) !== null)))
    const { groups: confirmed, incomplete } = confirmedModelGroups(listed)
    const found = new Map<string, CanvasImageModel>()
    for (const { name, models } of confirmed) {
      for (const model of models ?? []) {
        const described = describeImageModel(model, name)
        if (!described) continue
        // 同一个显示名只留一个：站上的 nano-banana-* 和谷歌原名是同一个东西。
        const same = found.get(described.name)
        if (!same || imageModelAliasRank(model) < imageModelAliasRank(same.id)) found.set(described.name, described)
      }
    }
    if (found.size) return { models: [...found.values()], incomplete }
    // 专组没问全、或者空着，都不能转去普通组。需要客户点「生成」才能准备的，仍走原有的确认入口。
    if (listed.some(({ models }) => !models?.length)) {
      const preparation = listed.find((entry) => entry.preparation)?.preparation
      if (preparation) throw new CanvasFailure('MODEL_UNAVAILABLE', preparation.message)
      // 即使所有出图专组都没读到，失败也只属于图片，不能抹掉同时查到的视频型号。
      throw new CanvasFailure('IMAGE_GROUP_UNREAD', canvasMessages.groupUnread)
    }
  }
  return { models: [], incomplete: false }
}

export async function loadImageModels(source: CanvasModelSource): Promise<readonly CanvasImageModel[]> {
  return (await readImageCatalog(source, new Set())).models
}

export function buildGenerationOptions(models: readonly CanvasImageModel[]): CanvasGenerationOptions {
  const image = providers.flatMap((provider): CanvasGenerationProvider[] => {
    const listed = models.filter(({ providerId }) => providerId === provider.id)
      .map(({ id, name, resolutions, tasks }): CanvasGenerationModel => ({
        id, name, resolutions, tasks, ...(tasks.includes('mask') ? { detail: '支持局部重绘' } : {}),
      }))
    return listed.length ? [{ ...provider, models: listed }] : []
  })
  return { image, video: [] }
}

/** 型号清单五分钟内不重复问服务端；换了账号从头来。 */
export function createKeptModels<T extends { readonly id: string }>(
  now: () => number, read: (source: CanvasModelSource, offered: Set<string>) => Promise<ModelCatalog<T>>, unread: 'IMAGE_GROUP_UNREAD' | 'VIDEO_GROUP_UNREAD',
) {
  let known: { readonly owner: string; readonly at: number; readonly result: Promise<ModelCatalog<T>> } | null = null
  let offered: { readonly owner: string; readonly groups: Set<string> } | null = null

  function catalog(owner: string, source: CanvasModelSource): Promise<ModelCatalog<T>> {
    if (known?.owner === owner && now() - known.at < keepListMs) return known.result
    if (offered?.owner !== owner) offered = { owner, groups: new Set() }
    const result = read(source, offered.groups)
    const entry = { owner, at: now(), result }
    known = entry
    // 同时在读的共用一次。缺组时即使有能用的型号，下一次查询或下单也要重新比价。
    const discard = () => { if (known === entry) known = null }
    void result.then(({ models, incomplete }) => { if (incomplete || !models.length) discard() }, discard)
    return result
  }

  return {
    catalog,
    async load(owner: string, source: CanvasModelSource): Promise<readonly T[]> {
      return (await catalog(owner, source)).models
    },
    async require(owner: string, source: CanvasModelSource, modelId: string): Promise<T> {
      const { models, incomplete } = await catalog(owner, source)
      const model = models.find(({ id }) => id === modelId)
      if (model) return model
      if (incomplete) throw new CanvasFailure(unread, canvasMessages.groupUnread)
      throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型现在用不了，请换一个再试。')
    },
    forget(): void { known = null },
  }
}

export function createCanvasModels(now: () => number = Date.now) {
  const kept = createKeptModels(now, readImageCatalog, 'IMAGE_GROUP_UNREAD')
  return {
    ...kept,
    async require(owner: string, source: CanvasModelSource, modelId: string, task: CanvasGenerationTask): Promise<CanvasImageModel> {
      const model = await kept.require(owner, source, modelId)
      if (!model.tasks.includes(task)) {
        throw new CanvasFailure('MODEL_UNAVAILABLE', task === 'mask' ? '这个模型不支持局部重绘，请换一个再试。' : '这个模型不支持改图，请换一个再试。')
      }
      return model
    },
  }
}

export type CanvasModels = ReturnType<typeof createCanvasModels>
