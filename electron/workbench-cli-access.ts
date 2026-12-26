import path from 'node:path'
import type { MessageBoxOptions } from 'electron'
import { managedKeyQuotaExhaustedMessage } from './account-key-quota'
import type { OrcaAdapterLease } from './adapters/orca'
import { ConfigBackupStore } from './backups'
import { readBoundedFileSync } from './bounded-file'
import { cliCatalog, isActiveProviderId, type ActiveProviderId } from './catalog'
import type { ProviderConfigRoots } from './codex-home'
import {
  assertWorkbenchClaudeConsoleCompatible, assertWorkbenchConfigCompatible, codexDeepSeekConfigSnapshotName, inspectCodexDeepSeekForMigration,
  workbenchConfigPlans,
} from './config-files'
import { executeFilePlans, MAX_NATIVE_CONFIG_BYTES, providerConfigPaths } from './config-files-context'
import { relayQuotaFailureMessages } from './relay-quota-failure'
import { requireRelaySite, type RelayEndpointId } from './relay-sites'
import { resolveRelocatedPath } from './relocated-folders'
import { ensureSafeDataDirectory } from './safe-local-data'
import { toolConfigIdentity, type ToolConfigOwnershipStore } from './tool-config-ownership'
import {
  assertWorkbenchConfigRestorable, captureWorkbenchConfigRestore, restoreWorkbenchConfig,
  workbenchConfigTarget, workbenchFileVersion, workbenchRestoreMessages,
} from './workbench-config-restore'
import { workbenchBackupOwner, type WorkbenchRestoreStore } from './workbench-restore-store'

/** Main process only. The host provides the same queue as the official-account switch.
 * IPC callers cannot supply a path, an owner, an endpoint, a key, or proof of consent. */
export interface WorkbenchCliAccessOptions {
  currentLease(): OrcaAdapterLease | null
  providerRoots(): ProviderConfigRoots
  env?(): NodeJS.ProcessEnv
  serializeConfigWrite<T>(operation: () => Promise<T>): Promise<T>
  showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>
  /** Only the pre-consent check may wait, and must recheck the lease while waiting. */
  assertConnectReady?(owner: OrcaAdapterLease, provider: ActiveProviderId, assertCurrent?: () => void): void | Promise<void>
  credential(owner: OrcaAdapterLease, provider: ActiveProviderId): Promise<{
    apiKey: string, model: string, endpointId: RelayEndpointId, assertRoute?(): void
  }>
  backups(owner: OrcaAdapterLease, provider: ActiveProviderId, roots: ProviderConfigRoots): ConfigBackupStore
  restorePoints: WorkbenchRestoreStore
  ownership: Pick<ToolConfigOwnershipStore, 'read'>
}

export type WorkbenchCliAccessResult =
  | { status: 'connected' | 'restored' | 'cancelled' }
  | { status: 'blocked', message: string }

function blocked(message: string): WorkbenchCliAccessResult {
  return { status: 'blocked', message }
}
const invalid = '账号、配置或目录已变化，请核对后重试。'
const retry = '无法安全地修改外部配置。请检查登录、原配置和备份，确认后重试。'

// Only return an exact, fixed explanation. Even a known prefix may be followed
// by a credential, a raw parser excerpt or an absolute path.
const connectBlockers = [
  relayQuotaFailureMessages.balance,
  managedKeyQuotaExhaustedMessage,
  '无法验证该工具的账号密钥，请检查密钥状态后重试。',
  '当前账号没有适用于该工具的可用模型。',
  'Claude Code 已有 Console 密钥，请先核对原登录设置，星芒未做改动。',
  '已有原配置恢复记录，请先撤销接入。',
  '线路还没检查完，请检查网络后再试',
  '账号或线路已变化，请重新确认。',
  '账号已切换，已停止本次密钥初始化',
]
const restoreBlockers = [workbenchRestoreMessages.changedConfig, '原配置备份已变化，已停止恢复。']

function blockedByFailure(error: unknown, operation: 'connect' | 'restore'): WorkbenchCliAccessResult {
  const message = error instanceof Error ? error.message : undefined
  if (message === invalid || message === workbenchRestoreMessages.changedRoot) return blocked(message)
  const reasons = operation === 'connect' ? connectBlockers : restoreBlockers
  return blocked(reasons.find(reason => reason === message) ?? retry)
}

/** One independent retention pool per account and CLI. Routine classic backups
 * must not evict the record of a still-active connection. */
export function workbenchCliBackups(directory: string): WorkbenchCliAccessOptions['backups'] {
  return (owner, provider, providerRoots) => {
    if (!isActiveProviderId(provider)) throw new Error(invalid)
    const { realmId, user } = workbenchBackupOwner(owner)
    return new ConfigBackupStore({
      providerRoots, userDataDirectory: path.join(directory, realmId, user, provider),
    })
  }
}

