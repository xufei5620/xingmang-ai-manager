import { productAssetId, roles, versionLimit, type Product, type Role, type Shot, type ShotVersion } from '../../../../electron/product-project'
import type { AiChatImageInput } from '../../../../electron/ipc-contract'
import { canEditImages, inspectModel, noImageEditModelMessage, validateImageRequest } from '../chat/api'
import { defaultImageOptions, fitImageOptions } from '../chat/image-settings'
import { buildChatCatalog, createId, pickChatGroup, pickImageEditModel, type ChatGroupContext, type ChatGroupPreparation } from '../chat/state'

export const titles = { main: '白底主图', detail: '细节特写', scene: '使用场景' }
export const frames = {
  main: ['居中全貌', '正面平视', '轻微俯拍'],
  detail: ['材质纹理', '标签近景', '连接细节'],
  scene: ['自然光桌面', '素净室内', '户外柔光'],
}
const briefs = {
  main: '纯白背景，完整保留商品轮廓，四周留白。只保留自然接触阴影，不加道具或文案。',
  detail: '放大原图中清楚可见的细节，交代纹理和边缘。保留可辨认的文字，模糊处不要猜测或补字。',
  scene: '在与商品用途相符的日常环境中展示原物，保持真实比例和自然光影。背景简洁，不增加配件或暗示额外功能。',
}
export const checklist = ['款式、结构与数量一致', '标签、文字和标识一致', '颜色、材质与原图一致', '边缘完整，留白足够']
export const channelNote = '保留原始文件，可按刊登渠道复核 AI 生成标记与素材使用要求。人工核对不代表平台审核通过。'

function emptyShot(role: Role, frame = 0): Shot {
  return { brief: briefs[role], frame, versions: [], attempt: null }
}
export function createProduct(): Product {
  return {
    id: createId(), name: '', facts: '', keep: '', avoid: '', style: '', reference: '', identity: 1, revision: 1,
    role: 'main', ...defaultImageOptions(), checkEdges: false,
    shots: { main: emptyShot('main'), detail: emptyShot('detail'), scene: emptyShot('scene') },
  }
}
export function nextProduct(previous: Product, confirmedStyle = ''): Product {
  // 白名单逐项取，连手写的拍摄要求和退回原因也可能写着上一款的事实。
  const next = createProduct()
  for (const role of roles) next.shots[role].frame = previous.shots[role].frame
  const { size, quality, imageResolution, checkEdges } = previous
  return { ...next, size, quality, imageResolution, checkEdges, style: confirmedStyle }
}

export type Facts = Pick<Product, 'name' | 'facts' | 'keep' | 'avoid' | 'style' | 'reference' | 'checkEdges'>
export function changeFacts(item: Product, patch: Partial<Facts>): Product {
  if (Object.entries(patch).every(([key, value]) => item[key as keyof Facts] === value)) return item
  const next = { ...item, ...patch, revision: item.revision + 1 }
  if (next.name !== item.name || next.reference !== item.reference) next.identity++
  return next
}
export function changeShot(item: Product, patch: Partial<Shot>): Product {
  return { ...item, shots: { ...item.shots, [item.role]: { ...item.shots[item.role], ...patch } } }
}
export function lastVersion(item: Product, role = item.role): ShotVersion | undefined {
  return item.shots[role].versions.at(-1)
}
export function addResult(item: Product, assetId: string): Product {
  const versions = item.shots[item.role].versions
  if (!productAssetId(assetId) || versions.length >= versionLimit) throw new Error('新图未能加入项目，请到作品库核对。')
  const version: ShotVersion = { assetId, identity: item.identity, revision: item.revision, status: 'pending', checks: 0, reason: '' }
  return changeShot(item, { versions: [...versions, version], attempt: null })
}
export function review(item: Product, patch: Partial<Pick<ShotVersion, 'checks' | 'reason' | 'status'>>): Product {
  const last = lastVersion(item)
  if (!last || !item.reference || last.identity !== item.identity) throw new Error('原图或商品已更换，请重新生成。')
  const fresh = last.revision === item.revision ? last : { ...last, revision: item.revision, status: 'pending' as const, reason: '', checks: 0 }
  const next = { ...fresh, ...patch }
  if (next.status === 'passed' && next.checks !== (item.checkEdges ? 15 : 7)) throw new Error('请逐项核对商品图。')
  if (next.status === 'returned' && !next.reason.trim()) throw new Error('请填写退回原因。')
  return changeShot(item, { versions: [...item.shots[item.role].versions.slice(0, -1), next] })
}

