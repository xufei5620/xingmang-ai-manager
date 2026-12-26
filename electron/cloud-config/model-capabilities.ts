import type { PackageSite } from '../package-site'
import { compareVersionsBy, parseUpdateVersion } from '../versions'
import { hasExactKeys, isAbsentOr, isArrayOf, isBoundedText, isIntegerBetween, isOneOf, isUnique, matches } from './shape'

// 05 第 3 节。协议族写死在源码里：配置只能从这几种里挑，不能让客户端学会一种新的发请求办法。
export const modelProtocolFamilies = ['chat-multimodal', 'openai-image', 'openai-chat-image', 'audio-speech', 'video-async'] as const
export type ModelProtocolFamily = typeof modelProtocolFamilies[number]

export const modelModalities = ['chat', 'image', 'video', 'audio'] as const
export type ModelModality = typeof modelModalities[number]

const packageSites = ['xm', 'api'] as const satisfies readonly PackageSite[]
const costTiers = ['low', 'medium', 'high', 'premium'] as const
const responseDeliveries = ['inline-bytes', 'temp-url', 'async-task'] as const
const pricingUnits = ['request', 'image', 'second', '1k_tokens', '1k_chars'] as const
const videoModes = ['text-to-video', 'image-to-video', 'first-last-frame', 'frames-extract'] as const

/** 一种协议族只做一类内容。配置里写岔了（拿画图的接口去做视频）的那条不要，免得发出去才知道不行。 */
const familyModality: Record<ModelProtocolFamily, ModelModality> = {
  'chat-multimodal': 'chat',
  'openai-image': 'image',
  'openai-chat-image': 'image',
  'audio-speech': 'audio',
  'video-async': 'video',
}

export interface ModelCapability {
  id: string
  displayName: string
  modality: ModelModality
  protocolFamily: ModelProtocolFamily
  sites: PackageSite[]
  minAppVersion: string
  costTier: typeof costTiers[number]
  pricingHint?: { unit: typeof pricingUnits[number]; estimatedRmbPerUnit: number }
  limits: {
    maxPromptChars: number
    maxInputImages?: number
    maxResolution?: string
    allowedAspectRatios?: string[]
    allowedDurationsSec?: number[]
    maxUploadBytes: number
  }
  features: {
    supportsReferenceOrder: boolean
    supportsImageEdit: boolean
    supportsFirstLastFrame: boolean
    supportsAudioOutput: boolean
    responseDelivery: typeof responseDeliveries[number]
    videoMode?: typeof videoModes[number]
  }
  deprecated?: boolean
  replacementId?: string
}

export interface LogicalCapability {
  modality: ModelModality
  preferredModels: string[]
}

export interface ModelCatalog {
  catalogVersion: string
  models: ModelCapability[]
  logicalCapabilities: ReadonlyMap<string, LogicalCapability>
  /** 签名没问题、但这一版客户端不能用的条数，只写进日志。 */
  skipped: number
}

const modelIdPattern = /^[A-Za-z0-9._:/-]{1,128}$/
export const logicalCapabilityIdPattern = /^xm\.[a-z0-9._-]{2,60}$/
export const aspectRatioPattern = /^[1-9]\d?:[1-9]\d?$/
export const catalogVersionPattern = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/

function isModelId(value: unknown): value is string {
  return matches(value, modelIdPattern)
}

export function isPackageSiteList(value: unknown): value is PackageSite[] {
  return isArrayOf(value, 1, 2, (item): item is PackageSite => isOneOf(item, packageSites)) && isUnique(value)
}

export function supportsAppVersion(minimum: string, appVersion: string): boolean {
  const compared = compareVersionsBy(parseUpdateVersion, appVersion, minimum)
  return compared !== null && compared >= 0
}

function isPricingHint(value: unknown): boolean {
  return hasExactKeys(value, ['unit', 'estimatedRmbPerUnit'])
    && isOneOf(value.unit, pricingUnits)
    && typeof value.estimatedRmbPerUnit === 'number' && value.estimatedRmbPerUnit >= 0 && value.estimatedRmbPerUnit <= 10_000
}

function isLimits(value: unknown): boolean {
  return hasExactKeys(value, ['maxPromptChars', 'maxUploadBytes'], ['maxInputImages', 'maxResolution', 'allowedAspectRatios', 'allowedDurationsSec'])
    && isIntegerBetween(value.maxPromptChars, 1, 100_000)
    && isIntegerBetween(value.maxUploadBytes, 1024, 125_829_120)
    && isAbsentOr(value.maxInputImages, (item) => isIntegerBetween(item, 0, 12))
    && isAbsentOr(value.maxResolution, (item) => matches(item, /^(?:[1-9]\d{0,3}x[1-9]\d{0,3}|1K|2K|4K)$/))
    && isAbsentOr(value.allowedAspectRatios, (item) => isArrayOf(item, 0, 16, (ratio): ratio is string => matches(ratio, aspectRatioPattern)))
    && isAbsentOr(value.allowedDurationsSec, (item) => isArrayOf(item, 0, 16, (seconds): seconds is number => isIntegerBetween(seconds, 1, 60)))
}

