import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  antigravityBlocks, antigravityConfigGatewayValues, buildAntigravityConfigBlocks, changedSettingsMessage,
  parseAntigravityConfig, readAntigravityBlocks, replaceAntigravityBlocks, sameJsonValue,
  type AntigravityBlocks, type AntigravityConfigFileOptions,
  type clearAntigravityConfigFile, type readAntigravityConfigFile, type writeAntigravityConfigFile,
} from './antigravity-config-file'
import { assertCompleteAntigravityEnvironment, type AntigravityEnvironmentValues, type AntigravityGatewayEnvironment } from './antigravity-gateway'
import { isRecord } from './input-guards'
import type { RealmVaultCipher } from './realm-account-vault-file'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, removeSafeDataFileSync, writeAtomicSafeUtf8File } from './safe-local-data'
import { isSafeStorageUsable } from './safe-storage-backend'

// 两端共用一个文件。归属只记上次写入的两块的指纹；备份只留原来的两块，绝不拷贝整个配置文件。
interface RecordData {
  written: string | null
  backup?: string
}

export interface AntigravitySettingsOptions {
  protection?: { directory: string; cipher: RealmVaultCipher }
  confirmTakeover?(): Promise<boolean>
  /** 测试替身。实际文件按完整 JSON 块核对，不能把缺字段的设置折叠成未配置。 */
  readSettingsFile?: typeof readAntigravityConfigFile
  writeSettingsFile?: typeof writeAntigravityConfigFile
  clearSettingsFile?: typeof clearAntigravityConfigFile
}

export interface AntigravitySettingsView {
  blocks: AntigravityBlocks
  values: AntigravityEnvironmentValues
  kind: 'empty' | 'managed' | 'external'
  canRestore: boolean
  record: string | null
}

const recordLabel = 'Antigravity 连接设置备份'
const recordLimit = 4 * 1024 * 1024
const backupError = '无法安全保存或读取 Antigravity 的原设置备份，已保留现有设置。'
export const externalSettingsMessage = '已保留 Antigravity 的外部配置。请从系统打开，或在工具卡片上选择「接管外部配置」。'

function parseRecord(raw: string | null): RecordData | null {
  if (raw === null) return null
  try {
    const data: unknown = JSON.parse(raw)
    if (isRecord(data) && data.version === 1 &&
      (data.written === null || (typeof data.written === 'string' && /^[a-f0-9]{64}$/.test(data.written))) &&
      (data.backup === undefined || typeof data.backup === 'string' && data.backup)) {
      return { written: data.written, ...(data.backup ? { backup: data.backup } : {}) }
    }
  } catch { /* 不把解析失败的原文带进错误 */ }
  throw new Error(backupError)
}

function fingerprint(environment: AntigravityGatewayEnvironment): string {
  return createHash('sha256').update(JSON.stringify(buildAntigravityConfigBlocks(environment))).digest('hex')
}