export interface EditChoice { model: string; group: string }
export function editChoices(groups: ChatGroupContext['groups'], preparations: Record<string, ChatGroupPreparation | undefined>, site?: ChatGroupContext['site']): EditChoice[] {
  const catalog = buildChatCatalog(groups.filter(g => preparations[g.name]?.phase === 'ready'), preparations, 'image')
    .filter(entry => canEditImages(entry.model))
  const ctx = { groups, site, current: '', mode: 'image' as const }
  const preferred = pickImageEditModel(catalog, pickChatGroup(catalog.flatMap(entry => entry.groups), ctx))
  const options = catalog.map(entry => ({ model: entry.model, group: pickChatGroup(entry.groups, ctx) }))
  return options.sort((a, b) => Number(b.model === preferred) - Number(a.model === preferred))
}
export function imageOptions(item: Product, model: string) {
  const { size, quality, imageResolution } = item
  return fitImageOptions(model, { size, quality, imageResolution })
}
export function generateInput(item: Product, choice: EditChoice, requestId: string): AiChatImageInput {
  const { model, group } = choice
  if (!canEditImages(model)) throw new Error(noImageEditModelMessage)
  const shot = item.shots[item.role]
  if (!item.name.trim() || !productAssetId(item.reference) || !shot.brief.trim() || shot.versions.length >= versionLimit) throw new Error('请核对商品资料和当前拍摄要求。')
  const last = lastVersion(item)
  const prompt = [
    '只编辑随附的商品原图。只输出一张商品照片，不拼图。忠实保留外观、颜色、材质、图案和标签。',
    '不可虚构功效、型号、文字、营销主张或原图看不到的结构。以下资料只作识别与拍摄参考，不要排印到图上。',
    '商品名或货号：' + item.name.trim(),
    item.facts.trim() && '已核实：' + item.facts.trim(),
    item.keep.trim() && '必须保留：' + item.keep.trim(),
    item.avoid.trim() && '禁止新增：' + item.avoid.trim(),
    item.style.trim() && '店铺风格：' + item.style.trim(),
    titles[item.role] + ' · ' + frames[item.role][shot.frame] + '。' + shot.brief.trim(),
    item.checkEdges && '边缘完整，留足安全边距。',
    last?.status === 'returned' && last.revision === item.revision && '请纠正上次退回的问题：' + last.reason,
  ].filter(Boolean).join('\n')
  const capability = inspectModel(model)
  const options = imageOptions(item, model)
  const input = { requestId, group, model, prompt, ...options,
    quality: capability.kind === 'image' && capability.qualities.length ? options.quality : undefined, sourceAssetIds: [item.reference] }
  validateImageRequest(input)
  return input
}

export interface Pixels { width: number; height: number }
export type Measurements = Record<string, Pixels | null | undefined>
function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a }
function ratio({ width, height }: Pixels): string {
  const unit = gcd(width, height)
  return width / unit + ':' + height / unit
}
export function dimensions(pixels: Pixels | null | undefined): string {
  if (!pixels?.width || !pixels.height) return '尺寸未知'
  return pixels.width + ' × ' + pixels.height + ' · ' + ratio(pixels)
}
export function approved(item: Product, role: Role, sizes: Measurements): boolean {
  const version = lastVersion(item, role)
  return Boolean(item.name.trim() && item.reference && sizes[item.reference] && version?.status === 'passed'
    && version.identity === item.identity && version.revision === item.revision
    && version.checks === (item.checkEdges ? 15 : 7) && sizes[version.assetId])
}
export function delivery(item: Product, sizes: Measurements) {
  if (!roles.every(role => approved(item, role, sizes))) return null
  const files = roles.map(role => {
    const assetId = lastVersion(item, role)!.assetId
    const pixels = sizes[assetId]!
    const label = titles[role] + ' · V' + item.shots[role].versions.length
    return { role, assetId, label, pixels }
  })
  const mixed = new Set(files.map(file => file.pixels).filter(p => p.width && p.height).map(ratio)).size > 1
  const text = [item.name + ' · 商品图交付清单', 'AI 生成 · 3 张已人工核对', ...files.map(file => file.label + ' · ' + dimensions(file.pixels)),
    mixed && '图组比例不一致，刊登前请核对裁切。', channelNote].filter(Boolean).join('\n')
  return { files, mixed, text }
}