function checkedLease(lease: OrcaAdapterLease | null) {
  if (!lease || (lease.siteId !== 'xm' && lease.siteId !== 'api')
    || !Number.isSafeInteger(lease.userId) || lease.userId <= 0
    || !Number.isSafeInteger(lease.sessionRevision) || lease.sessionRevision < 0) throw new Error(invalid)
  return Object.freeze({ siteId: lease.siteId, userId: lease.userId, sessionRevision: lease.sessionRevision })
}

function userConfirmed(response: { response: number }) {
  return response.response === 1
}

export function createWorkbenchCliAccess(options: WorkbenchCliAccessOptions) {
  const pending = new Map<string, Promise<WorkbenchCliAccessResult>>()

  async function run(
    provider: ActiveProviderId, lease: OrcaAdapterLease, operation: 'connect' | 'restore',
  ): Promise<WorkbenchCliAccessResult> {
    const { restorePoints } = options
    function assertCurrent() {
      const now = options.currentLease()
      if (now?.siteId !== lease.siteId || now.userId !== lease.userId
        || now.sessionRevision !== lease.sessionRevision) throw new Error(invalid)
    }
    const targetOptions = {
      provider, assertCurrent, providerRoots: options.providerRoots, env: options.env,
    }
    const initial = workbenchConfigTarget(targetOptions)
    const { root, roots } = initial
    const point = restorePoints.read(lease, provider)
    const backups = options.backups(lease, provider, roots)
    const common = { ...targetOptions, backups }
    const tool = cliCatalog[provider].name
    const location = root === initial.sourceRoot ? root : initial.sourceRoot + '\n实际位置：' + root
    const detail = '配置目录：' + location + '\n只处理工具配置文件。AGENTS.md 和已有备份会保留。'
    const question = (message: string, description: string, action: string) => options.showMessageBox({
      type: 'question', title: tool, message, detail: description + '\n\n' + detail,
      buttons: ['取消', action], cancelId: 0, defaultId: 0, noLink: true,
    }).then(userConfirmed)
    if (operation === 'restore') {
      if (!point) return blocked('当前账号没有这项工具的恢复记录。')
      if (point.root !== root || !initial.exists) return blocked(invalid)
      const restore = { ...common, point }
      assertWorkbenchConfigRestorable(restore)
      if (!await question('恢复 ' + tool + ' 的原外部配置？',
        '恢复接入前的配置。如果原来没有配置，只移除接入时新增的受管配置文件。', '恢复原配置')) return { status: 'cancelled' }
      assertWorkbenchConfigRestorable(restore)
      return options.serializeConfigWrite(async () => {
        assertCurrent()
        restoreWorkbenchConfig({
          ...restore,
          retirePoint() { restorePoints.remove(lease, point, assertCurrent) },
        })
        return { status: 'restored' }
      })
    }
    if (point) return blocked('已有原配置备份。需要重新接入时，请先恢复原外部配置。')
    restorePoints.assertVacant(provider, root)
    if (provider === 'claude') assertWorkbenchClaudeConsoleCompatible(roots)
    const previous = provider === 'codex' ? inspectCodexDeepSeekForMigration(roots) : null
    const includeDeepSeekSnapshot = previous !== null
    const manual = () => {
      if (!previous) return false
      const live = inspectCodexDeepSeekForMigration(roots)
      return live !== null && toolConfigIdentity(live) === toolConfigIdentity(previous)
        && options.ownership.read('codex', live) === 'manual'
    }
    if (previous && !manual()) return blocked('无法确认原 DeepSeek 配置的来源，已保留原配置。')
    const paths = providerConfigPaths(provider, roots)
    if (previous) paths.push(path.join(roots.codexHome, codexDeepSeekConfigSnapshotName))
    const targets = new Map(paths.map(file => [file, path.join(root, path.basename(file))]))
    // A resolved source can retain the user's spelling of a Windows directory.
    // Bind only those exact paths to the already checked physical targets.
    const backupSources = new Map([...targets].map(([file, target]) => [resolveRelocatedPath(file), target]))
    const original = new Map([...targets.values()].map(file => [file, workbenchFileVersion(file)]))
    const assertFileVersion = (file: string) => {
      if (!original.has(file) || workbenchFileVersion(file) !== original.get(file)) throw new Error(invalid)
    }
    const assertOriginal = () => {
      restorePoints.assertVacant(provider, root)
      if (workbenchConfigTarget(targetOptions).identity !== initial.identity || restorePoints.read(lease, provider)
        || (previous && !manual())) throw new Error(invalid)
      for (const file of original.keys()) assertFileVersion(file)
      if (provider === 'claude') assertWorkbenchClaudeConsoleCompatible(roots)
    }
    const account = (lease.siteId === 'xm' ? '星芒账号' : '历史账号') + '（ID ' + lease.userId + '）'
    const scope = provider === 'codex' ? 'Codex CLI 和桌面端共用此配置。' : ''
    const siteId = lease.siteId === 'xm' ? 'solov' : 'solov-api'
    const assertReady = () => {
      assertOriginal()
      assertWorkbenchConfigCompatible(provider, roots, requireRelaySite(siteId, 'primary'))
      assertCurrent()
    }
    assertReady()
    const waiting = options.assertConnectReady?.(lease, provider, assertCurrent)
    if (waiting) {
      await waiting
      assertReady()
    }
    if (!await question('同时接入外部 CLI？',
      '将 ' + tool + ' 切换至' + account + '，后续调用的费用算在这个账号上。' + scope +
      '先在本机备份原配置和登录凭据，再写入当前账号的模型、密钥和线路。' +
      (previous ? '另存原 DeepSeek 模型配置，原密钥随本机恢复备份保留，不导入其他工具。' : ''),
      '确认接入')) return { status: 'cancelled' }
    assertReady()
    const recheck = options.assertConnectReady?.(lease, provider)
    if (recheck) {
      await recheck
      assertReady()
    }
    const { apiKey, model, endpointId, assertRoute } = await options.credential(lease, provider)
    if (endpointId !== 'primary' && endpointId !== 'direct') return blocked(invalid)
    const site = requireRelaySite(siteId, endpointId)
    return options.serializeConfigWrite(async () => {
      assertOriginal()
      assertRoute?.()
      const planned = workbenchConfigPlans(provider, apiKey, model, roots, site.providerBaseUrls)
      const expected = new Map<string, string>()
      const plans = planned.map(plan => {
        const file = targets.get(plan.path)
        if (!file || !('content' in plan) || expected.has(file)) throw new Error(invalid)
        expected.set(file, plan.content)
        return { path: file, content: plan.content }
      })
      if (expected.size !== targets.size) throw new Error(invalid)
      assertOriginal()
      const backup = backups.create(provider, 'pre-save', undefined, undefined, includeDeepSeekSnapshot, {
        assertCurrent() {
          assertRoute?.()
          if (workbenchConfigTarget(targetOptions).identity !== initial.identity) throw new Error(invalid)
          if (provider === 'claude') assertWorkbenchClaudeConsoleCompatible(roots)
        },
        assertFileVersion(source) {
          const target = backupSources.get(source)
          if (!target) throw new Error(invalid)
          assertFileVersion(target)
          if (source !== target && workbenchFileVersion(source) !== original.get(target)) throw new Error(invalid)
        },
      })
      const backupVersion = backups.preSaveFingerprint(backup.id, provider, initial.sourceRoot, includeDeepSeekSnapshot)
      assertOriginal()
      if (!initial.exists) ensureSafeDataDirectory(root, '外部工具配置目录')
      const ready = workbenchConfigTarget(targetOptions)
      if (ready.root !== root || !ready.exists || (initial.exists && ready.identity !== initial.identity)) throw new Error(invalid)
      const verifyReady = () => {
        assertRoute?.()
        if (workbenchConfigTarget(targetOptions).identity !== ready.identity) throw new Error(invalid)
        if (provider === 'claude') assertWorkbenchClaudeConsoleCompatible(roots)
      }
      const assertWritten = (target: string) => {
        const content = expected.get(target)
        if (content === undefined || !readBoundedFileSync(target, MAX_NATIVE_CONFIG_BYTES, '外部工具配置文件')
          .equals(Buffer.from(content, 'utf8'))) throw new Error(invalid)
      }
      executeFilePlans(plans, {
        beforeReplace(target) {
          verifyReady()
          assertFileVersion(target)
        },
      }, root, 'discard', {
        assertRollbackTarget: assertWritten,
        commit() {
          verifyReady()
          for (const file of expected.keys()) assertWritten(file)
          if (backups.preSaveFingerprint(backup.id, provider, initial.sourceRoot, includeDeepSeekSnapshot) !== backupVersion) {
            throw new Error(invalid)
          }
          const capture = () => captureWorkbenchConfigRestore({
            ...common, preSaveBackupId: backup.id, includeDeepSeekSnapshot, proof: { expected, backupVersion },
          })
          const record = capture()
          restorePoints.save(lease, record, () => {
            verifyReady()
            if (capture().fingerprint !== record.fingerprint) throw new Error(invalid)
          })
        },
      })
      return { status: 'connected' }
    })
  }

  function request(provider: ActiveProviderId, operation: 'connect' | 'restore'): Promise<WorkbenchCliAccessResult> {
    try {
      if (!isActiveProviderId(provider)) throw new Error(invalid)
      const lease = checkedLease(options.currentLease())
      const key = [lease.siteId, lease.userId, lease.sessionRevision, provider, operation].join(':')
      const active = pending.get(key)
      if (active) return active
      const task = run(provider, lease, operation)
        .catch(error => blockedByFailure(error, operation))
        .finally(() => pending.delete(key))
      pending.set(key, task)
      return task
    } catch {
      return Promise.resolve(blocked(invalid))
    }
  }
  return {
    connect: (provider: ActiveProviderId) => request(provider, 'connect'),
    restore: (provider: ActiveProviderId) => request(provider, 'restore'),
  }
}
