import { resolveAiModelCapability, type MiniMaxVideoResolution } from '../ai-chat-protocol'
import { mapWithConcurrency } from '../async-map'
import type { CanvasGenerateVideoInput, CanvasGenerationProvider, CanvasVideoSeconds } from '../ui-bridge/core/canvas-contract'
import { CanvasFailure, canvasMessages } from './canvas-failure'
import { costOf, createKeptModels, type CanvasModelSource } from './canvas-models'

export type CanvasVideoRatio = CanvasGenerateVideoInput['ratio']
export const canvasVideoRatios: readonly CanvasVideoRatio[] = ['16:9', '9:16', '1:1']
export const canvasVideoResolutions: readonly MiniMaxVideoResolution[] = ['480p', '720p']
export const canvasVideoSeconds: readonly CanvasVideoSeconds[] = [5, 10, 15]

export interface CanvasVideoModel {
  readonly id: string
  /** 型号在哪个分组里用。查进度、取回来都要用这个分组的密钥，所以跟着那一次一起存。 */
  readonly group: string
  readonly providerId: 'minimax' | 'grok'
  /** 菜单里的名字，厂商写在上一层。 */
  readonly name: string
  readonly fullName: string
  readonly detail?: string
  readonly resolutions: readonly MiniMaxVideoResolution[]
  readonly lastFrame: boolean
}

const providers = [
  { id: 'minimax', name: 'MiniMax', logo: 'minimax', lastFrame: true },
  { id: 'grok', name: 'Grok', logo: 'grok' },
] as const satisfies readonly Omit<CanvasGenerationProvider, 'models'>[]

const minimaxDetails: Readonly<Record<string, string>> = { base: '画质最好', fast: '更快', mini: '最省' }

function titled(words: readonly string[]): string {
  return words.map((word) => /^\d/.test(word) ? word : word[0].toUpperCase() + word.slice(1)).join(' ')
}

/** 能力表里没放通的回 null。5、10、15 秒三档两家都收，不用再按型号分。 */
export function describeVideoModel(model: string, group: string): CanvasVideoModel | null {
  let capability: ReturnType<typeof resolveAiModelCapability>
  try { capability = resolveAiModelCapability(model) } catch { return null }
  if (capability.kind !== 'video' || !capability.available || capability.hidden) return null
  if (canvasVideoSeconds.some((seconds) => seconds < capability.minimumSeconds || seconds > capability.maximumSeconds)) return null
  const words = capability.model.split('-').filter(Boolean)
  switch (capability.provider) {
    case 'minimax-h3': {
      const name = titled(words.slice(1))
      return {
        id: model, group, providerId: 'minimax', name, fullName: `MiniMax ${name}`, detail: minimaxDetails[words.at(-1)!],
        resolutions: canvasVideoResolutions, lastFrame: true,
      }
    }
    case 'grok-video': return { id: model, group, providerId: 'grok', name: titled(words), fullName: titled(words), resolutions: [], lastFrame: false }
  }
}

/** 账号现在真能用的视频型号。视频型号不在专门出图的分组里，每个分组都要问；同一个型号用倍率最低的那个分组。 */
export async function loadVideoModels(source: CanvasModelSource): Promise<readonly CanvasVideoModel[]> {
  const groups = [...await source.listGroups()].sort((left, right) => costOf(left.ratio) - costOf(right.ratio))
  const listed = await mapWithConcurrency(groups, 3, async ({ name }) => {
    try { return { name, models: await source.listModels(name) } } catch { return null }
  })
  const found = new Map<string, CanvasVideoModel>()
  for (const entry of listed) {
    for (const model of entry?.models ?? []) {
      const described = describeVideoModel(model, entry!.name)
      if (described && !found.has(described.fullName)) found.set(described.fullName, described)
    }
  }
  // 有视频的正好是没读到的那一组时，不能说成这个账号没有。
  if (listed.includes(null)) {
    if (!found.size) throw new CanvasFailure('READ_FAILED', videoMessages.modelsNotRead)
    // 已读到的型号在缺的那组里可能更便宜，不能拿这一份缓存或下单。
    throw new CanvasFailure('VIDEO_GROUP_UNREAD', canvasMessages.groupUnread)
  }
  return [...found.values()]
}

export function buildVideoProviders(models: readonly CanvasVideoModel[]): readonly CanvasGenerationProvider[] {
  return providers.flatMap((provider): CanvasGenerationProvider[] => {
    const listed = models.filter(({ providerId }) => providerId === provider.id)
      .map(({ id, name, detail, resolutions }) => ({ id, name, resolutions, tasks: ['video' as const], ...(detail ? { detail } : {}) }))
    return listed.length ? [{ ...provider, models: listed }] : []
  })
}

export const videoMessages = {
  /** 历史账号那个站没有视频接口。 */
  accountUnsupported: '当前账号暂时不能生成视频。',
  noModel: '当前账号没有能用的视频模型。',
  modelsNotRead: '没有读到能用的视频模型，请检查网络后再试。',
  /** 整页写原因的时候没有「生成」可以再点，重新进这一页才会再问一次。 */
  modelsNotReadPage: '没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。',
} as const

export function createCanvasVideoModels(now: () => number = Date.now) {
  const { load, forget } = createKeptModels(now, loadVideoModels)
  return {
    load, forget,
    async require(owner: string, source: CanvasModelSource, modelId: string): Promise<CanvasVideoModel> {
      const model = (await load(owner, source)).find(({ id }) => id === modelId)
      if (!model) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型现在用不了，请换一个再试。')
      return model
    },
  }
}
