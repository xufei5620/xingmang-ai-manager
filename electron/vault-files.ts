import path from 'node:path'
import { aiOutputFolderName, resolveLegacyAiOutputRoot } from './ai-output-location'
import { createActiveIdentityReader, type ActiveIdentity, type ActiveIdentityReader, type AccountIdentitySource } from './active-identity'
import { readBoundedFile } from './bounded-file'
import { resolveCanvasProjectFileArgument, type CanvasProjectFileInboxDependencies } from './canvas-project-file-launch'
import { maximumCanvasProjectBytes, parseCanvasProjectPackage } from './canvas-project-package'
import { createHistoryVault, exportPreviewCopy, type VaultConfirm } from './history-vault'
import type { VaultContext } from './vault-context'
import type { VaultCopyRecord, VaultCopyTarget } from './vault-copy'
import { accountRealms, requireRealmUserId } from './realm-account'
import type { RealmAccountService } from './realm-account-service'
import { resolveRealmDataRoots } from './realm-data-roots'
import { pinVaultReadPath } from './vault-relocated-roots'
import type { WindowsCliExecutionMode } from './windows-elevation'
import { requireSiteRuntimeDefinition } from './site-runtime'
import { vaultLabel } from './vault-assets'

type VaultAccounts = Pick<RealmAccountService, 'getSiteId' | 'assertReady'> & {
  readonly client: Pick<AccountIdentitySource, 'getSessionState'> & Partial<Pick<AccountIdentitySource, 'getSessionRevision'>>
}

interface VaultDirectories {
  readonly userData: string
  legacyOutputRoot(): string
  readonly windowsExecutionMode?: WindowsCliExecutionMode
  readonly installation?: { readonly home: string; readonly execPath?: string }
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

export function createVaultContext(directories: VaultDirectories, identity: ActiveIdentity, assertCurrent: () => void): VaultContext {
  assertCurrent()
  const mode = directories.windowsExecutionMode ?? 'trusted-only'
  const data = pinVaultReadPath(directories.userData, 'userData', mode)
  const roots = resolveRealmDataRoots(data.path, identity.realmId)
  // The primary path already excludes synchronized Documents. Do not probe
  // Documents a second time, or let a development build scan installed data.
  const candidates = new Set([directories.legacyOutputRoot()])
  if (directories.installation) {
    const { home, execPath } = directories.installation
    candidates.add(roots.assetOutputDirectory(path.join(home, aiOutputFolderName)))
    const legacy = execPath && resolveLegacyAiOutputRoot({ isPackaged: true, execPath })
    if (legacy) candidates.add(roots.assetOutputDirectory(legacy))
  }
  const pins = [data]
  const outputs: string[] = []
  for (const logical of candidates) {
    try {
      const pinned = pinVaultReadPath(logical, 'output', mode)
      pins.push(pinned)
      outputs.push(pinned.path)
    } catch {
      // The asset reader checks the original path strictly and reports an
      // inaccessible location separately. Never use an unverified link target.
      outputs.push(logical)
    }
  }
  const guard = () => {
    assertCurrent()
    for (const pin of pins) pin.assertCurrent()
  }
  guard()
  return Object.freeze({
    identity, userData: data.path, legacyOutputRoot: outputs[0],
    legacyOutputRoots: Object.freeze([...new Set(outputs)]), assertCurrent: guard,
  })
}

export function createVaultFiles(
  accounts: VaultAccounts, dialogs: VaultDialogs, directories?: VaultDirectories,
): CanvasProjectFileInboxDependencies & { openHistory(): ReturnType<typeof createHistoryVault> } {
  const access = createVaultIdentity(accounts)
  const mode = directories?.windowsExecutionMode ?? 'trusted-only'
  function check(identity: ActiveIdentity, signal: AbortSignal) {
    if (signal.aborted) throw new Error('预览已取消')
    access.assertCurrent(identity)
  }
  function scope(identity: ActiveIdentity, assertCurrent: () => void) {
    if (!directories) throw new Error('历史目录不可用')
    return createVaultContext(directories, identity, assertCurrent)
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
      check(identity, signal)
      const label = '画布文件'
      if (resolveCanvasProjectFileArgument(filePath, process.platform) !== filePath) throw new Error('请先将画布文件保存到本地普通文件夹')
      const pinned = pinVaultReadPath(filePath, 'project', mode)
      const assertCurrent = () => {
        check(identity, signal)
        pinned.assertCurrent()
      }
      const data = await readBoundedFile(pinned.path, maximumCanvasProjectBytes, label, { assertCurrent, originalPath: true })
      assertCurrent()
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
