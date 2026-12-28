import { createHash } from 'node:crypto'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import type { ProviderConfigRoots } from '../codex-home'
import { inspectProviderConfig } from '../config-files'
import { requireConfigText } from '../config-files-context'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'

type Status = 'current' | 'outdated' | 'unknown'
type Launch = number | 'stopped' | null | undefined

interface History {
  fingerprint: string
  lastSeen: number
  // 只知道变化发生在最后一次看见旧值和第一次看见新值之间。oldAt 为 0 表示只有基线。
  oldAt: number
  newAt: number
}

const label = 'Codex 设置变化记录'

function fingerprint(roots: ProviderConfigRoots | undefined): string | null {
  const config = inspectProviderConfig('codex', roots)
  if (config.configBroken || config.codexAuthBroken || config.configurationConflict
    || config.codexProviderShadowed || config.files.some(file => file.notUtf8)) return null
  const [settings, auth] = config.files
  // 检测时读不出来也给空值。只有文件确实没有、或能读懂但没有相关设置时，才算未配置。
  if (auth.exists && !config.codexAuthMode) {
    const text = requireConfigText(auth.path, 'Codex 登录设置')
    if (text === null) return null
    const value: unknown = JSON.parse(text)
    if (!isRecord(value) || value.auth_mode != null || value.tokens != null || config.hasApiKey) return null
  }
  if (settings.exists && !config.model && !config.codexProviderName) {
    const text = requireConfigText(settings.path, 'Codex 设置')
    if (text === null) return null
    TOML.parse(text)
  }
  // ChatGPT 登录时 Codex 不用 auth.json 里残留的 Key。登录续期和账号资料不参与判断。
  return createHash('sha256').update(JSON.stringify([
    config.codexAuthMode, config.codexProviderName, config.actualBaseUrl, config.model,
    config.codexAuthMode === 'apikey' ? config.apiKey : null,
  ])).digest('hex')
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
  const { fingerprint, lastSeen, oldAt, newAt } = value
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) || !validTime(lastSeen)) return null
  if ((oldAt !== 0 && !validTime(oldAt)) || !validTime(newAt) || oldAt > newAt || oldAt > lastSeen) return null
  return { fingerprint, lastSeen, oldAt, newAt }
}

async function record(file: string, digest: string, start: number, end: number, launched: Launch): Promise<Status> {
  const text = await readSafeUtf8File(file, label, 1024)
  const previous = text === null ? null : readHistory(text)
  // 时钟回拨后，原来的先后关系不再可信。重新建立基线，不能等时钟追上来又拦住重开的进程。
  const reset = text !== null && (!previous || start < Math.max(previous.lastSeen, previous.newAt))
  const history: History = { fingerprint: digest, lastSeen: start, oldAt: 0, newAt: end }
  if (previous && !reset) {
    const same = previous.fingerprint === digest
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
  return async (started?: number | 'stopped' | null): Promise<Status> => {
    const fallback = started === 'stopped' ? 'current' : 'unknown'
    try {
      if (!path.isAbsolute(userDataDirectory)) return fallback
      const start = now()
      const digest = fingerprint(roots)
      const end = now()
      if (!digest || !validTime(start) || !validTime(end) || end < start) return fallback
      const file = path.join(userDataDirectory, 'mac-codex-settings.json')
      pending = pending.then(() => record(file, digest, start, end, started)).catch(() => fallback)
      return pending
    } catch {
      return fallback
    }
  }
}
