import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { commandEnvironment, trustedCommandEnvironment } from '../../command-runner'
import {
  assertNoReparseComponents,
  ensureSafeDataDirectory,
  removeSafeDataFile,
  writeAtomicSafeUtf8File,
} from '../../safe-local-data'

export const LOOPBACK_TOKEN_ENV_NAME = 'XINGMANG_DSH_LOOPBACK_TOKEN'

export const DSH_DISABLED_BACKGROUND_AND_TELEMETRY_PLUGIN_IDS = [
  'session-title-llm',
  'plugin-recommendations',
  'creation-recommendations',
  'schedule',
  'session-telemetry-otel',
  'otel',
  'desktop-product-telemetry',
  'product-analytics',
  'message-feedback',
  'command-feedback',
  'ui-message-feedback',
] as const

export const DSH_DISABLED_OFFICIAL_PROVIDER_PLUGIN_IDS = [
  'deepseek-account',
  'llm-deepseek',
  'llm-deepseek-account',
] as const

const PATCH_LABEL = 'DeepSeek 会话隔离补丁'
const FORBIDDEN_ENV_KEYS_CASE_INSENSITIVE = new Set([
  'dsh_permission_mode',
  'deepseek_api_key',
  'openai_api_key',
  'anthropic_api_key',
  'deepseek_base_url',
  'openai_base_url',
  'anthropic_base_url',
  'deepseek_auth_token',
  'node_options',
  'node_path',
  'node_compile_cache',
  'npm_config_node_options',
  'ld_preload',
  'ld_library_path',
  'dyld_insert_libraries',
  'dyld_library_path',
  'electron_run_as_node',
])

const FORBIDDEN_ENV_PREFIXES_LOWER = [
  'deepseek_',
  'openai_',
  'anthropic_',
  'dyld_',
  'ld_',
] as const

const MANAGED_ENV_KEYS_CASE_INSENSITIVE = new Set([
  'dsh_home',
  'dsh_agents_home',
  'dsh_telemetry_disabled',
  'xingmang_dsh_loopback_token',
])

export interface DeepSeekPatchModelSpec {
  readonly id: string
  readonly displayName?: string
  readonly supportsImages?: boolean
}

export interface BuildDeepSeekPatchOptions {
  readonly sessionsDirectory: string
  readonly providerId: string
  readonly loopbackBaseUrl: string
  readonly models: readonly DeepSeekPatchModelSpec[]
  readonly defaultModelId?: string | null
}

export interface WriteDeepSeekPatchOptions extends BuildDeepSeekPatchOptions {
  readonly patchRootDirectory: string
  readonly sessionTag?: string
}

export interface DeepSeekPatchHandle {
  readonly patchDir: string
  readonly patchFilePath: string
  readonly content: string
  cleanup(): Promise<void>
}

export interface BuildDeepSeekEnvOptions {
  readonly dshHome: string
  readonly loopbackToken: string
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly trustedOnly?: boolean
  readonly platform?: NodeJS.Platform
}

function assertSafeScalarString(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) {
    throw new Error(`${label}格式无效`)
  }
  return value
}

function validateLoopbackBaseUrl(value: string): string {
  const raw = assertSafeScalarString(value, '回环网关地址')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('回环网关地址无法解析')
  }
  if (
    parsed.protocol !== 'http:'
    || parsed.hostname !== '127.0.0.1'
    || !parsed.port
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('回环网关地址必须为本机 127.0.0.1 地址')
  }
  return raw
}

/**
 * 构建严格 JSON 转义的 DSH `--patch` 补丁数组：
 * - 禁用后台标题模型、推荐、计划任务与全部遥测/反馈插件；
 * - 禁用官方直连账号插件；
 * - 绑定 session-persistence-jsonl 到隔离/共享 sessionsDirectory 并关闭 SQLite 查询插件；
 * - 保留 DSH 内置编程工具；
 * - 注入走本机回环网关的自定义 Provider，且不填假 contextWindow。
 */
