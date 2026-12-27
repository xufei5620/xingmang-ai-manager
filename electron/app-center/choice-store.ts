import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from '../safe-local-data'
import { APP_CENTER_APP_IDS, type AppCenterAppId } from '../ui-bridge/core/app-center-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'

export type AppChoiceOwner = Pick<UiAccountLease, 'siteId' | 'userId'>

/** 客户把哪几个应用放在左侧栏。每个账号一个文件，换人、退出再登录都还在。 */
export interface AppChoiceStore {
  /** 从没改过、或者文件坏了，回 null，由调用方用默认的那几个。 */
  read(owner: AppChoiceOwner): readonly AppCenterAppId[] | null
  /** `assertCurrent` 在替换文件之前再问一次，抛错就不写。 */
  write(owner: AppChoiceOwner, appIds: readonly AppCenterAppId[], assertCurrent: () => void): Promise<void>
}

const label = '应用中心的选择'
const maximumBytes = 4 * 1024
const knownAppIds: ReadonlySet<unknown> = new Set(APP_CENTER_APP_IDS)

export function isAppCenterAppId(value: unknown): value is AppCenterAppId {
  return knownAppIds.has(value)
}

/**
 * 更新的版本多出来的应用这一版不认识，略过它，不当成整份坏了。
 * 邮件没开放的那几版，默认名单里就有它，只是不显示；那时改过左侧栏的，存下来的也带着它。
 * 客户没见过、也没选过，所以没写着 `mailOpen` 的，里面的邮件不算。
 */
export function parseAppChoice(content: string): readonly AppCenterAppId[] | null {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.appIds)) return null
  const { mailOpen } = value
  return [...new Set(value.appIds.filter(isAppCenterAppId))].filter((appId) => appId !== 'mail' || mailOpen === true)
}

export function createAppChoiceStore(directory: string): AppChoiceStore {
  function fileOf({ siteId, userId }: AppChoiceOwner): string {
    // 文件名由这两项拼成，先核对，别的字符进不来。
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error(`${label}缺少账号`)
    return path.join(directory, `${siteId}-${userId}.json`)
  }

  return {
    read(owner) {
      const content = readSafeUtf8FileSync(fileOf(owner), label, maximumBytes)
      return content === null ? null : parseAppChoice(content)
    },
    async write(owner, appIds, assertCurrent) {
      const file = fileOf(owner)
      ensureSafeDataDirectory(directory, label)
      await writeAtomicSafeUtf8File(file, `${JSON.stringify({ version: 1, mailOpen: true, appIds })}\n`, label, { beforeReplace: assertCurrent })
    },
  }
}