function isFeatures(value: unknown): boolean {
  const flags = ['supportsReferenceOrder', 'supportsImageEdit', 'supportsFirstLastFrame', 'supportsAudioOutput'] as const
  return hasExactKeys(value, [...flags, 'responseDelivery'], ['videoMode'])
    && flags.every((flag) => typeof value[flag] === 'boolean')
    && isOneOf(value.responseDelivery, responseDeliveries)
    && isAbsentOr(value.videoMode, (item) => isOneOf(item, videoModes))
}

export function isModelCapability(value: unknown): value is ModelCapability {
  return hasExactKeys(
    value,
    ['id', 'displayName', 'modality', 'protocolFamily', 'sites', 'minAppVersion', 'costTier', 'limits', 'features'],
    ['pricingHint', 'deprecated', 'replacementId'],
  )
    && isModelId(value.id)
    && isBoundedText(value.displayName, 1, 96)
    && isOneOf(value.protocolFamily, modelProtocolFamilies)
    && value.modality === familyModality[value.protocolFamily]
    && isPackageSiteList(value.sites)
    && matches(value.minAppVersion, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    && isOneOf(value.costTier, costTiers)
    && isLimits(value.limits)
    && isFeatures(value.features)
    && isAbsentOr(value.pricingHint, isPricingHint)
    && isAbsentOr(value.deprecated, (item) => typeof item === 'boolean')
    && isAbsentOr(value.replacementId, isModelId)
}

function readLogicalCapability(value: unknown, site: PackageSite): LogicalCapability | null {
  if (!hasExactKeys(value, ['modality', 'preferredModelsBySite']) || !isOneOf(value.modality, modelModalities)) return null
  const bySite = value.preferredModelsBySite
  if (!hasExactKeys(bySite, [], packageSites)) return null
  if (!packageSites.every((id) => isAbsentOr(bySite[id], (item) => isArrayOf(item, 1, 8, isModelId)))) return null
  const preferred = bySite[site]
  return Array.isArray(preferred) ? { modality: value.modality, preferredModels: [...preferred] } : null
}

/**
 * 从已经验过签名的内容里读出这个站、这一版客户端能用的部分。大结构不对返回 null（整份不要）；单条不对只跳过那一条，
 * 免得以后加了新东西，老客户端整张表都用不了。
 */
export function readModelCatalog(payload: unknown, options: { site: PackageSite; appVersion: string }): ModelCatalog | null {
  if (!hasExactKeys(payload, ['catalogVersion', 'models', 'logicalCapabilities'])) return null
  const { catalogVersion, models, logicalCapabilities } = payload
  if (!matches(catalogVersion, catalogVersionPattern) || !Array.isArray(models) || models.length > 256) return null
  if (typeof logicalCapabilities !== 'object' || logicalCapabilities === null || Array.isArray(logicalCapabilities)) return null
  const bindings = Object.entries(logicalCapabilities)
  if (bindings.length > 128) return null

  const usable = new Map<string, ModelCapability>()
  let skipped = 0
  for (const entry of models) {
    // 同一个编号写了两条时只认前面那条：后面那条参数不同的话，界面显示的和发出去的会对不上。
    if (!isModelCapability(entry) || usable.has(entry.id) || !supportsAppVersion(entry.minAppVersion, options.appVersion)) skipped += 1
    else if (entry.sites.includes(options.site)) usable.set(entry.id, entry)
  }
  const capabilities = new Map<string, LogicalCapability>()
  for (const [id, value] of bindings) {
    const capability = logicalCapabilityIdPattern.test(id) ? readLogicalCapability(value, options.site) : null
    if (capability) capabilities.set(id, capability)
    else skipped += 1
  }
  return { catalogVersion, models: [...usable.values()], logicalCapabilities: capabilities, skipped }
}

/** 这种活在本站用哪个模型：按配置给的先后挑第一个真的能用的，一个都没有返回 null。 */
export function resolveCapabilityModel(catalog: ModelCatalog, capabilityId: string): ModelCapability | null {
  const capability = catalog.logicalCapabilities.get(capabilityId)
  if (!capability) return null
  for (const id of capability.preferredModels) {
    const model = catalog.models.find((candidate) => candidate.id === id)
    if (model && model.modality === capability.modality) return model
  }
  return null
}
