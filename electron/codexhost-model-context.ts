import fs from 'node:fs'
import path from 'node:path'
import { deepSeekCatalogId } from './codex-model-catalog'

export interface CodexhostModelContext {
  readonly contextWindow?: number
  readonly maxTokens?: number
}

export interface ResolveCodexhostModelContextOptions {
  readonly appRoot?: string
  readonly explicitContextWindow?: number
  readonly explicitMaxTokens?: number
}

const MIN_CONTEXT_WINDOW = 1
const MAX_CONTEXT_WINDOW = 10_000_000
const MIN_MAX_TOKENS = 1
const MAX_MAX_TOKENS = 1_000_000

const CATALOG_RELATIVE_PATHS = [
  path.join('bundled-catalog', 'deepseek-codex-models', 'models.json'),
  path.join('bundled-catalog', 'codex-models', 'models.json'),
] as const

// 官方价格与限制文档出处：https://api-docs.deepseek.com/quick_start/pricing/ （核对日期：2026-12-25）
// deepseek-flash 与 deepseek-v4-pro 均为上下文 1M（1,048,576）、最大输出 384K（393,216）。
// 查不到明确最大输出的型号保留缺省（不自己估小上限），不再传递 maxTokens。
const KNOWN_MODEL_CONTEXTS: Readonly<Record<string, CodexhostModelContext>> = {
  'deepseek-flash': { contextWindow: 1_048_576, maxTokens: 393_216 },
  'deepseek-v4-pro': { contextWindow: 1_048_576, maxTokens: 393_216 },
}

const KNOWN_MODEL_PREFIXES: readonly (readonly [string, CodexhostModelContext])[] = [
  ['claude-sonnet-4', { contextWindow: 200_000 }],
  ['claude-opus-4', { contextWindow: 200_000 }],
  ['claude-haiku-4', { contextWindow: 200_000 }],
  ['claude-3-7-sonnet', { contextWindow: 200_000 }],
  ['claude-3-5-sonnet', { contextWindow: 200_000 }],
  ['claude-3-5-haiku', { contextWindow: 200_000 }],
  ['gpt-5', { contextWindow: 400_000 }],
]

const catalogCache = new Map<string, ReadonlyMap<string, CodexhostModelContext>>()

function isValidPositiveInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

export function normalizeCodexhostModelId(rawModel: string): string {
  const trimmed = rawModel.trim()
  if (!trimmed) return ''
  const slashIndex = trimmed.lastIndexOf('/')
  const unwrapped = slashIndex >= 0 ? trimmed.slice(slashIndex + 1).trim() : trimmed
  return unwrapped.toLowerCase()
}

function readCatalogFile(filePath: string, target: Map<string, CodexhostModelContext>): void {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  const models = parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
    ? (parsed as { models: unknown[] }).models
    : []
  for (const item of models) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const slug = typeof record.slug === 'string' ? normalizeCodexhostModelId(record.slug) : ''
    if (!slug) continue
    const contextWindow = isValidPositiveInt(record.context_window, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW)
      ? record.context_window
      : undefined
    const maxTokens = isValidPositiveInt(record.max_output_tokens, MIN_MAX_TOKENS, MAX_MAX_TOKENS)
      ? record.max_output_tokens
      : KNOWN_MODEL_CONTEXTS[slug]?.maxTokens
    if (contextWindow !== undefined || maxTokens !== undefined) {
      if (!target.has(slug)) {
        target.set(slug, {
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        })
      }
    }
  }
}

export function loadBundledModelContexts(appRoot: string): ReadonlyMap<string, CodexhostModelContext> {
  const resolvedRoot = path.resolve(appRoot)
  const cached = catalogCache.get(resolvedRoot)
  if (cached) return cached

  const map = new Map<string, CodexhostModelContext>()
  for (const relativePath of CATALOG_RELATIVE_PATHS) {
    readCatalogFile(path.join(resolvedRoot, relativePath), map)
  }
  catalogCache.set(resolvedRoot, map)
  return map
}

export function clearBundledModelContextCache(): void {
  catalogCache.clear()
}

export function resolveCodexhostModelContext(
  model: string | undefined,
  options: ResolveCodexhostModelContextOptions = {},
): CodexhostModelContext {
  const explicitContextWindow = isValidPositiveInt(options.explicitContextWindow, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW)
    ? options.explicitContextWindow
    : undefined
  const explicitMaxTokens = isValidPositiveInt(options.explicitMaxTokens, MIN_MAX_TOKENS, MAX_MAX_TOKENS)
    ? options.explicitMaxTokens
    : undefined

  let inferred: CodexhostModelContext = {}
  if (typeof model === 'string' && model.trim()) {
    const normalized = deepSeekCatalogId(normalizeCodexhostModelId(model))
    if (normalized) {
      const appRoot = options.appRoot ?? path.resolve(__dirname, '..')
      const bundled = loadBundledModelContexts(appRoot)
      const fromCatalog = bundled.get(normalized)
      if (fromCatalog) {
        inferred = fromCatalog
      } else if (Object.hasOwn(KNOWN_MODEL_CONTEXTS, normalized)) {
        inferred = KNOWN_MODEL_CONTEXTS[normalized]
      } else {
        for (const [prefix, entry] of KNOWN_MODEL_PREFIXES) {
          if (normalized === prefix || normalized.startsWith(`${prefix}-`) || normalized.startsWith(`${prefix}.`)) {
            inferred = entry
            break
          }
        }
      }
    }
  }

  const contextWindow = explicitContextWindow ?? inferred.contextWindow
  const maxTokens = explicitMaxTokens ?? inferred.maxTokens
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  }
}
