import type {
  CanvasAssetSummary, CanvasBoardDocument, CanvasBoardNode, CanvasClassicProjectSummary, CanvasDomainService, CanvasGenerationChoice, CanvasKitItemId, CanvasOutput, CanvasProjectSummary, CanvasTemplateSummary, CanvasTurn,
} from '../../../../core/canvas-contract'
import type { UiResult } from '../../../../core/common'
import type { BoardDocument, BoardNode, Point } from '../../../pages/canvas/board/board-model'
import type { BoardHistory, NodeResult } from '../../../pages/canvas/board/board-history'
import { findModel, findProvider, ratiosFor, settleGeneration } from '../../../pages/canvas/generation-options'
import type {
  CanvasAsset, CanvasEntry, CanvasTemplate, GenerationOutput, GenerationProvider, GenerationSelection, GenerationTask, GenerationTurn, ImageVersion, KitItem,
} from '../../../pages/canvas/types'
import type { UiDomainApi } from '../../bridge'

/** 主进程的数据和画面要的样子之间来回换。全是纯函数，不碰接口。 */

export type CanvasApi = UiDomainApi<CanvasDomainService>
export type PictureUrl = (assetId: string | undefined, size?: 'thumbnail' | 'preview') => string | undefined

/** 图还没取回来的时候先垫一张透明的，不出现破图标。 */
export const blankPicture = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA='
/** 主进程一段文字最多收这么长（canvas-document.ts 的 maximumCanvasNodeText）。 */
export const maximumBoardText = 20_000
export const classicPrefix = 'classic:'

type Failure = { readonly ok: false; readonly error: { readonly code: string; readonly customerMessage: string } }

/** 接口自己断了（窗口正在关、主进程没回）也变成一个说得清的结果，不让页面卡住。 */
export async function ask<T>(work: () => Promise<UiResult<T, string>>): Promise<{ readonly ok: true; readonly data: T } | Failure> {
  try {
    return await work()
  } catch {
    return { ok: false, error: { code: 'NO_ANSWER', customerMessage: '没有得到回应，请稍后再试。' } }
  }
}

