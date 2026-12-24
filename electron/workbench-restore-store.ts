import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { OrcaAdapterLease } from './adapters/orca'
import { readDirectoryEntriesSync } from './bounded-directory'
import { isActiveProviderId, type ActiveProviderId } from './catalog'
import { executeFilePlans } from './config-files-context'
import { isRecord } from './input-guards'
import { realmForExplicitSite, requireRealmUserId } from './realm-account'
import { resolveRelocatedPath } from './relocated-folders'
import {
  assertNoReparseComponents, assertSafeDataFiles, localPathPresentSync, readSafeUtf8FileSync, removeSafeDataFileSync,
} from './safe-local-data'
import { parseWorkbenchConfigRestorePoint, type WorkbenchConfigRestorePoint } from './workbench-config-restore'

export type WorkbenchRestoreOwner = Pick<OrcaAdapterLease, 'siteId' | 'userId'>

export interface WorkbenchRestoreStore {
  assertVacant(provider: ActiveProviderId, canonicalRoot: string): void
  read(owner: WorkbenchRestoreOwner, provider: ActiveProviderId): WorkbenchConfigRestorePoint | null
  save(owner: WorkbenchRestoreOwner, point: WorkbenchConfigRestorePoint, assertCurrent: () => void): void
  remove(owner: WorkbenchRestoreOwner, expected: WorkbenchConfigRestorePoint, assertCurrent: () => void): void
}

const label = '外部工具原配置恢复记录'
const invalidRecord = '原配置恢复记录已损坏或与当前账号、工具不符，请先核对。'
const maxRecordBytes = 128 * 1024
const maxDirectoryEntries = 512
const recordPattern = /^((?:xm|api)-account-user-([1-9]\d{0,15})-([a-z]+))\.([a-f0-9]{64})\.([a-f0-9]{64}|new)\.json$/
const stagingSuffix = /\.json\.xingmang-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/

export function workbenchBackupOwner(owner: WorkbenchRestoreOwner) {
  const { siteId, userId } = owner ?? {}
  if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId)) throw new Error(invalidRecord)
  const realmId = realmForExplicitSite(siteId === 'xm' ? 'solov' : 'solov-api')
  return { realmId, user: 'user-' + requireRealmUserId(String(userId)) }
}

function recordScope(owner: WorkbenchRestoreOwner, provider: ActiveProviderId): string {
  if (!isActiveProviderId(provider)) throw new Error(invalidRecord)
  const { realmId, user } = workbenchBackupOwner(owner)
  return [realmId, user, provider].join('-')
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function pathKey(root: string): string {
  if (process.platform !== 'win32') return digest(root)
  return digest(root.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').toLowerCase())
}

// A renamed directory retains its file identity. Conversely, a replacement at
// the same path has a different identity. Either match must keep the claim.
function rootKeys(root: string) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || root === path.parse(root).root
    || root.length > 32767 || root.includes('\0')) throw new Error('外部工具配置目录无效。')
  const resolved = resolveRelocatedPath(root)
  // The caller already resolved the physical root. A new relocation here
  // would bind the filename to a different path than the captured point.
  if (resolved !== root) throw new Error('外部工具配置目录已变化，请先核对。')
  assertNoReparseComponents(resolved, '外部工具配置目录')
  const info = fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false })
  if (info ? (!info.isDirectory() || info.isSymbolicLink()) : localPathPresentSync(resolved)) {
    throw new Error('外部工具配置目录无效。')
  }
  return {
    path: pathKey(resolved),
    identity: info?.ino ? digest([info.dev, info.ino, info.birthtimeNs].join(':')) : 'new',
  }
}

// Bind the canonical point to its account and tool, including across restarts.
// The checksum detects corruption and misplaced files, not a trusted identity:
// restore must independently recheck the live root, backup and file versions.
function serialize(name: string, point: WorkbenchConfigRestorePoint): string {
  const checksum = digest(JSON.stringify([name, point]))
  return JSON.stringify({ point, checksum }) + '\n'
}

