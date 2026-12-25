import fs from 'node:fs'
import path from 'node:path'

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

const KNOWN_MODEL_CONTEXTS: Readonly<Record<string, CodexhostModelContext>> = {
  'deepseek-chat': { contextWindow: 131_072, maxTokens: 8_192 },
  'deepseek-reasoner': { contextWindow: 131_072, maxTokens: 8_192 },
  'deepseek-v3': { contextWindow: 131_072, maxTokens: 8_192 },
  'deepseek-v3.2': { contextWindow: 131_072, maxTokens: 8_192 },
  'deepseek-r1': { contextWindow: 131_072, maxTokens: 8_192 },
  'deepseek-flash': { contextWindow: 1_048_576, maxTokens: 8_192 },
  'deepseek-v4-pro': { contextWindow: 1_048_576, maxTokens: 8_192 },
  'gpt-4.1': { contextWindow: 1_047_576, maxTokens: 32_768 },
  'gpt-4o': { contextWindow: 128_000, maxTokens: 16_384 },
}

const KNOWN_MODEL_PREFIXES: readonly (readonly [string, CodexhostModelContext])[] = [
  ['claude-sonnet-4', { contextWindow: 200_000 }],
  ['claude-opus-4', { contextWindow: 200_000 }],
  ['claude-haiku-4', { contextWindow: 200_000 }],
  ['claude-3-7-sonnet', { contextWindow: 200_000 }],
  ['claude-3-5-sonnet', { contextWindow: 200_000 }],
  ['claude-3-5-haiku', { contextWindow: 200_000 }],
  ['gpt-5', { contextWindow: 400_000 }],
  ['o3', { contextWindow: 200_000 }],
  ['o4', { contextWindow: 200_000 }],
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
    const normalized = normalizeCodexhostModelId(model)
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
