import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { readTransferIndex } from '../app-settings'
import {
  createUnchangedFileCheck,
  ensureSafeDataDirectory,
  readSafeUtf8FileSync,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { PlatformPreferences, PlatformThemePreference } from './contract'

export function isPlatformTheme(
  value: unknown,
): value is PlatformThemePreference {
  return value === 'system' || value === 'light' || value === 'dark'
}

export function parsePlatformPreferences(value: unknown): PlatformPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('系统界面设置格式无效，请先保留文件再重试。')
  const record = value as Record<string, unknown>
  if (
    record.version !== 1 ||
    !isPlatformTheme(record.themePreference) ||
    typeof record.highContrast !== 'boolean'
  )
    throw new Error('系统界面设置版本或字段无法识别，请先保留文件。')
  // 缺的开关按默认值补齐，不当成坏文件：0.2.8 及更早版本写下的文件里没有
  // cliUpdate 这一项，若按「每个键都必须在」来判，老用户升级后连主题都读不出来。
  // 值不是布尔仍然拒绝——那才是真被改坏了。
  const booleanRecord = <K extends string>(
    candidate: unknown,
    defaults: Record<K, boolean>,
  ): Record<K, boolean> | undefined => {
    if (candidate === undefined) return undefined
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
      throw new Error('系统偏好设置格式无效。')
    const fields = candidate as Record<string, unknown>
    const keys = Object.keys(defaults) as K[]
    if (
      !keys.every(
        (key) => fields[key] === undefined || typeof fields[key] === 'boolean',
      )
    )
      throw new Error('系统偏好开关值无法识别。')
    return Object.fromEntries(
      keys.map((key) => [key, fields[key] ?? defaults[key]]),
    ) as Record<K, boolean>
  }
  const notifications = booleanRecord(record.notifications, {
    install: true,
    balance: true,
    task: true,
    cliUpdate: true,
    announcement: true,
    spend: true,
    acceleration: true,
    cliTrouble: true,
    cliTurn: true,
  })
  // 老文件里的 crashReports 会在这里被丢掉：键不在清单里就不会被读出，
  // 下一次写入自然不再落盘，不需要单独的迁移步骤。
  // 匿名使用统计没碰过 = 开（yoyo 10-26 选的默认，usage-stats.ts）。这一项只在点过隐私开关时才落盘：
  // 文件里写着 false 的，是客户亲手关过的（早先的版本点隐私里别的开关时也可能顺带写下），
  // 一律照旧关，宁可少数几台，不替客户打开。
  const privacy = booleanRecord(record.privacy, { anonymousUsage: true })
  return {
    version: 1,
    themePreference: record.themePreference,
    highContrast: record.highContrast,
    ...(notifications ? { notifications } : {}),
    ...(privacy ? { privacy } : {}),
  }
}

export interface PlatformPreferenceStore {
  read(): PlatformPreferences
  update(
    patch: Partial<Omit<PlatformPreferences, 'version'>>,
  ): Promise<PlatformPreferences>
}

// The window, theme and privacy services can open separate stores for the
// same file. A stale theme write must never put a revoked batch back.
const pendingWrites = new Map<string, Promise<PlatformPreferences>>()
const batchPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

interface StoredPreferences {
  preferences: PlatformPreferences
  // Only legacy settings lack this field while enabled. Invalid data stays
  // invalid until the customer explicitly enables reporting again.
  usageBatch?: string | null
}

export class PlatformSettingsStore implements PlatformPreferenceStore {
  constructor(
    private readonly filename: string,
    private readonly fallbackTheme: PlatformThemePreference = 'system',
  ) {}

  read(): PlatformPreferences {
    return this.readStored().preferences
  }

  readUsageBatch(): string | null {
    try {
      const { preferences, usageBatch } = this.readStored()
      return preferences.privacy?.anonymousUsage === true ? usageBatch ?? null : null
    } catch {
      return null
    }
  }

