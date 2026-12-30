import path from 'node:path'
import { mapWithConcurrency } from '../../async-map'
import { readDirectoryEntries } from '../../bounded-directory'
import { accountRealms } from '../../realm-account'
import { ownershipProbeRoot, recoveryDirectoryExists } from '../../recovery-files'
import { isRecoveryOwner, type RecoveryOwner } from '../../recovery-inbox-v1'
import { assertRecoveryRootHeld, openEarlierRecoveryRoots, resolveRecoveryRoot } from '../../recovery-media-root'
import type { DeviceStorageSources, StorageUsageDirectory } from '../../storage-usage-service'
import type { UiDomainEnvironment } from './types'

const conversationFolders = [
  'native-chat', 'native-chat-hidden', 'codexhost',
  'group-chats', 'group-chat-folders', 'teamwork', 'task-rollback',
]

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
        return [
          { directory: active.directory, assertCurrent: () => assertRecoveryRootHeld(active) },
          ...earlier.roots.map(({ root, assertCurrent }) => ({ directory: root.directory, assertCurrent })),
        ]
      })
      return [...works, ...folders.flat()]
    },
  }
}
