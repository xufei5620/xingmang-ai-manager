import type { Dirent } from 'node:fs'
import path from 'node:path'
import { mapWithConcurrency } from '../../async-map'
import { readDirectoryEntries } from '../../bounded-directory'
import { parseMediaRootManifest, readMediaRootDocument } from '../../media-root-registry'
import { accountRealms } from '../../realm-account'
import { ownershipProbeRoot, recoveryDirectoryExists } from '../../recovery-files'
import { isRecoveryOwner, isRecoveryUuid, type RecoveryOwner } from '../../recovery-inbox-v1'
import {
  assertRecoveryRootHeld, guardRecoveryFile, objectIndex, openEarlierRecoveryRoots, resolveRecoveryRoot, type RecoveryRoot,
} from '../../recovery-media-root'
import type { DeviceStorageSources, StorageUsageDirectory } from '../../storage-usage-service'
import type { UiDomainEnvironment } from './types'

const conversationFolders = [
  'native-chat', 'native-chat-hidden', 'codexhost',
  'group-chats', 'group-chat-folders', 'teamwork', 'task-rollback',
]

// 与 media-root-move 的 CONTENT_DIRECTORIES、OWN_ENTRIES 一致。账号目录本身可以混放客户的文档。
const mediaDirectories = new Set(['projects', 'drafts', 'assets', 'copies', 'recovered', 'requests', 'stash', 'objects', 'moves'])
const mediaFiles = new Set(['manifest.json', '.manifest.json.bak', '.canvas.lock'])

function isMediaEntry(entry: Dirent): boolean {
  return entry.isDirectory() ? mediaDirectories.has(entry.name) : entry.isFile() && mediaFiles.has(entry.name)
}

async function mediaFolders(owner: RecoveryOwner, root: RecoveryRoot, assertCurrent: () => void): Promise<StorageUsageDirectory[]> {
  const folders: StorageUsageDirectory[] = [{ directory: root.directory, assertCurrent, includeRootEntry: isMediaEntry }]
  if (root.generation === 1) return folders

  // 换回用过的文件夹时，原有内容被整份放在旁边。不能只凭 .previous 这个名字就认作星芒的副本。
  const parent = path.dirname(root.directory)
  const prefix = '.' + path.basename(root.directory) + '.'
  assertCurrent()
  const entries = await readDirectoryEntries(parent, 10_000, '素材文件夹')
  assertCurrent()
  for (const entry of entries) {
    const { name } = entry
    if (!entry.isDirectory() || !name.startsWith(prefix) || !name.endsWith('.previous')) continue
    if (!isRecoveryUuid(name.slice(prefix.length, -'.previous'.length))) continue
    const directory = path.join(parent, name)
    if (!recoveryDirectoryExists(objectIndex(directory))) continue
    const file = path.join(directory, 'manifest.json')
    const checkManifest = guardRecoveryFile(file)
    const assertCopy = () => {
      assertCurrent()
      if (!recoveryDirectoryExists(objectIndex(directory))) throw new Error('无法核对旧素材副本')
      checkManifest()
    }
    const manifest = parseMediaRootManifest(await readMediaRootDocument(file, assertCopy), owner)
    if (!manifest || manifest.rootId !== root.rootId || manifest.generation >= root.generation) continue
    folders.push({ directory, assertCurrent: assertCopy, includeRootEntry: isMediaEntry })
  }
  return folders
}

function localFolders(data: string, names: readonly string[]): StorageUsageDirectory[] {
  return names.flatMap((name) => {
    const directory = path.join(data, name)
    if (!recoveryDirectoryExists(directory)) return []
    return [{
      directory,
      assertCurrent() {
        if (!recoveryDirectoryExists(directory)) throw new Error('统计期间文件夹已变化')
      },
    }]
  })
}

// Saved logins are not an inventory of local data. Only use a registry entry
// to identify an owner, never as an absolute path or permission to scan a disk.
async function mediaOwners(data: string): Promise<RecoveryOwner[]> {
  const owners: RecoveryOwner[] = []
  for (const [realm, { siteId }] of Object.entries(accountRealms)) {
    const directory = path.join(data, 'media-roots', 'v1', realm)
    if (!recoveryDirectoryExists(directory)) continue
    for (const entry of await readDirectoryEntries(directory, 1_000, '素材账号')) {
      const userId = /^user-([1-9]\d*)$/.exec(entry.name)?.[1]
      if (!userId || !isRecoveryOwner({ siteId, userId })) continue
      if (!entry.isDirectory()) throw new Error('无法核对素材目录')
      owners.push({ siteId, userId })
    }
  }
  return owners
}

export function createDeviceStorageSources(environment: UiDomainEnvironment): DeviceStorageSources {
  return {
    conversations: () => localFolders(ownershipProbeRoot(environment.userDataDirectory), conversationFolders),
    async works() {
      const data = ownershipProbeRoot(environment.userDataDirectory)
      const works = localFolders(data, ['ui-works'])
      const owners = await mediaOwners(data)
      if (!owners.length) return works

      // 只量核过的账号子目录，不能把共用素材文件夹里客户自己的文件也算进去。
      // 搬家后旧目录可能还有副本，仍在本机且能核实的也占空间。
      const media = environment.currentBusiness().recoveryMedia
      const folders = await mapWithConcurrency(owners, 8, async (owner) => {
        const active = await resolveRecoveryRoot(data, owner, media)
        const earlier = await openEarlierRecoveryRoots(active)
        if (earlier.absent) throw new Error('无法核对旧素材文件夹')
        const sources = await mediaFolders(owner, active, () => assertRecoveryRootHeld(active))
        for (const { root, assertCurrent } of earlier.roots) sources.push(...await mediaFolders(owner, root, assertCurrent))
        return sources
      })
      return [...works, ...folders.flat()]
    },
  }
}