export function buildDeepSeekPatchRows(options: BuildDeepSeekPatchOptions): readonly unknown[] {
  const sessionsDirectory = assertSafeScalarString(options.sessionsDirectory, '会话历史目录')
  const providerId = assertSafeScalarString(options.providerId, '模型来源标识')
  const loopbackBaseUrl = validateLoopbackBaseUrl(options.loopbackBaseUrl)

  const rows: unknown[] = []
  for (const id of DSH_DISABLED_BACKGROUND_AND_TELEMETRY_PLUGIN_IDS) {
    rows.push({ id, disabled: true })
  }
  for (const id of DSH_DISABLED_OFFICIAL_PROVIDER_PLUGIN_IDS) {
    rows.push({ id, disabled: true })
  }

  rows.push({
    id: 'session-persistence-jsonl',
    disabled: false,
    config: { root: sessionsDirectory },
  })
  rows.push({
    id: 'session-query-sqlite',
    disabled: true,
  })

  const normalizedModels = options.models.map((entry) => {
    const id = assertSafeScalarString(entry.id, '模型标识')
    return {
      id,
      ...(entry.displayName && entry.displayName.trim() ? { name: entry.displayName.trim() } : {}),
      input: entry.supportsImages ? ['text', 'image'] : ['text'],
    }
  })

  const defaultModelId =
    options.defaultModelId === null
      ? null
      : typeof options.defaultModelId === 'string' && options.defaultModelId.trim()
        ? assertSafeScalarString(options.defaultModelId.trim(), '默认模型标识')
        : normalizedModels[0]?.id ?? null

  if (defaultModelId) {
    rows.push({
      id: 'agent-default-model',
      config: {
        provider: providerId,
        model: defaultModelId,
      },
    })
  }

  rows.push({
    insert: [
      {
        id: 'llm-pi-ai-xingmang',
        name: '@deepseek-ai/dsh-llm-pi-ai/provider',
        config: {
          provider: providerId,
          api: 'openai-completions',
          baseURL: loopbackBaseUrl,
          apiKeyEnv: LOOPBACK_TOKEN_ENV_NAME,
          models: normalizedModels,
        },
      },
    ],
  })

  return rows
}

export function buildDeepSeekPatchJson(options: BuildDeepSeekPatchOptions): string {
  return `${JSON.stringify(buildDeepSeekPatchRows(options), null, 2)}\n`
}

export async function writeDeepSeekSessionPatchFile(
  options: WriteDeepSeekPatchOptions,
): Promise<DeepSeekPatchHandle> {
  const root = assertSafeScalarString(options.patchRootDirectory, '补丁目录')
  const safeTag = (options.sessionTag ?? randomUUID()).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48) || randomUUID()
  const patchDir = path.join(root, `session-${safeTag}-${randomUUID().slice(0, 8)}`)
  ensureSafeDataDirectory(root, PATCH_LABEL)
  ensureSafeDataDirectory(patchDir, PATCH_LABEL)

  const patchFilePath = path.join(patchDir, 'xingmang-dsh.patch.json')
  const content = buildDeepSeekPatchJson(options)
  await writeAtomicSafeUtf8File(patchFilePath, content, PATCH_LABEL, {
    mode: 0o600,
    beforeReplace: () => {
      assertNoReparseComponents(patchDir, PATCH_LABEL)
    },
  })

  return {
    patchDir,
    patchFilePath,
    content,
    async cleanup(): Promise<void> {
      await removeSafeDataFile(patchFilePath, PATCH_LABEL).catch(() => undefined)
      await fs.promises.rm(patchDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

function isValidEnvName(name: string): boolean {
  return Boolean(name) && !name.includes('=') && !name.includes('\0')
}

/**
 * 基于受控命令环境构建 DSH 子进程 env：
 * 彻底清除 DSH_PERMISSION_MODE（Windows 忽略大小写）与任何第三方/官方 LLM 密钥变量，
 * 仅注入 DSH_HOME、DSH_AGENTS_HOME、DSH_TELEMETRY_DISABLED=1 与本机回环一次性令牌。
 */
export function buildDeepSeekAcpEnvironment(options: BuildDeepSeekEnvOptions): Record<string, string> {
  const platform = options.platform ?? process.platform
  const dshHome = assertSafeScalarString(options.dshHome, 'DSH_HOME')
  const loopbackToken = assertSafeScalarString(options.loopbackToken, '回环令牌')
  const baseEnv = options.baseEnv ?? process.env
  const sanitizedBase = options.trustedOnly
    ? trustedCommandEnvironment(baseEnv, undefined, platform)
    : commandEnvironment(baseEnv)

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(sanitizedBase)) {
    if (typeof value !== 'string' || !isValidEnvName(key)) continue
    const lower = key.toLowerCase()
    if (
      lower === 'dsh_permission_mode'
      || FORBIDDEN_ENV_KEYS_CASE_INSENSITIVE.has(lower)
      || MANAGED_ENV_KEYS_CASE_INSENSITIVE.has(lower)
      || FORBIDDEN_ENV_PREFIXES_LOWER.some((prefix) => lower.startsWith(prefix))
    ) {
      continue
    }
    env[key] = value
  }

  env.DSH_HOME = dshHome
  env.DSH_AGENTS_HOME = path.join(dshHome, '.agents')
  env.DSH_TELEMETRY_DISABLED = '1'
  env[LOOPBACK_TOKEN_ENV_NAME] = loopbackToken
  return env
}
