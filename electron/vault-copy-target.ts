import path from 'node:path'
import { accountScope } from './media-root-setup'
import type { RecoverySession } from './recovery-account'
import { recoveryRoot } from './recovery-delivery'
import { ensureRecoveryDirectory, writeRecoveryJsonSync } from './recovery-files'
import { assertRecoveryRootHeld, objectIndex } from './recovery-media-root'
import type { VaultCopyTarget } from './vault-copy'

/**
 * Connects "save a copy" from the history vault to the account's real media
 * folder, with the same lock and catalogue as every other work. The target is
 * bound to one login and one generation: after a move it has to be opened again.
 */
export async function openVaultCopyTarget(session: RecoverySession): Promise<VaultCopyTarget> {
  const root = await recoveryRoot(session)
  const { siteId, userId } = session.owner
  const customRoot = path.resolve(root.directory, ...accountScope(session).split(path.sep).map(() => '..'))
  const assertActive = () => {
    session.assertCurrent()
    assertRecoveryRootHeld(root)
  }
  return {
    customRoot, siteId, userId, assertActive,
    withLock: (work) => session.locked(async () => {
      let held = true
      const assertHeld = () => {
        if (!held) throw new Error('素材文件夹已不再锁定，请重试。')
        assertActive()
      }
      assertHeld()
      try {
        return await work({
          assertHeld,
          register(record) {
            assertHeld()
            const row = path.join(objectIndex(root.directory), record.copyId.slice(0, 2), record.copyId + '.json')
            ensureRecoveryDirectory(path.dirname(row))
            writeRecoveryJsonSync(row, null, {
              version: 1, siteId, userId, rootId: root.rootId, generation: root.generation, objectId: record.copyId,
              revision: 1, relativePath: record.relativePath, bytes: record.bytes, sha256: record.sha256,
              deleted: false, source: null,
            }, assertHeld)
            return true
          },
        })
      } finally { held = false }
    }, root.directory),
  }
}
