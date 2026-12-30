import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ExternalClientStatus } from '../external-client-contract'
import { ensureSafeDataDirectory, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { AgentToolId } from '../ui-bridge/core/agents-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'

const label = '工具打开偏好'

// A status may also be serialized to IPC, diagnostics or a snapshot cache. Bind
// the digest to this exact in-process observation, never to a field on it.
const externalFingerprints = new WeakMap<ExternalClientStatus, string>()

export function bindExternalLaunchFingerprint(status: ExternalClientStatus, fingerprint: string): void {
  externalFingerprints.set(status, fingerprint)
}

export function externalLaunchFingerprint(status: ExternalClientStatus): string | undefined {
  return externalFingerprints.get(status)
}

// 删除失败不能让本次运行重新接受已经撤回的选择；等下一次明确确认并落盘才恢复。
const revoked = new Set<string>()

/** 文件名仍按登录人和工具分开。内容只记这一次允许的配置，旧版没有绑定配置，必须重新问。 */
export function launchAccountChoice(directory: string, account: UiAccountLease, tool: AgentToolId) {
  const scope = createHash('sha256').update(JSON.stringify([account.siteId, account.userId, tool])).digest('hex')
  const file = path.join(directory, scope + '.txt')
  function record(fingerprint: string): string {
    return 'keep-v2 ' + createHash('sha256').update(JSON.stringify([scope, fingerprint])).digest('hex') + '\n'
  }
  async function forget(): Promise<void> {
    if (!path.isAbsolute(directory)) return
    try {
      await removeSafeDataFile(file, label)
      revoked.delete(file)
    } catch {
      revoked.add(file)
    }
  }
  return {
    forget,
    async isKept(fingerprint: string | undefined): Promise<boolean> {
      if (!path.isAbsolute(directory) || revoked.has(file)) return false
      const previous = await readSafeUtf8File(file, label, 128).catch(() => null)
      if (previous === null) return false
      if (fingerprint && previous === record(fingerprint)) return true
      await forget()
      return false
    },
    async remember(fingerprint: string, assertCurrent: () => void): Promise<void> {
      assertCurrent()
      if (!path.isAbsolute(directory) || !fingerprint) throw new Error('未能记住这次选择')
      ensureSafeDataDirectory(directory, label)
      await writeAtomicSafeUtf8File(file, record(fingerprint), label, { beforeReplace: assertCurrent })
      revoked.delete(file)
    },
  }
}
