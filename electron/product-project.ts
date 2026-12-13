// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).
import { isRecord } from './input-guards'
import { redactSecretPatterns } from './redaction-patterns'

// 商品项目只占自己的聊天记录目录中的一个原子索引。图留在作品库，不复制路径、文件名、链接或图片数据。
export const productPrefix = 'product:v1:'
export const productLimit = 16
export const versionLimit = 16
export const roles = ['main', 'detail', 'scene'] as const
export type Role = typeof roles[number]
export interface ShotVersion {
  assetId: string
  identity: number
  revision: number
  status: 'pending' | 'passed' | 'returned'
  checks: number
  reason: string
}
export interface Shot {
  brief: string
  frame: number
  versions: ShotVersion[]
  attempt: { requestId: string; revision: number; phase: 'submitted' | 'download' | 'expired' | 'stopped' | 'failed' } | null
}
export interface Product {
  id: string
  name: string
  facts: string
  keep: string
  avoid: string
  style: string
  reference: string
  /** 换款或换图不能用旧成图。补充事实或检查规则时允许逐张重新核对。 */
  identity: number
  revision: number
  role: Role
  size: string
  quality: 'low' | 'medium' | 'high' | 'auto'
  imageResolution: '1K' | '2K' | '4K'
  checkEdges: boolean
  shots: Record<Role, Shot>
}
export interface ProductBook {
  version: 1
  current: string
  items: Product[]
}

export function safeProductText(value: string): boolean {
  return !/[\u0000-\u0009\u000b-\u001f\u007f\\]|(?:^|[\s"‘“(（=：:])(?:~?\/|\.\.?\/)[^\s/]|(?:[a-z]+:\/\/|file:|blob:|data:\s*image|base64,)|[A-Za-z0-9+/_=-]{96,}/i.test(value)
    && redactSecretPatterns(value) === value
}
export function productAssetId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}
function uuid(value: unknown): boolean {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
}
function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  const names = keys.split(' ')
  check(isRecord(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)))
}
function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('商品项目记录格式无效，已保留原文件')
}
function text(value: unknown, limit: number): asserts value is string {
  check(typeof value === 'string' && value.length <= limit && safeProductText(value))
}
function integer(value: unknown, max: number, min = 1): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}
function checkShot(shot: unknown, identity: number, revision: number, required: number): void {
  fields(shot, 'brief frame versions attempt')
  text(shot.brief, 800)
  check(integer(shot.frame, 2, 0) && Array.isArray(shot.versions) && shot.versions.length <= versionLimit)
  if (shot.attempt !== null) {
    const attempt = shot.attempt
    fields(attempt, 'requestId revision phase')
    check(uuid(attempt.requestId) && integer(attempt.revision, revision)
      && ['submitted', 'download', 'expired', 'stopped', 'failed'].some(phase => phase === attempt.phase))
  }
  for (const version of shot.versions) {
    fields(version, 'assetId identity revision status checks reason')
    text(version.reason, 400)
    check(productAssetId(version.assetId) && integer(version.identity, identity) && integer(version.revision, revision)
      && integer(version.checks, 15, 0) && (version.status === 'pending'
        || (version.status === 'returned' && version.reason.trim())
        || (version.status === 'passed' && (version.revision !== revision || version.checks === required))))
  }
}
function checkProduct(item: unknown): asserts item is Product {
  fields(item, 'id name facts keep avoid style reference identity revision role size quality imageResolution checkEdges shots')
  check(uuid(item.id) && (item.reference === '' || productAssetId(item.reference)))
  check(integer(item.revision, Number.MAX_SAFE_INTEGER) && integer(item.identity, item.revision))
  text(item.name, 80)
  text(item.facts, 600)
  for (const field of [item.keep, item.avoid, item.style]) text(field, 400)
  check(roles.some(role => item.role === role) && typeof item.checkEdges === 'boolean'
    && typeof item.size === 'string' && /^(auto|\d{2,5}x\d{2,5})$/.test(item.size)
    && ['low', 'medium', 'high', 'auto'].some(q => item.quality === q)
    && ['1K', '2K', '4K'].some(r => item.imageResolution === r))
  fields(item.shots, 'main detail scene')
  for (const role of roles) checkShot(item.shots[role], item.identity, item.revision, item.checkEdges ? 15 : 7)
}
export function parseProductBook(raw: string | null): ProductBook {
  if (raw === null) return { version: 1, current: '', items: [] }
  check(raw.length <= 2_097_152 && new TextEncoder().encode(raw).length <= 2_097_152)
  const book: unknown = JSON.parse(raw)
  fields(book, 'version current items')
  check(book.version === 1 && Array.isArray(book.items) && book.items.length <= productLimit)
  const items: Product[] = []
  for (const item of book.items) {
    checkProduct(item)
    check(!items.some(previous => previous.id === item.id))
    items.push(item)
  }
  const current = book.current
  check(typeof current === 'string' && (items.length ? items.some(item => item.id === current) : current === ''))
  return { version: 1, current, items }
}