/** The caller holds serializeConfigWrite through the enclosing config transaction. */
export function createWorkbenchRestoreStore(directory: string): WorkbenchRestoreStore {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory || directory === path.parse(directory).root
    || directory.includes('\0')) throw new Error('原配置恢复记录目录无效。')
  const root = resolveRelocatedPath(directory)

  // Only the filename index is shared between accounts. It never opens the
  // other accounts' records, even if an occupied record has become unreadable.
  function records() {
    if (resolveRelocatedPath(directory) !== root) throw new Error('原配置恢复记录目录已变化，请先核对。')
    assertNoReparseComponents(root, label)
    const info = fs.lstatSync(root, { throwIfNoEntry: false })
    if (!info && !localPathPresentSync(root)) return []
    if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error(invalidRecord)
    const entries = readDirectoryEntriesSync(root, maxDirectoryEntries, label)
    const items = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(invalidRecord)
      const { name } = entry
      if (stagingSuffix.test(name)) continue
      const match = recordPattern.exec(name)
      if (!match || !Number.isSafeInteger(Number(match[2])) || !isActiveProviderId(match[3])) throw new Error(invalidRecord)
      const [, scope, , provider, path, identity] = match
      items.push({ name, scope, provider, path, identity })
    }
    if (items.length) {
      const sizes = assertSafeDataFiles(root, items.map(item => item.name), label)
      if (sizes.some(size => size === null)) throw new Error(invalidRecord)
    }
    return items
  }

  function ownRecord(scope: string) {
    const matches = records().filter(item => item.scope === scope)
    if (matches.length > 1) throw new Error(invalidRecord)
    return matches[0]
  }

  function vacant(provider: ActiveProviderId, canonicalRoot: string, scope?: string) {
    if (!isActiveProviderId(provider)) throw new Error(invalidRecord)
    const keys = rootKeys(canonicalRoot)
    for (const item of records()) {
      if (item.provider !== provider) continue
      const sameDirectory = keys.identity !== 'new' && item.identity === keys.identity
      if (item.scope === scope || item.path === keys.path || sameDirectory) {
        throw new Error('已有原配置恢复记录，请先撤销接入。')
      }
    }
    return keys
  }

  return {
    assertVacant(provider, canonicalRoot) {
      vacant(provider, canonicalRoot)
    },

    read(owner, provider) {
      const entry = ownRecord(recordScope(owner, provider))
      if (!entry) return null
      const content = readSafeUtf8FileSync(path.join(root, entry.name), label, maxRecordBytes)
      if (content === null) throw new Error(invalidRecord)
      let value: unknown
      try {
        value = JSON.parse(content)
      } catch {
        throw new Error(invalidRecord)
      }
      if (!isRecord(value)) throw new Error(invalidRecord)
      const point = parseWorkbenchConfigRestorePoint(value.point)
      if (point.provider !== provider || pathKey(point.root) !== entry.path
        || content !== serialize(entry.name, point)) throw new Error(invalidRecord)
      return point
    },

    save(owner, point, assertCurrent) {
      const validated = parseWorkbenchConfigRestorePoint(point)
      const scope = recordScope(owner, validated.provider)
      function guard() {
        assertCurrent()
        const keys = vacant(validated.provider, validated.root, scope)
        return `${scope}.${keys.path}.${keys.identity}.json`
      }
      const name = guard()
      const content = serialize(name, validated)
      if (Buffer.byteLength(content) > maxRecordBytes) throw new Error(invalidRecord)
      // Keep this synchronous: a failed save must still be able to roll back
      // the CLI files in the outer transaction. Recheck on every rename retry.
      executeFilePlans([{ path: path.join(root, name), content }], {
        beforeReplace() {
          if (guard() !== name) throw new Error('外部工具配置目录已变化，请先核对。')
        },
      }, root, 'discard')
    },

    remove(owner, expected, assertCurrent) {
      const point = parseWorkbenchConfigRestorePoint(expected)
      const scope = recordScope(owner, point.provider)
      assertCurrent()
      const entry = ownRecord(scope)
      if (!entry) throw new Error(invalidRecord)
      const file = path.join(root, entry.name)
      if (readSafeUtf8FileSync(file, label, maxRecordBytes) !== serialize(entry.name, point)) {
        throw new Error('原配置恢复记录已变化，已停止删除。')
      }
      removeSafeDataFileSync(file, label)
    },
  }
}
