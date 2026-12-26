export interface AccountDevice {
  id: string
  name: string
  detail: string
}

/** 读到了才有名单。读不到时说读不到，不能当成“没有别的设备”。 */
export type AccountDevices =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; systemLabel: string; others: ReadonlyArray<AccountDevice> }

export interface AccountProfile {
  kind: 'xingmang' | 'legacy'
  name: string
  username: string
  email?: string
  /** 已经压好、裁好的头像。没有就画名字第一个字。 */
  avatarUrl?: string
  hasPassword: boolean
}

export interface SavedAccount {
  id: string
  name: string
  email: string
  avatarUrl?: string
  current?: boolean
  /** 存着的登录已经失效，切过去要重新输密码。 */
  expired?: boolean
}
