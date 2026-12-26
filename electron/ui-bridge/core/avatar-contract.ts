// 不要改这里。这一份抄自 xingmang/core/avatar-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 预设的六只鸟，图片在界面里，主进程只记编号。 */
export type UiAvatarPresetId = 'owl' | 'crane' | 'pink' | 'mail' | 'news' | 'tidy'

/** `initial` 是没设过，或者客户改回了名字首字。 */
export type UiAvatar =
  | { readonly kind: 'initial' }
  | { readonly kind: 'preset'; readonly id: UiAvatarPresetId }
  /** 256 × 256 的 PNG，data 地址，最长 512 KB。 */
  | { readonly kind: 'image'; readonly imageUrl: string }

export type UiAvatarErrorCode = 'IMAGE_DAMAGED' | 'UNREADABLE' | 'SAVE_FAILED'

export interface UiSavedAccountAvatar {
  readonly savedAccountId: string
  readonly avatar: UiAvatar
}

/** 旧界面存在 localStorage 里、键以 `xingmang-v2-avatar:` 开头的那几条，原样交过来。 */
export interface UiLegacyAvatarEntry {
  readonly key: string
  readonly value: string
}

export interface UiLegacyAvatarImport {
  readonly imported: number
  readonly skipped: number
}

export interface UiAvatarChangedEvent {
  readonly type: 'avatar-changed'
  readonly sessionRevision: number
  readonly avatar: UiAvatar
}

/** 头像只存在本机，按站点和账号分开，不上传。 */
export interface AvatarDomainService {
  getAvatar(): Promise<UiResult<UiAvatar, UiAvatarErrorCode>>
  /** 照片由界面裁成 256 × 256 的 PNG 再交过来，主进程重新压一遍才存；回来的是存下的那一份。 */
  setAvatar(input: UiAvatar): Promise<UiResult<UiAvatar, UiAvatarErrorCode>>
  /** 切换账号的列表用，编号是 `AccountSavedEntry.savedAccountId`。读不出来的那几个当成名字首字。 */
  listSavedAvatars(input: { readonly savedAccountIds: ReadonlyArray<string> }): Promise<UiResult<ReadonlyArray<UiSavedAccountAvatar>, UiAvatarErrorCode>>
  /** 第一次打开 1.0 时把旧头像带过来，不用登录。在 1.0 里设过的不会被盖掉，重复交没有副作用。 */
  importLegacyAvatars(input: { readonly entries: ReadonlyArray<UiLegacyAvatarEntry> }): Promise<UiResult<UiLegacyAvatarImport, UiAvatarErrorCode>>
  subscribe(listener: (event: UiAvatarChangedEvent) => void): UiUnsubscribe
}
