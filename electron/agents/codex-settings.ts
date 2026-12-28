import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ActiveProviderId } from '../catalog'
import { isCodexAuthBroken } from '../cli-config-health'
import { isCodexConfigBroken } from '../codex-config-syntax'
import type { ProviderConfigRoots } from '../codex-home'
import { classifyCodexAuthProfile } from '../config-files'
import { providerConfigPaths, requireRawConfigBytes } from '../config-files-context'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'

type Status = 'current' | 'outdated' | 'unknown'
type Launch = number | 'stopped' | null | undefined

interface History {
  // 旧版 fingerprint 只涵盖挑出的几个字段，不能拿来和原文摘要比较。
  rawFingerprint: string
  lastSeen: number
  // 只知道变化发生在最后一次看见旧值和第一次看见新值之间。oldAt 为 0 表示只有基线。
  oldAt: number
  newAt: number
}

const label = 'Codex 设置变化记录'

export interface ToolSettingsReading {
  fingerprint: string
  start: number
  end: number
}

function incompleteLogin(auth: Buffer): boolean {
  if (isCodexAuthBroken(auth)) return true
  const value: unknown = JSON.parse(auth.toString('utf8'))
  return !isRecord(value) || (classifyCodexAuthProfile(value) === 'empty' && (value.auth_mode != null || value.tokens != null))
}

/** 只让摘要离开这里。长度分隔每份原文，缺文件和空文件也不同。 */
export function readToolSettings(provider: ActiveProviderId, roots: ProviderConfigRoots | undefined, now = Date.now): ToolSettingsReading | null {
  try {
    const start = now()
    const files = providerConfigPaths(provider, roots).map(file => requireRawConfigBytes(file, '工具设置'))
    // 读到损坏或写了一半的配置不能据此拦住打开。除此以外不推断哪些字段会生效。
    if (provider === 'codex' && ((files[0] && isCodexConfigBroken(files[0])) || (files[1] && incompleteLogin(files[1])))) return null
    const hash = createHash('sha256')
    for (const file of files) {
      hash.update(`${file?.length ?? -1}:`)
      if (file) hash.update(file)
    }
    return { fingerprint: hash.digest('hex'), start, end: now() }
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
  const { rawFingerprint, lastSeen, oldAt, newAt } = value
  if (typeof rawFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(rawFingerprint) || !validTime(lastSeen)) return null
  if ((oldAt !== 0 && !validTime(oldAt)) || !validTime(newAt) || oldAt > newAt || oldAt > lastSeen) return null
  return { rawFingerprint, lastSeen, oldAt, newAt }
}

async function record(file: string, digest: string, start: number, end: number, launched: Launch): Promise<Status> {
  const text = await readSafeUtf8File(file, label, 1024)
  const previous = text === null ? null : readHistory(text)
  // 时钟回拨后，原来的先后关系不再可信。重新建立基线，不能等时钟追上来又拦住重开的进程。
  const reset = text !== null && (!previous || start < Math.max(previous.lastSeen, previous.newAt))
  const history: History = { rawFingerprint: digest, lastSeen: start, oldAt: 0, newAt: end }
  if (previous && !reset && launched !== 'stopped') {
    const same = previous.rawFingerprint === digest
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
      if (!path.isAbsolute(userDataDirectory) || !reading) return fallback
      const { start, end, fingerprint: digest } = reading
      if (!validTime(start) || !validTime(end) || end < start) return fallback
      const file = path.join(userDataDirectory, 'mac-codex-settings.json')
      pending = pending.then(() => record(file, digest, start, end, started)).catch(() => fallback)
      return pending
    } catch {
      return fallback
    }
  }
}
