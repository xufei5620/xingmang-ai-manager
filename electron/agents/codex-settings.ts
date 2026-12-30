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
import { decodeJwtPayload, emailFromJwtClaims } from '../official-account-identity'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'

type Status = 'current' | 'outdated' | 'unknown'
type Launch = number | 'stopped' | null | undefined

interface SettingChange {
  // 旧版 fingerprint 和 rawFingerprint 的取值范围都不同，首次读取时只重建基线。
  effectiveFingerprint: string
  // 只知道变化发生在最后一次看见旧值和第一次看见新值之间。oldAt 为 0 表示只有基线。
  oldAt: number
  newAt: number
}

interface History extends SettingChange {
  lastSeen: number
  earlier?: SettingChange[]
  loginFingerprint?: string
  loginChangedAt?: number
}

// 只保留最近几段，连同登录摘要和时间仍能放进原来 1 KiB 的记录。
const maxEarlierChanges = 4
const label = 'Codex 设置变化记录'

export interface ToolSettingsReading {
  fingerprint: string
  effectiveFingerprint?: string
  loginFingerprint?: string
  start: number
  end: number
}

// 仅用于提示，不能拿未验证的声明做鉴权。一个工作区里可能有多人，同一人续期时不比较令牌。
function officialLoginFingerprint(tokens: unknown): string | undefined {
  if (!isRecord(tokens)) return
  const id = decodeJwtPayload(tokens.id_token)
  const access = decodeJwtPayload(tokens.access_token)
  const claims = id?.['https://api.openai.com/auth'] ?? access?.['https://api.openai.com/auth']
  const auth = isRecord(claims) ? claims : {}
  const workspace = tokens.account_id ?? auth.chatgpt_account_id
  const person = id?.sub ?? auth.chatgpt_user_id ?? auth.user_id ?? access?.sub ?? emailFromJwtClaims(id) ?? emailFromJwtClaims(access)
  // 两次都读不出身份时只能判断登录材料有没有变化，不能把两次「不知道」当成同一个人。
  const known = (workspace || person) && [workspace, person].every(value => value == null || (typeof value === 'string' && value.trim()))
  const identity = known ? ['identity', workspace, person] : ['unknown', tokens.id_token, tokens.access_token]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

// Codex 自己会记下信任的项目、续登录。只比较选中的连接及实际凭据，认不准时不更新 Mac 的历史。
function effectiveCodexSettings(config: Record<string, unknown>, auth: Record<string, unknown>) {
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
  const effectiveFingerprint = createHash('sha256').update(JSON.stringify([name, address, config.model, reviewModel, requiresAuth === true, credentials])).digest('hex')
  const loginFingerprint = !env && !bearer && mode === 'chatgpt' ? officialLoginFingerprint(auth.tokens) : undefined
  return { effectiveFingerprint, loginFingerprint }
}

/** 只让摘要离开这里。长度分隔每份原文，缺文件和空文件也不同。 */
export function readToolSettings(provider: ActiveProviderId, roots: ProviderConfigRoots | undefined, now = Date.now): ToolSettingsReading | null {
  try {
    const start = now()
    const files = providerConfigPaths(provider, roots).map(file => requireRawConfigBytes(file, '工具设置'))
    let effective: ReturnType<typeof effectiveCodexSettings>
    if (provider === 'codex') {
      const [settings, login] = files
      let parsed: Record<string, unknown> | undefined = settings ? undefined : {}
      // 复用语法检查的解析结果。遇到当前解析器不懂的新版 TOML，也不能拿原文变化拦住打开。
      if (settings && isCodexConfigBroken(settings, text => { parsed = TOML.parse(text) })) return null
      if (login && isCodexAuthBroken(login)) return null
      const auth: unknown = login ? JSON.parse(login.toString('utf8')) : {}
      if (!isRecord(auth) || (classifyCodexAuthProfile(auth) === 'empty' && (auth.auth_mode != null || auth.tokens != null))) return null
      if (parsed) effective = effectiveCodexSettings(parsed, auth)
    }
    const hash = createHash('sha256')
    for (const file of files) {
      hash.update(`${file?.length ?? -1}:`)
      if (file) hash.update(file)
    }
    return { fingerprint: hash.digest('hex'), ...effective, start, end: now() }
  } catch {
    return null
  }
}

function validTime(time: unknown): time is number {
  return typeof time === 'number' && Number.isSafeInteger(time) && time > 0
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function readChange(value: unknown): SettingChange | null {
  if (!isRecord(value)) return null
  const { effectiveFingerprint, oldAt, newAt } = value
  if (!validDigest(effectiveFingerprint) || !validTime(newAt)) return null
  if (oldAt !== 0 && (!validTime(oldAt) || oldAt > newAt)) return null
  return { effectiveFingerprint, oldAt, newAt }
}

function readHistory(text: string): History | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const current = readChange(value)
  if (!current || !isRecord(value) || !validTime(value.lastSeen) || current.oldAt > value.lastSeen) return null
  const history: History = { ...current, lastSeen: value.lastSeen }
  if (value.loginFingerprint !== undefined) {
    if (!validDigest(value.loginFingerprint)) return null
    history.loginFingerprint = value.loginFingerprint
  }
  if (value.loginChangedAt !== undefined) {
    if (!validTime(value.loginChangedAt)) return null
    history.loginChangedAt = value.loginChangedAt
  }
  if (value.earlier !== undefined) {
    if (!Array.isArray(value.earlier) || !value.earlier.length || value.earlier.length > maxEarlierChanges) return null
    history.earlier = []
    let later = current
    for (const entry of value.earlier) {
      const change = readChange(entry)
      if (!change || !later.oldAt || change.oldAt > later.oldAt || change.newAt > later.newAt) return null
      history.earlier.push(change)
      later = change
    }
  }
  return history
}

function statusAtLaunch(history: History, launched: number): Status {
  // A → B → A 时，只有中间用 B 启动的窗口需要退出。落在写入期间或追溯不到的，只做条件提醒。
  if (launched < history.newAt) {
    if (launched >= history.oldAt) return 'unknown'
    // 旧格式只记最后一次变化，保留它已经确认的退出提醒。
    if (!history.earlier) return 'outdated'
    const atLaunch = history.earlier.find(change => launched >= change.oldAt)
    if (!atLaunch || (atLaunch.oldAt !== 0 && launched < atLaunch.newAt)) return 'unknown'
    if (atLaunch.effectiveFingerprint !== history.effectiveFingerprint) return 'outdated'
    // 改回首次读到的设置，也无法确认更早启动的窗口当时用的就是它。
    if (launched < atLaunch.newAt) return 'unknown'
  }
  // 官方登录可以在原窗口内切换。时间只能说明窗口开得早，不能证明它还在用旧账号。
  return history.loginChangedAt && launched < history.loginChangedAt ? 'unknown' : 'current'
}

async function record(file: string, digest: string, loginFingerprint: string | undefined, start: number, end: number, launched: Launch): Promise<Status> {
  const text = await readSafeUtf8File(file, label, 1024)
  const previous = text === null ? null : readHistory(text)
  // 时钟回拨后，原来的先后关系不再可信。重新建立基线，不能等时钟追上来又拦住重开的进程。
  const reset = text !== null && (!previous || start < Math.max(previous.lastSeen, previous.newAt, previous.loginChangedAt ?? 0))
  const history: History = { effectiveFingerprint: digest, lastSeen: start, oldAt: 0, newAt: end, loginFingerprint }
  if (previous && !reset && launched !== 'stopped') {
    const { effectiveFingerprint, oldAt, newAt, earlier } = previous
    if (effectiveFingerprint === digest) {
      history.oldAt = oldAt
      history.newAt = newAt
      history.earlier = earlier
    } else {
      history.oldAt = previous.lastSeen
      history.earlier = [{ effectiveFingerprint, oldAt, newAt }, ...(earlier ?? [])].slice(0, maxEarlierChanges)
    }
    history.loginChangedAt = loginFingerprint === previous.loginFingerprint ? previous.loginChangedAt : end
  }
  const next = JSON.stringify(history)
  if (next !== text) {
    ensureSafeDataDirectory(path.dirname(file), label)
    await writeAtomicSafeUtf8File(file, next, label)
  }
  if (launched === 'stopped') return 'current'
  if (reset || !validTime(launched) || launched > start) return 'unknown'
  return statusAtLaunch(history, launched)
}

// 服务重建时上一次写入可能还没结束。主进程共用这条队，只排摘要，配置在调用当下就读完。
let pending: Promise<Status> = Promise.resolve('unknown')

export function createMacCodexSettings(userDataDirectory: string, roots: ProviderConfigRoots | undefined, now = Date.now) {
  return async (started?: number | 'stopped' | null, reading = readToolSettings('codex', roots, now)): Promise<Status> => {
    const fallback = started === 'stopped' ? 'current' : 'unknown'
    try {
      if (!path.isAbsolute(userDataDirectory) || !reading) return fallback
      const { start, end, effectiveFingerprint: digest, loginFingerprint } = reading
      if (!validDigest(digest) || (loginFingerprint !== undefined && !validDigest(loginFingerprint))) return fallback
      if (!validTime(start) || !validTime(end) || end < start) return fallback
      const file = path.join(userDataDirectory, 'mac-codex-settings.json')
      pending = pending.then(() => record(file, digest, loginFingerprint, start, end, started)).catch(() => fallback)
      return pending
    } catch {
      return fallback
    }
  }
}
