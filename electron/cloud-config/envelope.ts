import { createHash } from 'node:crypto'
import { isRecord } from '../input-guards'
import { verifyPublisherSignature } from '../update-package-signature'
import { hasExactKeys } from './shape'

// 画布用的两份云端配置（docs/1.0/05-cloud-configs-schema.md 第 2 节）：哪些模型能用、有哪些画布模板。
//
// Same reason to sign as acceleration-online-nodes.ts: these files sit in the
// update bucket, and whoever holds the bucket's upload credential must not be
// able to change what the canvas offers. The publisher's Ed25519 key never
// touches the bucket. Each kind signs its own header line, so a signature made
// for one kind (or for an update entry, or for a node list) never verifies as
// the other.

export const cloudConfigKinds = ['model-capabilities', 'canvas-templates'] as const
export type CloudConfigKind = typeof cloudConfigKinds[number]

const kindRules: Record<CloudConfigKind, { format: string; maximumBytes: number }> = {
  'model-capabilities': { format: 'xingmang-model-capabilities/v1', maximumBytes: 512 * 1024 },
  'canvas-templates': { format: 'xingmang-canvas-templates/v1', maximumBytes: 1024 * 1024 },
}

export function cloudConfigFileName(kind: CloudConfigKind): string {
  return `${kind}.json`
}

export function cloudConfigFormat(kind: CloudConfigKind): string {
  return kindRules[kind].format
}

export function cloudConfigMaximumBytes(kind: CloudConfigKind): number {
  return kindRules[kind].maximumBytes
}

export interface CloudConfigEnvelope {
  issuedAt: string
  /** null：发布者撤回了云端这份，用安装包自带的。 */
  payload: Record<string, unknown> | null
}

/**
 * malformed：不是这种文件，或者太大；unsigned：没签名；signature：签名不对；schema：签名对，但内容的
 * 大结构这一版客户端不认；older：不比正在用的新。
 */
export type CloudConfigRejection = 'malformed' | 'unsigned' | 'signature' | 'schema' | 'older'

export type CloudConfigVerdict =
  | { ok: true; envelope: CloudConfigEnvelope }
  | { ok: false; reason: Exclude<CloudConfigRejection, 'older'> }

const maximumDepth = 32

/**
 * 键按字典序排、没有空白的 JSON。签的是内容不是排版：同一份内容重新排版以后签名照样对，改一个字就不对。
 * 嵌得太深返回 null，免得一份几十万层的文件把调用栈撑爆。
 */
export function canonicalJson(value: unknown, depth = 0): string | null {
  if (depth > maximumDepth) return null
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJson(item, depth + 1))
    return items.includes(null) ? null : `[${items.join(',')}]`
  }
  if (!isRecord(value)) return null
  const members: string[] = []
  for (const key of Object.keys(value).sort()) {
    const member = canonicalJson(value[key], depth + 1)
    if (member === null) return null
    members.push(`${JSON.stringify(key)}:${member}`)
  }
  return `{${members.join(',')}}`
}

export function buildCloudConfigSignedText(kind: CloudConfigKind, issuedAt: string, payloadSha256: string | null): string | null {
  if (readStrictUtcTime(issuedAt) === null) return null
  if (payloadSha256 !== null && !/^[a-f\d]{64}$/.test(payloadSha256)) return null
  return `${kindRules[kind].format}\nissuedAt=${issuedAt}\npayloadSha256=${payloadSha256 ?? 'none'}\n`
}

/** 同一时刻只认 toISOString 那一种写法。不拦「写在未来」的：只有发布者签得出来，拦了时钟慢的电脑就永远用不上。 */
export function readStrictUtcTime(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null
  const at = Date.parse(value)
  return Number.isFinite(at) && new Date(at).toISOString() === value ? value : null
}

/** 校验外封和签名。永不抛错：哪里不对都返回拒绝的原因。 */
export function parseSignedCloudConfig(
  kind: CloudConfigKind,
  text: string,
  options: { publicKeys?: readonly string[] } = {},
): CloudConfigVerdict {
  const rules = kindRules[kind]
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > rules.maximumBytes) return { ok: false, reason: 'malformed' }
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^\ufeff/, ''))
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (!isRecord(value) || value.format !== rules.format || value.schemaVersion !== 1) return { ok: false, reason: 'malformed' }
  if (value.signature === undefined || value.signature === null || value.signature === '') return { ok: false, reason: 'unsigned' }
  if (!hasExactKeys(value, ['format', 'schemaVersion', 'issuedAt', 'signature', 'payload'])) return { ok: false, reason: 'malformed' }
  const issuedAt = readStrictUtcTime(value.issuedAt)
  const payload = value.payload
  if (issuedAt === null || (payload !== null && !isRecord(payload))) return { ok: false, reason: 'malformed' }
  const canonical = payload === null ? null : canonicalJson(payload)
  if (payload !== null && canonical === null) return { ok: false, reason: 'malformed' }
  const digest = canonical === null ? null : createHash('sha256').update(canonical, 'utf8').digest('hex')
  const signedText = buildCloudConfigSignedText(kind, issuedAt, digest)
  if (signedText === null || !verifyPublisherSignature(signedText, value.signature, options.publicKeys)) return { ok: false, reason: 'signature' }
  return { ok: true, envelope: { issuedAt, payload } }
}
