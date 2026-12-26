import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { DesktopAllowedApp } from '../ui-bridge/core/desktop-control-contract'
import { buildProgramIdentity, matchProgramGrant, type ProgramGrantMatch, type ProgramIdentity } from './program-identity'
import { displayScreenText } from './screen-text'

/**
 * 客户的选择：开没开、允许过哪些软件。按站点和账号分开存在本机。
 *
 * 文件在客户自己的文件夹里，别的程序也写得到，所以读回来每一条都重新核，编号重新算；
 * 有一条不对就丢掉那一条，大不了再问一次。
 */

export interface AllowedProgram {
  readonly identity: ProgramIdentity
  readonly name: string
  readonly iconUrl: string | null
  readonly always: boolean
  readonly changed: boolean
}

export interface DesktopControlPreferences {
  readonly enabled: boolean
  readonly pauseOnInput: boolean
  readonly programs: readonly AllowedProgram[]
}

export const defaultPreferences: DesktopControlPreferences = { enabled: false, pauseOnInput: true, programs: [] }

const maximumPrograms = 100
const maximumBytes = 4 * 1024 * 1024
const maximumIconLength = 32 * 1024
const label = '电脑操控设置'

export function isIconUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maximumIconLength && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
}

function parseProgram(value: unknown): AllowedProgram | null {
  if (!isRecord(value) || typeof value.program !== 'string' || typeof value.name !== 'string') return null
  const { platform, program, signer, digest } = value
  if (platform !== 'win32' && platform !== 'darwin') return null
  const identity = buildProgramIdentity({
    platform, executablePath: program, bundleId: program,
    signer: typeof signer === 'string' ? signer : null, digest: typeof digest === 'string' ? digest : null,
  })
  // 存的时候已经是规整过的样子，规整出来不一样就是被改过。
  if (!identity || identity.program !== program) return null
  const name = displayScreenText(value.name, 40)
  if (!name) return null
  return { identity, name, iconUrl: isIconUrl(value.iconUrl) ? value.iconUrl : null, always: value.always === true, changed: value.changed === true }
}

export function parsePreferences(text: string | null): DesktopControlPreferences {
  if (text === null) return defaultPreferences
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return defaultPreferences
  }
  if (!isRecord(value) || value.version !== 1) return defaultPreferences
  const programs = Array.isArray(value.programs) ? value.programs.slice(0, maximumPrograms).map(parseProgram).filter((program) => program !== null) : []
  return {
    enabled: value.enabled === true,
    pauseOnInput: value.pauseOnInput !== false,
    programs: programs.filter(({ identity }, index) => programs.findIndex((other) => other.identity.id === identity.id) === index),
  }
}

export function serializePreferences({ enabled, pauseOnInput, programs }: DesktopControlPreferences): string {
  return `${JSON.stringify({
    version: 1, enabled, pauseOnInput,
    programs: programs.map(({ identity: { platform, program, signer, digest }, name, iconUrl, always, changed }) => ({ platform, program, signer, digest, name, iconUrl, always, changed })),
  }, null, 2)}\n`
}

export function describeAllowedPrograms({ programs }: DesktopControlPreferences): readonly DesktopAllowedApp[] {
  return programs.map(({ identity, name, iconUrl, always, changed }) => ({
    id: identity.id, name, always, ...(iconUrl ? { iconUrl } : {}), ...(changed ? { changed: true as const } : {}),
  }))
}

export function matchAllowedProgram({ programs }: DesktopControlPreferences, identity: ProgramIdentity): ProgramGrantMatch {
  return matchProgramGrant(programs, identity)
}

/** 放进名单。同一个位置上的旧记录一起换掉，不留两条。 */
export function withProgram(preferences: DesktopControlPreferences, program: AllowedProgram): DesktopControlPreferences {
  const { platform, program: place } = program.identity
  const others = preferences.programs.filter(({ identity }) => identity.platform !== platform || identity.program !== place)
  return { ...preferences, programs: [...others, program].slice(-maximumPrograms) }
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
