// 撤销一把账号密钥：先认出它是不是某个工具在用、又设了上限或到期时间的，记下这些限制再撤。
// 旧界面的 account:revoke-key 和 1.0 的「API Key」一页共用这一份，两边不能各写各的。
import type { ProviderId } from './catalog'
import { accountKeyListTooLongMessage, findAccountKeyById } from './account-key-quota'
import type { AccountKey } from './ipc-contract'
import type { StoredManagedCliKey } from './managed-cli-key-store'
import {
  ManagedKeyReplacementUnreadableError,
  managedKeyReplacementUnreadableRevokeMessage,
  type ManagedKeyReplacementStore,
} from './managed-key-replacement-store'
import type { RelayBackendClient } from './relay-backend'

/** 还没去撤就停下了，密钥原样留着。这里的话都能直接给客户看。 */
export class AccountKeyRevokeRefusedError extends Error {}

export interface AccountKeyRevokeOptions {
  readonly accountService: Pick<RelayBackendClient, 'listKeys' | 'revokeKey'>
  readonly managedCliKeys?: { read(userId: number): Promise<StoredManagedCliKey[]> }
  readonly keyReplacements: Pick<ManagedKeyReplacementStore, 'set' | 'remove'>
  readonly replacementSlot: (userId: number, provider: ProviderId) => string
  readonly previewOnboarding?: boolean
  /** 真去撤之前再问一次。换过账号就抛错，不拿旧账号的编号去撤新账号的密钥。 */
  readonly assertCurrent?: () => void
}

// 撤销前先认出这是不是某个工具在用、又设了上限或到期时间的 Key。读不到就先不撤：
// 撤完再想知道新 Key 该照抄什么已经无从查起。
async function findLimitedManagedKey(options: AccountKeyRevokeOptions, userId: number, keyId: number): Promise<{ provider: ProviderId; key: AccountKey } | null> {
  if (!options.managedCliKeys || options.previewOnboarding) return null
  // 本机记录读坏了（#475）：分不清这是不是哪个工具在用的 Key，不能当成「不是」。
  const cachedEntries = await options.managedCliKeys.read(userId).catch(() => null)
  const cached = cachedEntries?.find((entry) => entry.id === keyId)
  if (cachedEntries && !cached) return null
  let key: AccountKey | null
  try {
    key = await findAccountKeyById((query) => options.accountService.listKeys(query), keyId)
  } catch (error) {
    if (error instanceof Error && error.message === accountKeyListTooLongMessage) throw new AccountKeyRevokeRefusedError(error.message)
    throw new AccountKeyRevokeRefusedError('未能获取该密钥的额度设置，暂未撤销。请稍后重试。')
  }
  // 记录读坏时，只有不限额、不到期的 Key 撤了也没有限制可丢，照常撤；设了限制的
  // 不知道该记到哪个工具名下，撤了换新就会变成不限额，先停下。
  if (!cached) {
    if (key && key.unlimitedQuota && !key.expiredAt) return null
    throw new AccountKeyRevokeRefusedError('未能读取本机记录的工具密钥，无法确认该密钥是否正被工具使用，暂未撤销。请重新打开软件后重试。')
  }
  // 本机记着这是某个工具在用的 Key，列表里却找不到：分不清它有没有上限，按不限额
  // 撤了再换新，就等于悄悄放开了上限。停下，不撤。
  if (!key) throw new AccountKeyRevokeRefusedError('账号的密钥列表中未找到该密钥，暂未撤销。请刷新密钥列表后重试。')
  if (key.unlimitedQuota && !key.expiredAt) return null
  return { provider: cached.provider, key }
}

export async function revokeAccountKey(options: AccountKeyRevokeOptions, userId: number | undefined, keyId: number): Promise<void> {
  const limited = userId ? await findLimitedManagedKey(options, userId, keyId) : null
  options.assertCurrent?.()
  // 先落盘再撤销：撤销成功后软件随时可能被关，换新那一步要能在下次打开时照着签。
  const slot = userId && limited ? options.replacementSlot(userId, limited.provider) : null
  if (slot && limited) {
    const { remainQuota, unlimitedQuota, expiredAt } = limited.key
    try {
      await options.keyReplacements.set(slot, { remainQuota, unlimitedQuota, expiredAt })
    } catch (error) {
      // 记录读坏了，稍后再试也没用：要先让用户亲手「重新写入密钥」清掉它（见
      // provisioningAccountService 的 explicit 分支）。
      if (error instanceof ManagedKeyReplacementUnreadableError) throw new AccountKeyRevokeRefusedError(managedKeyReplacementUnreadableRevokeMessage)
      throw new AccountKeyRevokeRefusedError('未能保存该密钥的额度设置，暂未撤销。请稍后重试。')
    }
  }
  try {
    options.assertCurrent?.()
    await options.accountService.revokeKey(keyId)
  } catch (error) {
    // 撤销报错不等于没撤成：服务端可能撤了、只是回话丢了（#475）。只有在列表里
    // 还看得见这把 Key 时才确定没撤，删掉记下的限制；看不见或查不了就留着，
    // 换新时照抄，宁可多限一次也不悄悄放开。
    if (slot) {
      const stillThere = await findAccountKeyById((query) => options.accountService.listKeys(query), keyId)
        .then((key) => key !== null, () => false)
      if (stillThere) await options.keyReplacements.remove(slot).catch(() => undefined)
    }
    throw error
  }
}
