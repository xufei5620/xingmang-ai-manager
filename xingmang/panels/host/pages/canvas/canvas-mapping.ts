import type {
  CanvasAssetImage, CanvasAssetSummary, CanvasBoardDocument, CanvasClassicProjectSummary, CanvasDomainService, CanvasGenerationChoice, CanvasGenerationOptions, CanvasKitItemId, CanvasOutput, CanvasProjectSummary, CanvasTemplateSummary, CanvasTurn, CanvasVideoSeconds,
} from '../../../../core/canvas-contract'
import type { UiResult } from '../../../../core/common'
import type { BoardDocument, BoardNode, PictureProblem, Point } from '../../../pages/canvas/board/board-model'
import type { BoardHistory, NodeResult } from '../../../pages/canvas/board/board-history'
import { findModel, findProvider, ratiosFor, settleGeneration } from '../../../pages/canvas/generation-options'
import { checkedPictureCharge } from '../../../pages/canvas/picture-receipt'
import type {
  CanvasAsset, CanvasEntry, CanvasTemplate, ClassicBoard, EarlierKitAttempt, GenerationOutput, GenerationProvider, GenerationSelection, GenerationTask, GenerationTurn, ImageVersion, KitItem, VideoTurn,
} from '../../../pages/canvas/types'
import type { UiDomainApi } from '../../bridge'
import type { BoardSnapshot } from './board-session'

/** 主进程的数据和画面要的样子之间来回换。全是纯函数，不碰接口。 */

export type CanvasApi = UiDomainApi<CanvasDomainService>
export type PictureUrl = (assetId: string | undefined, size?: 'thumbnail' | 'preview') => string | undefined
/** 视频在哪放、多长，跟封面一起取回来。不是视频、还没取回来时没有。 */
export type ClipOf = (assetId: string | undefined) => CanvasAssetImage['video']

/** 图还没取回来的时候先垫一张透明的，不出现破图标。 */
export const blankPicture = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA='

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

export function describeDuration(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/** `covers` 是前几个要配封面。没存上的排最前面：盘上没有它，或者盘上是旧的，要一眼看见。 */
export function toCanvasEntries(projects: readonly CanvasProjectSummary[], picture: PictureUrl, now: Date, covers = projects.length, unsaved: readonly BoardSnapshot[] = []): CanvasEntry[] {
  const late = new Set(unsaved.map(({ projectId }) => projectId))
  return [
    ...unsaved.map(({ key, projectId, name }): CanvasEntry => {
      const cover = picture(projects.find((project) => project.projectId === projectId)?.coverAssetId)
      return { id: projectId ?? key, name, editedLabel: '还没存上', thumbnailUrl: cover, coverUrl: cover, unsaved: true }
    }),
    ...projects.filter(({ projectId }) => !late.has(projectId)).map(({ projectId, name, updatedAt, coverAssetId, problem }, index) => {
      const cover = index < covers ? picture(coverAssetId) : undefined
      return { id: projectId, name, editedLabel: describeDay(updatedAt, now), thumbnailUrl: cover, coverUrl: cover, problem }
    }),
  ]
}

/** 主进程收的画布名字最多这么长。 */
const maximumNameLength = 60

/** 同一个画布变成两张时，手上那张叫这个，一眼分得出哪张是刚才画的。 */
export function nameApart(name: string, taken: readonly string[]): string {
  const base = name.replace(/（刚才画的(?: \d+)?）$/, '')
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? '（刚才画的）' : `（刚才画的 ${index}）`
    const candidate = `${[...base].slice(0, maximumNameLength - suffix.length).join('').trimEnd()}${suffix}`
    if (!taken.includes(candidate)) return candidate
  }
}

/** 旧版画布里还没抄过来的。抄过的那份删掉以后会再列出来。 */
export function toClassicBoards(classic: readonly CanvasClassicProjectSummary[], now: Date): ClassicBoard[] {
  return classic.filter(({ importedProjectId }) => importedProjectId === undefined)
    .map(({ classicId, name, updatedAt, nodeCount }) => ({ id: classicId, name, nodeCount, editedLabel: describeDay(updatedAt, now) }))
}

/** 盘上有另一份时，要先存上才能做的事。跟标题旁边那句话对得上。 */
export function saveApartFirst(next: string): string {
  return `文件夹里有另一份，先点标题旁边的“点此另存这份”，${next}。`
}

/** 盘上存的就是交出去的那一份，字段顺序也一样，写成字比最省事。 */
export function isSameDocument(left: CanvasBoardDocument, right: CanvasBoardDocument | undefined): boolean {
  return left === right || (right !== undefined && JSON.stringify(left) === JSON.stringify(right))
}

