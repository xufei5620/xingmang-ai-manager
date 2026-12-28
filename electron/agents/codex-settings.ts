import { createHash } from 'node:crypto'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import type { ActiveProviderId } from '../catalog'
import { isCodexAuthBroken } from '../cli-config-health'
import { isCodexConfigBroken } from '../codex-config-syntax'
import type { ProviderConfigRoots } from '../codex-home'
import { classifyCodexAuthProfile, codexLegacyProfileSelected } from '../config-files'
import { providerConfigPaths, requireRawConfigBytes } from '../config-files-context'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'

type Status = 'current' | 'outdated' | 'unknown'
type Launch = number | 'stopped' | null | undefined

interface History {
  // 旧版 fingerprint 和 rawFingerprint 的取值范围都不同，首次读取时只重建基线。
  effectiveFingerprint: string
  lastSeen: number
  // 只知道变化发生在最后一次看见旧值和第一次看见新值之间。oldAt 为 0 表示只有基线。
  oldAt: number
  newAt: number
}

const label = 'Codex 设置变化记录'

export interface ToolSettingsReading {
  fingerprint: string
  effectiveFingerprint?: string
  start: number
  end: number
}

// Codex 自己会记下信任的项目、续登录。只比较选中的连接及实际凭据，认不准时不更新 Mac 的历史。
function effectiveCodexFingerprint(config: Record<string, unknown>, auth: Record<string, unknown>): string | undefined {
  if (codexLegacyProfileSelected(config) || (config.cli_auth_credentials_store !== undefined && config.cli_auth_credentials_store !== 'file')) return
  const kind = classifyCodexAuthProfile(auth)
  const mode = kind === 'mixed' ? auth.auth_mode ?? 'apikey' : kind
  if (auth.auth_mode != null && auth.auth_mode !== mode) return
  if (mode !== 'empty' && mode !== 'apikey' && mode !== 'chatgpt') return
  if (config.forced_login_method !== undefined && config.forced_login_method !== (mode === 'apikey' ? 'api' : 'chatgpt')) return

  const name = config.model_provider ?? 'openai'
  const providers = config.model_providers ?? {}
  if (typeof name !== 'string' || !name || name.trim() !== name || !isRecord(providers)) return
  const entry = Object.hasOwn(providers, name) ? providers[name] : undefined
  if (name === 'openai' ? entry !== undefined : !isRecord(entry)) return
  const active = isRecord(entry) ? entry : {}
  if (['auth', 'gateway_oauth', 'aws', 'http_headers', 'env_http_headers', 'query_params'].some(key => active[key] !== undefined)) return
  const address = name === 'openai' ? config.openai_base_url : active.base_url
  const { env_key: env, experimental_bearer_token: bearer, requires_openai_auth: requiresAuth } = active
  const reviewModel = config.review_model ?? config.model
  if ([address, config.model, reviewModel, env, bearer].some(value => value !== undefined && (typeof value !== 'string' || !value.trim()))) return
  if (requiresAuth !== undefined && typeof requiresAuth !== 'boolean') return
  if (env && bearer) return
  const credentials = env || bearer ? { env, bearer } : { mode, key: mode === 'apikey' ? auth.OPENAI_API_KEY : null }
  return createHash('sha256').update(JSON.stringify([name, address, config.model, reviewModel, requiresAuth === true, credentials])).digest('hex')
}

/** 只让摘要离开这里。长度分隔每份原文，缺文件和空文件也不同。 */
export function readToolSettings(provider: ActiveProviderId, roots: ProviderConfigRoots | undefined, now = Date.now): ToolSettingsReading | null {
  try {
    const start = now()
    const files = providerConfigPaths(provider, roots).map(file => requireRawConfigBytes(file, '工具设置'))
    let effectiveFingerprint: string | undefined
    if (provider === 'codex') {
      const [settings, login] = files
      let parsed: Record<string, unknown> | undefined = settings ? undefined : {}
      // 复用语法检查的解析结果。遇到当前解析器不懂的新版 TOML，也不能拿原文变化拦住打开。
      if (settings && isCodexConfigBroken(settings, text => { parsed = TOML.parse(text) })) return null
      if (login && isCodexAuthBroken(login)) return null
      const auth: unknown = login ? JSON.parse(login.toString('utf8')) : {}
      if (!isRecord(auth) || (classifyCodexAuthProfile(auth) === 'empty' && (auth.auth_mode != null || auth.tokens != null))) return null
      if (parsed) effectiveFingerprint = effectiveCodexFingerprint(parsed, auth)
    }
    const hash = createHash('sha256')
    for (const file of files) {
      hash.update(`${file?.length ?? -1}:`)
      if (file) hash.update(file)
    }
    return { fingerprint: hash.digest('hex'), effectiveFingerprint, start, end: now() }
  } catch {
    return null
  }
}

function validTime(time: unknown): time is number {
  return typeof time === 'number' && Number.isSafeInteger(time) && time > 0
}

function readHistory(text: string): History | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { effectiveFingerprint, lastSeen, oldAt, newAt } = value
  if (typeof effectiveFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(effectiveFingerprint) || !validTime(lastSeen)) return null
  if ((oldAt !== 0 && !validTime(oldAt)) || !validTime(newAt) || oldAt > newAt || oldAt > lastSeen) return null
  return { effectiveFingerprint, lastSeen, oldAt, newAt }
}

async function record(file: string, digest: string, start: number, end: number, launched: Launch): Promise<Status> {
  const text = await readSafeUtf8File(file, label, 1024)
  const previous = text === null ? null : readHistory(text)
  // 时钟回拨后，原来的先后关系不再可信。重新建立基线，不能等时钟追上来又拦住重开的进程。
  const reset = text !== null && (!previous || start < Math.max(previous.lastSeen, previous.newAt))
  const history: History = { effectiveFingerprint: digest, lastSeen: start, oldAt: 0, newAt: end }
  if (previous && !reset && launched !== 'stopped') {
    const same = previous.effectiveFingerprint === digest
    history.oldAt = same ? previous.oldAt : previous.lastSeen
    history.newAt = same ? previous.newAt : end
  }
  const next = JSON.stringify(history)
  if (next !== text) {
    ensureSafeDataDirectory(path.dirname(file), label)
    await writeAtomicSafeUtf8File(file, next, label)
  }
  if (launched === 'stopped') return 'current'
  if (reset || !validTime(launched) || launched > start) return 'unknown'
  if (launched < history.oldAt) return 'outdated'
  return launched >= history.newAt ? 'current' : 'unknown'
}

// 服务重建时上一次写入可能还没结束。主进程共用这条队，只排摘要，配置在调用当下就读完。
let pending: Promise<Status> = Promise.resolve('unknown')

export function createMacCodexSettings(userDataDirectory: string, roots: ProviderConfigRoots | undefined, now = Date.now) {
  return async (started?: number | 'stopped' | null, reading = readToolSettings('codex', roots, now)): Promise<Status> => {
    const fallback = started === 'stopped' ? 'current' : 'unknown'
    try {
      if (!path.isAbsolute(userDataDirectory) || !reading?.effectiveFingerprint) return fallback
      const { start, end, effectiveFingerprint: digest } = reading
      if (!validTime(start) || !validTime(end) || end < start) return fallback
      const file = path.join(userDataDirectory, 'mac-codex-settings.json')
      pending = pending.then(() => record(file, digest, start, end, started)).catch(() => fallback)
      return pending
    } catch {
      return fallback
    }
  }
}
