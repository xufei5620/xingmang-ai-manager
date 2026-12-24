import type { MessageBoxOptions } from 'electron'
import type { OrcaAdapterLease } from './adapters/orca'
import type { ProviderConfigRoots } from './codex-home'
import { inspectCodexDeepSeekForMigration } from './config-files'
import { providerConfigPaths } from './config-files-context'
import { normalizeDeepSeekKey } from './deepseek-platform'
import type { RealmAccountOwner } from './realm-account'
import { toolConfigIdentity, type ToolConfigOwnershipStore } from './tool-config-ownership'
import { workbenchFileVersion } from './workbench-config-restore'

/** Supplied by the main process only. No paths, identity, consent or key come from IPC. */
export interface WorkbenchCodexMigrationOptions {
  readonly roots: ProviderConfigRoots
  readonly ownership: Pick<ToolConfigOwnershipStore, 'read'>
  currentLease(): OrcaAdapterLease | null
  showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>
  /** Use the account-bound Harness store under its write queue. Check isCurrent again at atomic replacement. */
  saveOwnKey(owner: RealmAccountOwner, apiKey: string, isCurrent: () => boolean): Promise<{ ownKeyConfigured: boolean }>
}

export type WorkbenchCodexMigrationResult =
  | { status: 'imported' | 'skipped' }
  | { status: 'reenter'; message: string }

function readCandidate(options: WorkbenchCodexMigrationOptions) {
  const paths = providerConfigPaths('codex', options.roots)
  const versions = paths.map(workbenchFileVersion)
  if (versions.some(version => version === null)) return null
  const config = inspectCodexDeepSeekForMigration(options.roots)
  if (!config || normalizeDeepSeekKey(config.apiKey) !== config.apiKey
    || options.ownership.read('codex', config) !== 'manual') return null
  // 旧的手填记录允许客户事先调整型号和权限。只在本次确认期间锁定正在生效的两份文件。
  if (paths.some((file, i) => workbenchFileVersion(file) !== versions[i])) return null
  const identity = JSON.stringify([toolConfigIdentity(config), config.codexProviderName, versions])
  return { identity, apiKey: config.apiKey }
}

function preview(options: WorkbenchCodexMigrationOptions) {
  const candidate = readCandidate(options)
  if (!candidate) return null
  return { identity: candidate.identity, maskedKey: `****${candidate.apiKey.slice(-4)}` }
}

export async function migrateWorkbenchCodexDeepSeekKey(
  options: WorkbenchCodexMigrationOptions,
): Promise<WorkbenchCodexMigrationResult> {
  const reenter = { status: 'reenter', message: '请重新填写 DeepSeek 密钥，或先不动。' } as const
  try {
    const lease = options.currentLease()
    if (!lease) return reenter
    const { siteId, userId, sessionRevision } = lease
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0
      || !Number.isSafeInteger(sessionRevision) || sessionRevision < 0) return reenter
    const owner: RealmAccountOwner = Object.freeze({
      realmId: siteId === 'xm' ? 'xm-account' : 'api-account', userId: String(userId),
    })
    function sameLogin(): boolean {
      const now = options.currentLease()
      return now?.siteId === siteId && now.userId === userId && now.sessionRevision === sessionRevision
    }
    const shown = preview(options)
    if (!shown || !sameLogin()) return reenter
    const account = siteId === 'xm' ? '星芒账号' : '历史账号'
    const { response } = await options.showMessageBox({
      type: 'question', title: '导入 DeepSeek 密钥', message: '把 Codex 中的 DeepSeek 密钥导入 DeepSeek Harness？',
      detail: `接收账号为${account}（ID ${userId}），密钥尾号为 ${shown.maskedKey}。导入会替换该账号在 Harness 中已有的自带密钥，Codex 配置保持不变。`,
      buttons: ['先不动', '确认导入'], defaultId: 0, cancelId: 0, noLink: true,
    })
    if (response !== 1) return { status: 'skipped' }
    if (!sameLogin()) return reenter
    const confirmed = readCandidate(options)
    if (!confirmed || confirmed.identity !== shown.identity || !sameLogin()) return reenter

    // The Harness queue and encryption can yield after the dialog. Bind each write check to
    // the original login AND the exact manually owned config, including the active table.
    const isCurrent = () => {
      try {
        return sameLogin() && readCandidate(options)?.identity === shown.identity
      } catch { return false }
    }
    const saved = await options.saveOwnKey(owner, confirmed.apiKey, isCurrent)
    return saved.ownKeyConfigured === true && sameLogin() ? { status: 'imported' } : reenter
  } catch {
    // Native and storage errors can contain the source path or credential.
    return reenter
  }
}