export function toBoardDocument({ nodes, edges }: CanvasBoardDocument): BoardDocument {
  return { nodes: nodes.map((node) => ({ ...node, ...(node.state === 'running' ? { awaitingTurn: true as const } : {}) })), edges: edges.map((edge) => ({ ...edge })) }
}

/**
 * 给画布上的每一格配上图。没变的格子、没变的整张画布都交回原来那一份，
 * 五百张图一张张取回来时，画板不会跟着把五百格重画五百遍。
 */
export function createBoardPainter(picture: PictureUrl, clip: ClipOf, problemOf: (assetId: string) => PictureProblem | undefined): (history: BoardHistory) => BoardHistory {
  const painted = new WeakMap<BoardNode, BoardNode>()
  let last: { readonly source: BoardHistory; readonly result: BoardHistory } | undefined
  function paint(node: BoardNode): BoardNode {
    if (node.assetId === undefined || (node.kind !== 'image' && node.kind !== 'video')) return node
    const previewUrl = picture(node.assetId)
    const pictureProblem = previewUrl === undefined ? problemOf(node.assetId) : undefined
    const mediaUrl = node.kind === 'video' ? clip(node.assetId)?.mediaUrl : undefined
    const known = painted.get(node)
    if (known && known.previewUrl === previewUrl && known.pictureProblem === pictureProblem && known.mediaUrl === mediaUrl) return known
    const next = { ...node, previewUrl, pictureProblem, ...(mediaUrl ? { mediaUrl } : {}) }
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
export function toNodeResult({ status, assetId, charge, cancelled, customerMessage }: CanvasOutput): NodeResult {
  switch (status) {
    case 'done': return { state: undefined, charge: undefined, unsaved: undefined, operationId: undefined, assetId }
    case 'queued': case 'running': return { state: status, charge: undefined, unsaved: undefined }
    case 'unconfirmed': return { state: 'unconfirmed', charge: undefined, unsaved: undefined, failureMessage: charge === 'unknown' ? customerMessage : undefined }
    // 画布文件里照旧写没查清：老版本认得，重新打开时再从生成记录里补回来。
    case 'unsaved': return { state: 'unconfirmed', charge: undefined, unsaved: true }
    case 'rejected': return { state: 'rejected', charge: charge ?? 'unknown', unsaved: undefined }
    default: return { state: cancelled && charge === 'not-charged' ? 'cancelled' : 'failed', charge: charge ?? 'unknown', failureMessage: customerMessage, unsaved: undefined }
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
    case 'failed': case 'rejected':
      if (output.kitItem && output.cancelled && charge === 'not-charged') return { id, status: 'cancelled' }
      return { id, status, charge, message: shortMessage(customerMessage) }
    case 'insufficient-balance': return { id, status, charge }
    case 'unconfirmed': case 'unsaved': {
      // 仅在主进程明确说扣费未查清时显示查账提示，缺省的 charge 不代表已经查过。
      const pendingCharge = status === 'unconfirmed' && output.charge === 'unknown'
      return (assetId || pendingCharge) && customerMessage ? { id, status, message: customerMessage } : { id, status }
    }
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

export function toVideoTurns(turns: readonly CanvasTurn[], picture: PictureUrl, clip: ClipOf): VideoTurn[] {
  return turns.flatMap(({ turnId, prompt, modelName, video, outputs: [output] }) => {
    if (!video || !output) return []
    const { seconds, firstFrameAssetId, lastFrameAssetId } = video
    const made = output.status === 'done' ? clip(output.assetId) : undefined
    return [{
      id: turnId, prompt, detail: `${modelName}，${seconds} 秒`,
      ...(output.status === 'done' ? { posterUrl: picture(output.assetId) ?? blankPicture } : {}), videoUrl: made?.mediaUrl, durationLabel: describeDuration(made?.durationSeconds ?? seconds),
      ...(firstFrameAssetId ? { firstFrameUrl: picture(firstFrameAssetId) ?? blankPicture } : {}), ...(lastFrameAssetId ? { lastFrameUrl: picture(lastFrameAssetId) ?? blankPicture } : {}),
      output: toGenerationOutput(output, picture),
    }]
  })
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

export function toCanvasAssets(assets: readonly CanvasAssetSummary[], openId: string | undefined, picture: PictureUrl, clip: ClipOf, now: Date): CanvasAsset[] {
  return assets.map(({ assetId, kind, title, modelName, width, height, createdAt, durationSeconds }) => ({
    id: assetId, kind, title, detail: [modelName, width > 1 ? `${width} × ${height}` : '', describeDay(createdAt, now)].filter(Boolean).join('，'),
    // 列表只给临近视口的格子取缩略图。这里仅准备点开的大图，避免长列表反复挤掉缓存。
    url: assetId === openId ? (kind === 'image' ? picture(assetId, 'preview') : undefined) ?? picture(assetId) ?? blankPicture : blankPicture,
    ...(kind === 'video' ? { mediaUrl: assetId === openId ? clip(assetId)?.mediaUrl : undefined, ...(durationSeconds ? { durationLabel: describeDuration(durationSeconds) } : {}) } : {}),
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
export function settleSelections(options: CanvasGenerationOptions, current?: CanvasSelections): CanvasSelections {
  function settle(task: GenerationTask): GenerationSelection {
    const providers = task === 'video' ? options.video : options.image
    const start: GenerationSelection = current?.[task] ?? { providerId: '', modelIds: {}, ratio: task === 'video' ? '16:9' : '1:1', amount: task === 'video' ? 5 : 1 }
    if (!providers.length) return start
    const provider = findProvider(providers, start)
    const incomplete = task === 'video' ? options.videoGroupsIncomplete : options.imageGroupsIncomplete
    // 重读和点张数、比例都经过这里。缺组时，没列出来不代表客户选的型号已经下架。
    if (incomplete && start.providerId && !findModel(provider, start, task)?.tasks.includes(task)) return start
    if (provider) return settleGeneration(providers, task, start)
    const first = providers.find(({ models }) => models.some(({ tasks }) => tasks.includes(task))) ?? providers[0]
    return settleGeneration(providers, task, { ...start, providerId: first.id })
  }
  return { image: settle('image'), edit: settle('edit'), mask: settle('mask'), video: settle('video') }
}

/** 点下去那一刻选的是什么。现在没有能做这件事的型号就回 null。 */
export function resolveChoice(providers: readonly GenerationProvider[], task: GenerationTask, selection: GenerationSelection): (CanvasGenerationChoice & { readonly count: number }) | null {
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

const videoRatios = ['16:9', '9:16', '1:1'] as const
const videoSeconds: readonly CanvasVideoSeconds[] = [5, 10, 15]

/** 视频的比例和秒数只有固定几档。选的不在里面就回 null，不替客户换一档去花钱。 */
export function resolveVideoShape(ratio: string | undefined, amount: number): { readonly ratio: typeof videoRatios[number]; readonly seconds: CanvasVideoSeconds } | null {
  const shape = videoRatios.find((value) => value === ratio)
  const seconds = videoSeconds.find((value) => value === amount)
  return shape && seconds ? { ratio: shape, seconds } : null
}

export interface PictureSize {
  readonly width: number
  readonly height: number
}

/** 在本机改出来的一版。 */
export interface LocalVersion extends PictureSize {
  readonly fromId: string
  readonly assetId: string
  readonly createdAt: string
  readonly tool: 'crop' | 'cutout'
}

/** 从一张图改出来的都算它的几个版本，改出来的再改也算。新的在前，原图在最后。 */
export function listVersions(rootId: string, turns: readonly CanvasTurn[], local: readonly Pick<LocalVersion, 'fromId' | 'assetId' | 'createdAt'>[]): { readonly assetId: string; readonly createdAt?: string }[] {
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

export function toKitItems(turns: readonly CanvasTurn[], productId: string | undefined, picture: PictureUrl): KitItem[] {
  const latest = latestKitOutputs(turns, productId)
  const made = turns.filter(({ referenceAssetIds }) => referenceAssetIds[0] === productId).flatMap(({ outputs }) => outputs)
  return kitItemIds.map((id) => {
    const output = latest.get(id)
    const earlierAttempts: EarlierKitAttempt[] = []
    for (const [index, item] of made.filter((item) => item.kitItem === id).entries()) {
      if (item === output) continue
      const { status } = item
      const attempt = { id: item.outputId, attempt: index + 1, message: item.customerMessage }
      const charge = checkedPictureCharge(item)
      if (charge) earlierAttempts.push({ ...attempt, status: 'failed', charge })
      else if (status === 'unconfirmed' || status === 'unsaved') earlierAttempts.push({ ...attempt, status })
    }
    const earlierIds = earlierAttempts.filter(({ status }) => status !== 'failed').map(({ id }) => id)
    return {
      id, ...(output ? { output: toGenerationOutput(output, picture, 'preview') } : {}),
      ...(earlierIds.length ? { earlierIds } : {}),
      ...(earlierAttempts.length ? { earlierAttempts } : {}),
    }
  })
}