export function describeDay(value: string, now: Date): string {
  const date = new Date(value)
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000)
  if (days === 0) return now.getTime() - date.getTime() < 60_000 ? '刚刚' : `今天 ${clockOf(date)}`
  if (days === 1) return '昨天'
  const day = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()} 年 ${day}`
}

function clockOf(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 新画布在前。旧版画布里还没抄过来的排在最后，点开时抄一份。`covers` 是前几个要配封面。 */
export function toCanvasEntries(
  projects: readonly CanvasProjectSummary[], classic: readonly CanvasClassicProjectSummary[], picture: PictureUrl, now: Date, covers = projects.length,
): CanvasEntry[] {
  return [
    ...projects.map(({ projectId, name, updatedAt, coverAssetId, problem }, index): CanvasEntry => {
      const cover = index < covers ? picture(coverAssetId) : undefined
      return { id: projectId, name, editedLabel: describeDay(updatedAt, now), thumbnailUrl: cover, coverUrl: cover, problem }
    }),
    ...classic.filter(({ importedProjectId }) => importedProjectId === undefined)
      .map(({ classicId, name }): CanvasEntry => ({ id: `${classicPrefix}${classicId}`, name, editedLabel: '旧版画布，点开后复制一份' })),
  ]
}

export function toBoardDocument({ nodes, edges }: CanvasBoardDocument): BoardDocument {
  return { nodes: nodes.map((node) => ({ ...node })), edges: edges.map((edge) => ({ ...edge })) }
}

/** 存盘的那一份：只带主进程认得的字段，图片地址、扣费情况不存。 */
export function toStoredDocument({ nodes, edges }: BoardDocument): CanvasBoardDocument {
  return {
    nodes: nodes.map(({ id, kind, title, x, y, width, height, text, assetId, durationLabel, groupId, state, operationId }): CanvasBoardNode => ({
      id, kind, title: title.slice(0, 200), x, y, width, height,
      ...(text === undefined ? {} : { text }), ...(assetId === undefined ? {} : { assetId }), ...(durationLabel ? { durationLabel } : {}),
      ...(groupId === undefined ? {} : { groupId }), ...(state === undefined ? {} : { state }), ...(operationId === undefined ? {} : { operationId }),
    })),
    edges: edges.map(({ id, from, to }) => ({ id, from, to })),
  }
}

/** 一段文字超过能存的长度就截短，返回同一份表示没有动。 */
export function limitBoardTexts(document: BoardDocument): BoardDocument {
  if (document.nodes.every(({ text }) => (text?.length ?? 0) <= maximumBoardText)) return document
  return { ...document, nodes: document.nodes.map((node) => (node.text?.length ?? 0) <= maximumBoardText ? node : { ...node, text: node.text?.slice(0, maximumBoardText) }) }
}

/**
 * 给画布上的每一格配上图。没变的格子、没变的整张画布都交回原来那一份，
 * 五百张图一张张取回来时，画板不会跟着把五百格重画五百遍。
 */
export function createBoardPainter(picture: PictureUrl): (history: BoardHistory) => BoardHistory {
  const painted = new WeakMap<BoardNode, BoardNode>()
  let last: { readonly source: BoardHistory; readonly result: BoardHistory } | undefined
  function paint(node: BoardNode): BoardNode {
    if (node.assetId === undefined || node.kind !== 'image') return node
    const previewUrl = picture(node.assetId)
    const known = painted.get(node)
    if (known && known.previewUrl === previewUrl) return known
    const next = { ...node, previewUrl }
    painted.set(node, next)
    return next
  }
  return (source) => {
    const nodes = source.present.nodes.map(paint)
    if (last?.source === source && nodes.every((node, index) => node === last?.result.present.nodes[index])) return last.result
    last = { source, result: { ...source, present: { ...source.present, nodes } } }
    return last.result
  }
}

/** 从别的页面送过来的图放在已有内容的右边，不用客户满画布找。 */
export function besideContent({ nodes }: BoardDocument, count: number): Point {
  if (nodes.length === 0) return { x: 0, y: 0 }
  const right = Math.max(...nodes.map(({ x, width }) => x + width))
  const top = Math.min(...nodes.map(({ y }) => y))
  const columns = Math.ceil(Math.sqrt(count))
  return { x: right + 96 + columns * 132, y: top + Math.ceil(count / columns) * 115 }
}

/** 生成结果写到画布那一格上是什么样。 */
export function toNodeResult({ status, assetId, charge }: CanvasOutput): NodeResult {
  switch (status) {
    case 'done': return { state: undefined, charge: undefined, operationId: undefined, assetId }
    case 'queued': case 'running': return { state: 'running', charge: undefined }
    case 'unconfirmed': case 'unsaved': return { state: 'unconfirmed', charge: undefined }
    default: return { state: 'failed', charge: charge ?? 'unknown' }
  }
}

/** 客户可能刚撤销了一步，那一格只在前面或后面的某一步里，也要找到。 */
export function findOperationNode({ present, past, future }: BoardHistory, outputId: string): BoardNode | undefined {
  for (const { nodes } of [present, ...past, ...future]) {
    const node = nodes.find(({ operationId }) => operationId === outputId)
    if (node) return node
  }
  return undefined
}

/** 界面会在后面接上扣没扣费，这里去掉句号，读起来是一句话。 */
function shortMessage(message: string | undefined): string | undefined {
  return message?.replace(/。$/, '')
}

export function toGenerationOutput(output: CanvasOutput, picture: PictureUrl, size: 'thumbnail' | 'preview' = 'thumbnail'): GenerationOutput {
  const { outputId: id, status, assetId, charge = 'unknown', customerMessage, ahead } = output
  switch (status) {
    case 'done': return { id, status, url: picture(assetId, size) ?? blankPicture }
    case 'running': return { id, status }
    case 'queued': return { id, status, ahead }
    case 'failed': case 'rejected': return { id, status, charge, message: shortMessage(customerMessage) }
    default: return { id, status }
  }
}

/** 翻得到的旧图用小图，最近几轮用清楚的，免得一次把几百张大图全读进来。 */
const sharpTurns = 6

export function toGenerationTurns(turns: readonly CanvasTurn[], picture: PictureUrl): GenerationTurn[] {
  return turns.map(({ turnId, prompt, modelName, referenceAssetIds, outputs }, index) => ({
    id: turnId, prompt, detail: `${modelName}，${outputs.length} 张`,
    referenceUrl: referenceAssetIds.length > 0 ? picture(referenceAssetIds[0]) : undefined,
    outputs: outputs.map((output) => toGenerationOutput(output, picture, index >= turns.length - sharpTurns ? 'preview' : 'thumbnail')),
  }))
}

export function putTurn(turns: readonly CanvasTurn[], turn: CanvasTurn): readonly CanvasTurn[] {
  return turns.some(({ turnId }) => turnId === turn.turnId) ? turns.map((item) => item.turnId === turn.turnId ? turn : item) : [...turns, turn]
}

export function findOutput(turns: readonly CanvasTurn[], outputId: string): { readonly turn: CanvasTurn; readonly output: CanvasOutput } | undefined {
  // 重做时用的是同一个编号记着的那一次，后面的才是最新的样子。
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const output = turns[index].outputs.find((item) => item.outputId === outputId)
    if (output) return { turn: turns[index], output }
  }
  return undefined
}

const tileWidth = 200

export function toCanvasAssets(assets: readonly CanvasAssetSummary[], openId: string | undefined, picture: PictureUrl, now: Date): CanvasAsset[] {
  return assets.map(({ assetId, kind, title, modelName, width, height, createdAt }) => ({
    id: assetId, kind, title, detail: [modelName, `${width} × ${height}`, describeDay(createdAt, now)].filter(Boolean).join('，'),
    url: (assetId === openId ? picture(assetId, 'preview') : undefined) ?? picture(assetId) ?? blankPicture,
    tileHeight: Math.round(Math.min(360, Math.max(110, tileWidth * height / width))),
  }))
}

export function toCanvasTemplates(templates: readonly CanvasTemplateSummary[], picture: PictureUrl, now: Date): {
  readonly featured?: { readonly id: string; readonly title: string; readonly description: readonly string[] }
  readonly mine: CanvasTemplate[]
} {
  const official = templates.find(({ origin }) => origin === 'official')
  return {
    ...(official ? { featured: { id: official.templateId, title: official.title, description: official.description ? official.description.split('\n') : [] } } : {}),
    mine: templates.filter(({ origin }) => origin === 'mine')
      .map(({ templateId, title, coverAssetId, savedAt }) => ({ id: templateId, name: title, thumbnailUrl: picture(coverAssetId), savedLabel: savedAt ? describeDay(savedAt, now) : '' })),
  }
}

export type CanvasSelections = Readonly<Record<GenerationTask, GenerationSelection>>

/** 第一次打开、或者能用的型号变了：原来选的还在就留着。默认一张，不替客户多花钱。 */
export function settleSelections(options: Readonly<Record<'image' | 'video', readonly GenerationProvider[]>>, current?: CanvasSelections): CanvasSelections {
  function settle(task: GenerationTask): GenerationSelection {
    const providers = task === 'video' ? options.video : options.image
    const first = providers.find(({ models }) => models.some(({ tasks }) => tasks.includes(task))) ?? providers[0]
    const start = current?.[task] ?? { providerId: '', modelIds: {}, ratio: task === 'video' ? '16:9' : '1:1', amount: task === 'video' ? 5 : 1 }
    return settleGeneration(providers, task, providers.some(({ id }) => id === start.providerId) ? start : { ...start, providerId: first?.id ?? '' })
  }
  return { image: settle('image'), edit: settle('edit'), mask: settle('mask'), video: settle('video') }
}

/** 点下去那一刻选的是什么。现在没有能做这件事的型号就回 null。 */
export function resolveChoice(providers: readonly GenerationProvider[], task: 'image' | 'edit' | 'mask', selection: GenerationSelection): (CanvasGenerationChoice & { readonly count: number }) | null {
  const provider = findProvider(providers, selection)
  const model = findModel(provider, selection, task)
  if (!model?.tasks.includes(task)) return null
  const { resolution } = selection
  return {
    modelId: model.id, count: selection.amount,
    ...(ratiosFor(task, provider) ? { ratio: selection.ratio } : {}),
    ...(resolution !== undefined && model.resolutions.includes(resolution) ? { resolution } : {}),
  }
}

/** 在本机改出来的一版（裁剪、抠图）。 */
export interface LocalVersion {
  readonly fromId: string
  readonly assetId: string
  readonly createdAt: string
}

/** 从一张图改出来的都算它的几个版本，改出来的再改也算。新的在前，原图在最后。 */
export function listVersions(rootId: string, turns: readonly CanvasTurn[], local: readonly LocalVersion[]): { readonly assetId: string; readonly createdAt?: string }[] {
  const made = [
    ...turns.flatMap(({ referenceAssetIds: [fromId], outputs, createdAt }) => outputs.flatMap(({ assetId }) => fromId !== undefined && assetId !== undefined ? [{ fromId, assetId, createdAt }] : [])),
    ...local,
  ].sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  const known = new Set([rootId])
  const versions: { readonly assetId: string; readonly createdAt?: string }[] = [{ assetId: rootId }]
  for (const { fromId, assetId, createdAt } of made) {
    if (!known.has(fromId) || known.has(assetId)) continue
    known.add(assetId)
    versions.unshift({ assetId, createdAt })
  }
  return versions
}

export function toImageVersions(versions: ReturnType<typeof listVersions>, currentId: string, picture: PictureUrl): ImageVersion[] {
  return versions.map(({ assetId, createdAt }) => ({
    id: assetId, url: picture(assetId) ?? blankPicture,
    label: assetId === currentId ? '当前' : createdAt === undefined ? '原图' : clockOf(new Date(createdAt)),
  }))
}

/** 这张图上还在做的、没成的。没成的只留最近一轮，早就过去的不再翻出来。 */
export function pendingEdits(turns: readonly CanvasTurn[], versions: ReturnType<typeof listVersions>): CanvasOutput[] {
  const known = new Set(versions.map(({ assetId }) => assetId))
  const related = turns.filter(({ referenceAssetIds: [source] }) => source !== undefined && known.has(source))
  return related.flatMap(({ outputs }, index) => outputs.filter(({ status }) => {
    if (status === 'done') return false
    return index === related.length - 1 || status === 'running' || status === 'queued' || status === 'unconfirmed' || status === 'unsaved'
  }))
}

export interface KitPictures {
  readonly productId?: string
  readonly styleId?: string
}

const kitItemIds: readonly CanvasKitItemId[] = ['main', 'poster', 'banner', 'detail']

/** 同一张商品图做过的几轮合在一起，每一种取最新的那张。 */
export function latestKitOutputs(turns: readonly CanvasTurn[], productId: string | undefined): Map<CanvasKitItemId, CanvasOutput> {
  const latest = new Map<CanvasKitItemId, CanvasOutput>()
  for (const { referenceAssetIds, outputs } of turns) {
    if (referenceAssetIds[0] !== productId) continue
    for (const output of outputs) if (output.kitItem) latest.set(output.kitItem, output)
  }
  return latest
}

export function toKitItems(outputs: ReadonlyMap<CanvasKitItemId, CanvasOutput>, picture: PictureUrl): KitItem[] {
  return kitItemIds.map((id) => {
    const output = outputs.get(id)
    return { id, ...(output ? { output: toGenerationOutput(output, picture, 'preview') } : {}) }
  })
}
