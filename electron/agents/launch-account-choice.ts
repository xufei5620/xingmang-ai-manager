import { createHash } from 'node:crypto'
import path from 'node:path'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { AgentToolId } from '../ui-bridge/core/agents-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'

const label = '工具打开偏好'

/** 只记「照旧打开」，不保存工具设置，也不把另一个账号的任何信息带进来。 */
export function launchAccountChoice(directory: string, account: UiAccountLease, tool: AgentToolId) {
  const scope = createHash('sha256').update(JSON.stringify([account.siteId, account.userId, tool])).digest('hex')
  const file = path.join(directory, scope + '.txt')
  const kept = 'keep-v1 ' + scope + '\n'
  return {
    async isKept(): Promise<boolean> {
      // 读不出或不是自己写的那份就重新问。
      return await readSafeUtf8File(file, label, 128).catch(() => null) === kept
    },
    async remember(assertCurrent: () => void): Promise<void> {
      assertCurrent()
      ensureSafeDataDirectory(directory, label)
      await writeAtomicSafeUtf8File(file, kept, label, { beforeReplace: assertCurrent })
    },
  }
}
