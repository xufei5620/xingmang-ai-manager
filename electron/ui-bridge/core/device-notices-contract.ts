// 不要改这里。这一份抄自 xingmang/core/device-notices-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 点关闭按钮以后怎么办：每次问、缩到托盘、退出。 */
export type UiCloseBehavior = 'ask' | 'tray' | 'quit'

/** 这台电脑上的事，跟登录哪个账号没关系。 */
export interface DeviceNotices {
  /** 运行环境装好了，还差重启一次电脑。重启之前接着装工具会失败，要一直提示。 */
  readonly restartRequired: boolean
  /** 客户在关窗那一问里勾了「记住」也会变，设置页跟着换。 */
  readonly closeBehavior: UiCloseBehavior
}

export interface DeviceNoticesEvent {
  readonly type: 'changed'
  readonly notices: DeviceNotices
}

export interface DeviceNoticesDomainService {
  getNotices(): Promise<UiResult<DeviceNotices, 'READ_FAILED'>>
  /** 客户点「重启电脑」。有事没做完时先问，客户取消给 `restarting: false`。 */
  restartComputer(): Promise<UiResult<{ readonly restarting: boolean }, 'RESTART_FAILED'>>
  subscribe(listener: (event: DeviceNoticesEvent) => void): UiUnsubscribe
}
