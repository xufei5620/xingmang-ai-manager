import type { ChargeState, GenerationBlock, GenerationModel, GenerationProvider, GenerationSelection, GenerationTask } from './types'

export interface RatioOption {
  value: string
  width: number
  height: number
}

const imageRatios: ReadonlyArray<RatioOption> = [
  { value: '1:1', width: 18, height: 18 },
  { value: '3:4', width: 15, height: 20 },
  { value: '4:3', width: 20, height: 15 },
  { value: '9:16', width: 12, height: 21 },
  { value: '16:9', width: 21, height: 12 },
]
const videoRatios = ['16:9', '9:16', '1:1'].flatMap((value) => imageRatios.filter((ratio) => ratio.value === value))
/** 跟主程序收描述的上限一样。 */
export const maximumPrompt = 8_000
const amounts = { image: [1, 2, 4], video: [5, 10, 15] } as const

export function findProvider(providers: ReadonlyArray<GenerationProvider>, selection: GenerationSelection): GenerationProvider | undefined {
  return providers.find(({ id }) => id === selection.providerId)
}

function defaultModel(provider: GenerationProvider, task: GenerationTask): GenerationModel | undefined {
  return provider.models.find(({ tasks }) => tasks.includes(task)) ?? provider.models[0]
}

/** 显示和下单都按客户选的编号找。还没选过才用默认值，选过但没读到的不能替换。 */
export function findModel(provider: GenerationProvider | undefined, selection: GenerationSelection, task: GenerationTask): GenerationModel | undefined {
  if (!provider) return undefined
  const chosen = selection.modelIds[provider.id]
  return chosen === undefined ? defaultModel(provider, task) : provider.models.find(({ id }) => id === chosen)
}

/** 做不了这件活的写明原因，不让选。 */
export function unavailableReason(task: GenerationTask, tasks: ReadonlyArray<GenerationTask>): string | undefined {
  if (tasks.includes(task)) return undefined
  if (task === 'mask') return '不支持局部重绘'
  if (task === 'edit') return '不支持图片编辑'
  return '暂不可用'
}

export function providerTasks(provider: GenerationProvider): GenerationTask[] {
  return provider.models.flatMap(({ tasks }) => tasks)
}

export function ratiosFor(task: GenerationTask, provider: GenerationProvider | undefined): ReadonlyArray<RatioOption> | null {
  if (task === 'video') return videoRatios
  return task === 'image' && !provider?.automaticRatio ? imageRatios : null
}

export function amountsFor(task: GenerationTask): ReadonlyArray<number> {
  return task === 'video' ? amounts.video : amounts.image
}

export function amountLabel(task: GenerationTask, amount: number): string {
  return task === 'video' ? `${amount} 秒` : `${amount} 张`
}

export function sizeLabel(task: GenerationTask, provider: GenerationProvider | undefined, selection: GenerationSelection): string {
  const amount = amountLabel(task, selection.amount)
  return ratiosFor(task, provider) ? `${selection.ratio} · ${amount}` : amount
}

/** 换了厂商或型号，清晰度跟着换到新型号能选的；原来那档还在就不动。 */
export function settleGeneration(providers: ReadonlyArray<GenerationProvider>, task: GenerationTask, selection: GenerationSelection): GenerationSelection {
  const provider = findProvider(providers, selection) ?? providers[0]
  if (!provider) return selection
  const remembered = findModel(provider, selection, task)
  const model = remembered?.tasks.includes(task) ? remembered : defaultModel(provider, task)
  if (!model) return selection
  const resolution = selection.resolution !== undefined && model.resolutions.includes(selection.resolution) ? selection.resolution : model.resolutions[0]
  return { ...selection, providerId: provider.id, modelIds: { ...selection.modelIds, [provider.id]: model.id }, resolution }
}

export function chargeLabel(charge: ChargeState, task?: GenerationTask): string {
  if (charge === 'not-charged') return '未扣费'
  if (charge === 'charged') return '已扣费'
  if (charge === 'refunded') return '已退款，实际扣费为零'
  return task === 'video' ? '可能已扣费，请到用量明细核对' : '可能已扣费，以用量明细为准'
}

/** 鼠标停在会花钱的按钮上时显示，点之前就知道要做几张、扣不扣费。 */
export function spendTitle(work: string): string {
  return `${work}，按用量扣费`
}

export const blockTexts: Readonly<Record<GenerationBlock, { text: string; action?: string }>> = {
  offline: { text: '网络已断开，连上后才能生成' },
  'models-not-read': { text: '模型读取失败，请在左侧点「重新读取」' },
  'prepare-models': { text: '当前账号需要先准备绘图密钥。点「生成」后先选模型，不会直接出图。' },
  'insufficient-balance': { text: '余额不足，充值后才能生成', action: '充值' },
  'folder-not-ready': { text: '素材文件夹用不了，做好的作品没有地方放', action: '去设置' },
}