export function createAntigravitySettings(
  file: AntigravityConfigFileOptions,
  options: AntigravitySettingsOptions,
  isRelay: (values: AntigravityEnvironmentValues) => boolean,
  legacyOwned: (values: AntigravityGatewayEnvironment) => Promise<boolean>,
) {
  const storage = options.protection
  let sessionRecord: string | null = null
  const recordPath = storage && path.join(storage.directory, 'antigravity-source.json')
  function readRecord(): string | null {
    return recordPath ? readSafeUtf8FileSync(recordPath, recordLabel, recordLimit) : sessionRecord
  }

  async function readBlocks(): Promise<AntigravityBlocks> {
    if (!options.readSettingsFile) return readAntigravityBlocks(file)
    const values = await options.readSettingsFile(file)
    if (Object.keys(values).length === 0) return {}
    assertCompleteAntigravityEnvironment(values)
    return buildAntigravityConfigBlocks(values)
  }

  async function read(): Promise<AntigravitySettingsView> {
    const blocks = await readBlocks()
    const values = antigravityConfigGatewayValues(blocks)
    const record = readRecord()
    const data = parseRecord(record)
    const empty = !Object.keys(blocks).length
    let managed = false
    if (isRelay(values)) {
      assertCompleteAntigravityEnvironment(values)
      // 老版本没有指纹，完整结构和本机已知的密钥归属缺一不可。指纹一旦存在就不再猜。
      managed = sameJsonValue(blocks, buildAntigravityConfigBlocks(values))
        && (data ? data.written === fingerprint(values) : await legacyOwned(values))
    }
    const canRestore = Boolean(data?.backup && (managed || (empty && data.written === null)))
    return { blocks, values, kind: empty ? 'empty' : managed ? 'managed' : 'external', canRestore, record }
  }

  async function recheck(view: AntigravitySettingsView, assertCurrent: () => void): Promise<void> {
    const blocks = await readBlocks()
    assertCurrent()
    if (!sameJsonValue(blocks, view.blocks) || readRecord() !== view.record) throw new Error(changedSettingsMessage)
  }

  function decrypt(encrypted: string): AntigravityBlocks {
    try {
      if (storage && isSafeStorageUsable(storage.cipher)) {
        const plain = storage.cipher.decryptString(Buffer.from(encrypted, 'base64'))
        const parsed = parseAntigravityConfig(plain)
        if (parsed && parsed.kind === 'antigravity-original' && isRecord(parsed.blocks)) {
          const blocks = antigravityBlocks(parsed.blocks)
          if (Object.keys(blocks).length && sameJsonValue(blocks, parsed.blocks)) return blocks
        }
      }
    } catch { /* 原设置中的密钥不能随错误返回 */ }
    throw new Error(backupError)
  }

  async function takeover(view: AntigravitySettingsView, assertCurrent: () => void): Promise<string> {
    if (parseRecord(view.record)?.backup) throw new Error('原配置已有备份，接管后文件又被修改。为保护两份设置，请从系统打开 Antigravity。')
    if (!storage) throw new Error(backupError)
    if (!await options.confirmTakeover?.()) throw new Error('已保留 Antigravity 的外部配置。')
    await recheck(view, assertCurrent)
    try {
      if (isSafeStorageUsable(storage.cipher)) {
        const text = JSON.stringify({ kind: 'antigravity-original', blocks: view.blocks })
        const encrypted = storage.cipher.encryptString(text).toString('base64')
        if (encrypted.length < recordLimit - 256 && sameJsonValue(view.blocks, decrypt(encrypted))) return encrypted
      }
    } catch { /* 不允许明文降级 */ }
    throw new Error(backupError)
  }

  async function saveRecord(expected: string | null, next: string | null, assertCurrent: () => void): Promise<void> {
    if (next === expected) return
    function beforeReplace(): void {
      if (readRecord() !== expected) throw new Error(changedSettingsMessage)
      assertCurrent()
    }
    if (!recordPath) {
      beforeReplace()
      sessionRecord = next
      return
    }
    ensureSafeDataDirectory(path.dirname(recordPath), recordLabel)
    if (next === null) {
      beforeReplace()
      removeSafeDataFileSync(recordPath, recordLabel)
    } else {
      await writeAtomicSafeUtf8File(recordPath, next, recordLabel, { beforeReplace })
    }
    if (readRecord() !== next) throw new Error(backupError)
  }

  async function write(
    view: AntigravitySettingsView,
    environment: AntigravityGatewayEnvironment | null,
    assertCurrent: () => void,
    takeoverBackup?: string,
  ): Promise<'written' | 'unchanged'> {
    if (view.kind === 'external' && !takeoverBackup) throw new Error(externalSettingsMessage)
    await recheck(view, assertCurrent)
    if (!environment && view.kind === 'empty') return 'unchanged'
    const backup = takeoverBackup ?? parseRecord(view.record)?.backup
    const record = JSON.stringify({ version: 1, written: environment ? fingerprint(environment) : null, backup })
    const next = environment ? buildAntigravityConfigBlocks(environment) : {}
    await saveRecord(view.record, record, assertCurrent)
    function beforeReplace(): void {
      if (readRecord() !== record) throw new Error(changedSettingsMessage)
      assertCurrent()
    }
    let outcome: 'written' | 'unchanged'
    try {
      beforeReplace()
      if (environment && options.writeSettingsFile) outcome = await options.writeSettingsFile(environment, file)
      else if (!environment && options.clearSettingsFile) outcome = await options.clearSettingsFile(file, isRelay) === 'removed' ? 'written' : 'unchanged'
      else outcome = await replaceAntigravityBlocks(file, view.blocks, next, beforeReplace)
    } catch (error) {
      // 目标替换失败也只回退自己刚写的记录。原备份不丢，别的写入不覆盖。
      await saveRecord(record, view.record, () => undefined)
      throw error
    }
    await recheck({ ...view, blocks: next, record }, assertCurrent)
    return outcome
  }

  async function restore(view: AntigravitySettingsView, assertCurrent: () => void): Promise<void> {
    const backup = parseRecord(view.record)?.backup
    if (!view.canRestore || !backup) throw new Error('没有可以安全恢复的原配置，已保留当前设置。')
    const original = decrypt(backup)
    await replaceAntigravityBlocks(file, view.blocks, original, () => {
      if (readRecord() !== view.record) throw new Error(changedSettingsMessage)
      assertCurrent()
    })
    await recheck({ ...view, blocks: original }, assertCurrent)
    await saveRecord(view.record, JSON.stringify({ version: 1, written: null }), assertCurrent)
  }

  return { read, recheck, takeover, write, restore }
}