  private readStored(): StoredPreferences {
    const source = readSafeUtf8FileSync(
      this.filename,
      '系统界面设置',
      16 * 1024,
    )
    if (source === null)
      return { preferences: { version: 1, themePreference: this.fallbackTheme, highContrast: false } }
    try {
      const record = JSON.parse(source)
      const preferences = parsePlatformPreferences(record)
      // Until settings.json switches to this batch, every reader (including
      // another process after a crash) must continue to see the old theme.
      const staged = record.transferTheme
      if (staged !== undefined) {
        if (!staged || typeof staged.batch !== 'string' || !batchPattern.test(staged.batch)
          || !isPlatformTheme(staged.value)) throw new Error('无法读取迁移的主题')
        const settings = path.join(path.dirname(this.filename), 'settings.json')
        if (readTransferIndex(settings).themeBatch === staged.batch) preferences.themePreference = staged.value
      }
      if (record.usageBatch === undefined) return { preferences }
      const usageBatch = record.privacy?.anonymousUsage === true &&
        typeof record.usageBatch === 'string' && batchPattern.test(record.usageBatch)
        ? record.usageBatch : null
      return { preferences, usageBatch }
    } catch (error) {
      throw new Error(
        error instanceof SyntaxError
          ? '系统界面设置无法读取，原文件已保留。'
          : error instanceof Error
            ? error.message
            : '系统界面设置无法读取。',
      )
    }
  }

  update(patch: Partial<Omit<PlatformPreferences, 'version'>>) {
    return this.save(patch)
  }

  /** Keep concurrent platform saves behind the import until its single commit point. */
  async commitTransferTheme(
    expected: PlatformThemePreference,
    value: PlatformThemePreference,
    commit: (batch: string, verify: () => void) => Promise<void>,
  ): Promise<void> {
    const file = path.resolve(this.filename)
    const task = (pendingWrites.get(file) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const { preferences, usageBatch } = this.readStored()
        if (preferences.themePreference !== expected) throw new Error('本机主题已改变，请重新选择文件')
        const batch = randomUUID()
        ensureSafeDataDirectory(path.dirname(file), '系统界面设置目录')
        const content = JSON.stringify({
          ...preferences, usageBatch, transferTheme: { batch, value },
        }, null, 2) + '\n'
        await writeAtomicSafeUtf8File(file, content, '系统界面设置')
        const unchanged = createUnchangedFileCheck(file, '系统界面设置')
        if (!unchanged() || readSafeUtf8FileSync(file, '系统界面设置', 16 * 1024) !== content) throw new Error('本机主题已改变')
        await commit(batch, () => {
          if (!unchanged()) throw new Error('本机主题已改变')
        })
        return { ...preferences, themePreference: value }
      })
      .finally(() => {
        if (pendingWrites.get(file) === task) pendingWrites.delete(file)
      })
    pendingWrites.set(file, task)
    await task
  }

  // 新装和旧版默认开启的电脑也要先存下批次号，不能把历史计数归到这一批。
  initializeUsageBatch() {
    return this.save({ privacy: { anonymousUsage: true } }, true)
  }

  private save(patch: Partial<Omit<PlatformPreferences, 'version'>>, initialize = false) {
    const file = path.resolve(this.filename)
    const task = (pendingWrites.get(file) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const { preferences, usageBatch } = this.readStored()
        if (initialize && (preferences.privacy?.anonymousUsage === false || usageBatch !== undefined)) return preferences
        const next = parsePlatformPreferences({ ...preferences, ...patch })
        const batch = next.privacy?.anonymousUsage === false ? undefined
          : patch.privacy?.anonymousUsage === true ? usageBatch ?? randomUUID() : usageBatch
        ensureSafeDataDirectory(path.dirname(this.filename), '系统界面设置目录')
        await writeAtomicSafeUtf8File(
          this.filename,
          JSON.stringify({ ...next, usageBatch: batch }, null, 2) + '\n',
          '系统界面设置',
        )
        return next
      })
      .finally(() => {
        if (pendingWrites.get(file) === task) pendingWrites.delete(file)
      })
    pendingWrites.set(file, task)
    return task
  }
}
