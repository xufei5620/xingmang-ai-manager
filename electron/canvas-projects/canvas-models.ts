import { resolveAiModelCapability, type ImageResolution } from '../ai-chat-protocol'
import { ChatGroupPreparationRequiredError } from '../chat-credential-coordinator'
import { classifyImageModelFamily, imageModelAliasRank, imageModelDisplayName, supportsImageModelEdits, supportsImageModelMask } from '../ai-image-model-catalog'
import type {
  CanvasGenerationModel, CanvasGenerationOptions, CanvasGenerationProvider, CanvasGenerationTask, CanvasProviderLogo,
} from '../ui-bridge/core/canvas-contract'
import { CanvasFailure, canvasMessages } from './canvas-failure'

export interface CanvasModelSource {
  /** 账号能用的分组，`image` 是专门出图的。 */
  listGroups(): Promise<readonly { readonly name: string; readonly ratio: number | string; readonly image?: true }[]>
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
  const value = typeof ratio === 'number' ? ratio : Number(ratio)
  return Number.isFinite(value) && value >= 0 ? value : Number.POSITIVE_INFINITY
}

const maximumImageGroups = 12
/** 历史账号站上问一个分组有哪些型号，要先有那个分组的密钥，没有就会新建一个。所以别的分组只问最便宜的几个。 */
const maximumOtherGroups = 4
const keepListMs = 5 * 60_000

/** 账号现在真能用的出图型号。先看专门出图的分组，一个都没有再看别的分组。 */
export async function loadImageModels(source: CanvasModelSource): Promise<readonly CanvasImageModel[]> {
  const groups = [...await source.listGroups()].sort((left, right) => costOf(left.ratio) - costOf(right.ratio))
  const dedicated = groups.filter(({ image }) => image)
  for (const candidates of [dedicated.slice(0, maximumImageGroups), groups.filter(({ image }) => !image).slice(0, maximumOtherGroups)]) {
    const listed = await Promise.all(candidates.map(async ({ name }) => {
      try { return { name, models: await source.listModels(name) } } catch (error) {
        // 还没有准备好不等于没有这个型号。尤其不能跳过这一组，换到更贵的那组。
        if (error instanceof ChatGroupPreparationRequiredError) throw new CanvasFailure('MODEL_UNAVAILABLE', error.message)
        return null
      }
    }))
    if (candidates.length && listed.every((entry) => entry === null)) throw new CanvasFailure('READ_FAILED', '没有读到能用的模型，请检查网络后再试。')
    // 漏掉的分组可能更便宜。不能用残缺的清单选型号、写缓存，或接着去普通分组里挑。
    if (listed.includes(null)) throw new CanvasFailure('IMAGE_GROUP_UNREAD', canvasMessages.groupUnread)
    const found = new Map<string, CanvasImageModel>()
    for (const entry of listed) {
      for (const model of entry?.models ?? []) {
        const described = describeImageModel(model, entry!.name)
        if (!described) continue
        // 同一个显示名只留一个：站上的 nano-banana-* 和谷歌原名是同一个东西。
        const same = found.get(described.name)
        if (!same || imageModelAliasRank(model) < imageModelAliasRank(same.id)) found.set(described.name, described)
      }
    }
    if (found.size) return [...found.values()]
  }
  return []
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
export function createKeptModels<T>(now: () => number, read: (source: CanvasModelSource) => Promise<readonly T[]>) {
  let known: { readonly owner: string; readonly at: number; readonly models: Promise<readonly T[]> } | null = null
  return {
    load(owner: string, source: CanvasModelSource): Promise<readonly T[]> {
      if (known?.owner === owner && now() - known.at < keepListMs) return known.models
      const models = read(source)
      const entry = { owner, at: now(), models }
      known = entry
      // 没读到的不记着，下一次再问。
      void models.then((list) => { if (!list.length && known === entry) known = null }, () => { if (known === entry) known = null })
      return models
    },
    forget(): void { known = null },
  }
}

export function createCanvasModels(now: () => number = Date.now) {
  const { load, forget } = createKeptModels(now, loadImageModels)
  return {
    load, forget,
    async require(owner: string, source: CanvasModelSource, modelId: string, task: CanvasGenerationTask): Promise<CanvasImageModel> {
      const model = (await load(owner, source)).find(({ id }) => id === modelId)
      if (!model) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型现在用不了，请换一个再试。')
      if (!model.tasks.includes(task)) {
        throw new CanvasFailure('MODEL_UNAVAILABLE', task === 'mask' ? '这个模型不支持局部重绘，请换一个再试。' : '这个模型不支持改图，请换一个再试。')
      }
      return model
    },
  }
}

export type CanvasModels = ReturnType<typeof createCanvasModels>
