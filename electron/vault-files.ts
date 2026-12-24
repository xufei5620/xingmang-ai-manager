import path from 'node:path'
import { createActiveIdentityReader, type ActiveIdentity, type ActiveIdentityReader, type AccountIdentitySource } from './active-identity'
import { readBoundedFile } from './bounded-file'
import { resolveCanvasProjectFileArgument, type CanvasProjectFileInboxDependencies } from './canvas-project-file-launch'
import { maximumCanvasProjectBytes, parseCanvasProjectPackage } from './canvas-project-package'
import { createHistoryVault, exportPreviewCopy, type VaultConfirm } from './history-vault'
import type { VaultContext } from './vault-context'
import type { VaultCopyRecord, VaultCopyTarget } from './vault-copy'
import { accountRealms, requireRealmUserId } from './realm-account'
import type { RealmAccountService } from './realm-account-service'
import { assertNoReparseComponents, findReparseComponent } from './safe-local-data'
import { requireSiteRuntimeDefinition } from './site-runtime'
import { vaultLabel } from './vault-assets'

type VaultAccounts = Pick<RealmAccountService, 'getSiteId' | 'assertReady'> & {
  readonly client: Pick<AccountIdentitySource, 'getSessionState'> & Partial<Pick<AccountIdentitySource, 'getSessionRevision'>>
}

interface VaultDirectories {
  readonly userData: string
  legacyOutputRoot(): string
}

type SavePreview = (target: VaultCopyTarget, confirm: VaultConfirm) => Promise<VaultCopyRecord | null>

export interface VaultDialogs {
  confirm(detail: string, signal: AbortSignal): Promise<boolean>
  preview(detail: string, signal: AbortSignal, saveCopy?: SavePreview): Promise<void>
  onError(error: unknown): void
}

/** Both verified backends currently use positive safe integer user IDs.
 * Reuse each reader so that a copied identity cannot pass as a lease. */
export function createVaultIdentity(accounts: VaultAccounts) {
  const readers = new Map<string, ActiveIdentityReader>()
  function reader() {
    const site = accounts.getSiteId()
    let current = readers.get(site)
    if (current) return current
    const definition = requireSiteRuntimeDefinition(site)
    const realm = accountRealms[definition.realmId]
    if (site !== realm.siteId || definition.accountOrigin !== realm.origin) throw new Error('无法确认账号来源，请重新登录。')
    current = createActiveIdentityReader(definition, {
      getSessionState: () => accounts.client.getSessionState(),
      getSessionRevision() {
        if (!accounts.client.getSessionRevision) throw new Error('请重新登录')
        return accounts.client.getSessionRevision()
      },
    })
    readers.set(site, current)
    return current
  }

  function capture(): ActiveIdentity | null {
    // Only an unbound event may wait through startup or sign-in.
    try { accounts.assertReady() } catch { return null }
    const identity = reader().read()
    if (identity) requireRealmUserId(identity.userId)
    return identity
  }
  function assertCurrent(identity: ActiveIdentity) {
    accounts.assertReady()
    reader().assertCurrent(identity)
  }
  return { capture, assertCurrent }
}

export function vaultTarget(identity: ActiveIdentity): string {
  return (identity.realmId === 'xm-account' ? '星芒账号' : '历史账号') + ' ' + requireRealmUserId(identity.userId)
}

export function createVaultFiles(
  accounts: VaultAccounts, dialogs: VaultDialogs, directories?: VaultDirectories,
): CanvasProjectFileInboxDependencies & { openHistory(): ReturnType<typeof createHistoryVault> } {
  const access = createVaultIdentity(accounts)
  function check(identity: ActiveIdentity, signal: AbortSignal) {
    if (signal.aborted) throw new Error('预览已取消')
    access.assertCurrent(identity)
  }
  function scope(identity: ActiveIdentity, assertCurrent: () => void): VaultContext {
    assertCurrent()
    if (!directories) throw new Error('历史目录不可用')
    const legacyOutputRoot = directories.legacyOutputRoot()
    assertCurrent()
    return Object.freeze({ identity, userData: directories.userData, legacyOutputRoot, assertCurrent })
  }

  return {
    ...access,
    openHistory() {
      const identity = access.capture()
      if (!identity) throw new Error('请先登录')
      return createHistoryVault(scope(identity, () => access.assertCurrent(identity)))
    },
    onError: dialogs.onError,
    async confirm(filePath, identity, signal) {
      check(identity, signal)
      const name = vaultLabel(path.basename(filePath), '画布文件')
      const approved = await dialogs.confirm('使用' + vaultTarget(identity) + '只读预览「' + name + '」？', signal)
      check(identity, signal)
      return approved
    },
    async preview(filePath, identity, signal) {
      const assertCurrent = () => check(identity, signal)
      assertCurrent()
      const label = '画布文件'
      if (resolveCanvasProjectFileArgument(filePath, process.platform) !== filePath
        || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(filePath) || filePath.slice(2).includes(':')))
        || findReparseComponent(filePath)) throw new Error('请先将画布文件保存到本地普通文件夹')
      assertNoReparseComponents(filePath, label)
      const data = await readBoundedFile(filePath, maximumCanvasProjectBytes, label, { assertCurrent, originalPath: true })
      assertCurrent()
      if (findReparseComponent(filePath)) throw new Error('文件所在位置已变化')
      const parsed = parseCanvasProjectPackage(new TextDecoder('utf-8', { fatal: true }).decode(data), { verifyUnreferenced: true })
      // No local fallback for absent media. No raw names, paths or package
      // payloads go to the renderer, the importer or the project store.
      const title = vaultLabel(parsed.workflow.name, '未命名画布')
      const count = Array.isArray(parsed.workflow.nodes) ? parsed.workflow.nodes.length : 0
      const lines = [title, count + ' 个节点，' + parsed.assets.length + ' 件内嵌素材']
      if (parsed.warnings.length) lines.push('部分素材缺失或未被引用，已略过。')
      lines.push(vaultTarget(identity) + ' · 只读预览，未导入项目')
      assertCurrent()
      let open = true
      let pending = false
      const ensureOpen = () => {
        assertCurrent()
        if (!open) throw new Error('预览已关闭')
      }
      const context = directories ? scope(identity, ensureOpen) : null
      const saveCopy: SavePreview | undefined = context ? async (target, confirm) => {
        ensureOpen()
        if (pending) throw new Error('正在导出副本')
        pending = true
        try { return await exportPreviewCopy(context, title, parsed, target, confirm) }
        finally { pending = false }
      } : undefined
      try { await dialogs.preview(lines.join('\n'), signal, saveCopy) }
      finally { open = false }
      assertCurrent()
    },
  }
}
