/** 预设的六只鸟，图片在界面里，主进程只记编号。 */
export type UiAvatarPresetId = 'owl' | 'crane' | 'pink' | 'mail' | 'news' | 'tidy'

/** `initial` 是没设过，或者客户改回了名字首字。 */
export type UiAvatar =
  | { readonly kind: 'initial' }
  | { readonly kind: 'preset'; readonly id: UiAvatarPresetId }
  /** 256 × 256 的 PNG，data 地址，最长 512 KB。 */
  | { readonly kind: 'image'; readonly imageUrl: string }

export type UiAvatarErrorCode = 'UNAUTHENTICATED' | 'INVALID_INPUT' | 'UNREADABLE' | 'SAVE_FAILED'

export type UiAvatarResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false
      readonly error: {
        readonly code: UiAvatarErrorCode
        readonly customerMessage: string
        readonly retryable: boolean
      }
    }

export interface UiSavedAccountAvatar {
  readonly savedAccountId: string
  readonly avatar: UiAvatar
}

/** 头像只存在本机，按站点和账号分开，不上传。 */
export interface UiAvatarAdapter {
  getAvatar(): Promise<UiAvatarResult<UiAvatar>>
  /** 照片由界面裁成 256 × 256 的 PNG 再交过来，主进程重新压一遍才存；回来的是存下的那一份。 */
  setAvatar(input: UiAvatar): Promise<UiAvatarResult<UiAvatar>>
  /** 切换账号的列表用。 */
  listSavedAvatars(): Promise<UiAvatarResult<ReadonlyArray<UiSavedAccountAvatar>>>
  /** 第一次打开 1.0 时把旧界面存的头像交过来。在 1.0 里设过的不会被盖掉，重复交没有副作用。 */
  importLegacyAvatars(input: {
    readonly entries: ReadonlyArray<{ readonly key: string; readonly value: string }>
  }): Promise<UiAvatarResult<{ readonly imported: number; readonly skipped: number }>>
}
