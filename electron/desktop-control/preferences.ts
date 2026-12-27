import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'

/**
 * 客户的选择：开没开、动了鼠标键盘要不要暂停。按站点和账号分开存在本机。允许过哪些软件不存，每次都问。
 *
 * 文件在客户自己的文件夹里，别的程序也写得到。读不懂就当没打开过，不猜。
 */

export interface DesktopControlPreferences {
  readonly enabled: boolean
  readonly pauseOnInput: boolean
  /** 打开过一次，看过那段说明。 */
  readonly openedBefore: boolean
}

export const defaultPreferences: DesktopControlPreferences = { enabled: false, pauseOnInput: true, openedBefore: false }

const maximumBytes = 4 * 1024
const label = '电脑操控设置'

export function parsePreferences(text: string | null): DesktopControlPreferences {
  if (text === null) return defaultPreferences
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return defaultPreferences
  }
  if (!isRecord(value) || value.version !== 1) return defaultPreferences
  return { enabled: value.enabled === true, pauseOnInput: value.pauseOnInput !== false, openedBefore: value.openedBefore === true }
}

export function serializePreferences({ enabled, pauseOnInput, openedBefore }: DesktopControlPreferences): string {
  return `${JSON.stringify({ version: 1, enabled, pauseOnInput, openedBefore }, null, 2)}\n`
}

export interface PreferenceOwner {
  readonly siteId: string
  readonly userId: number
}

export interface PreferenceStore {
  read(owner: PreferenceOwner): Promise<DesktopControlPreferences>
  /** 一个一个改，后一次在前一次的结果上改，不互相盖掉。 */
  update(owner: PreferenceOwner, change: (current: DesktopControlPreferences) => DesktopControlPreferences): Promise<DesktopControlPreferences>
}

export function createPreferenceStore(directory: string): PreferenceStore {
  let last: Promise<unknown> = Promise.resolve()

  function fileOf({ siteId, userId }: PreferenceOwner): string {
    if (!/^[a-z0-9-]{1,32}$/.test(siteId) || !Number.isSafeInteger(userId) || userId < 1) throw new Error(`${label}没有对应的账号`)
    return path.join(directory, `${siteId}-${userId}.json`)
  }

  async function read(owner: PreferenceOwner): Promise<DesktopControlPreferences> {
    return parsePreferences(await readSafeUtf8File(fileOf(owner), label, maximumBytes))
  }

  return {
    async read(owner) {
      await last.catch(() => undefined)
      return read(owner)
    },
    update(owner, change) {
      const next = last.catch(() => undefined).then(async () => {
        const current = await read(owner)
        const changed = change(current)
        if (changed === current) return current
        ensureSafeDataDirectory(directory, label)
        await writeAtomicSafeUtf8File(fileOf(owner), serializePreferences(changed), label)
        return changed
      })
      last = next
      return next
    },
  }
}
