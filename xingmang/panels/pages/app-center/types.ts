import type { ReactNode } from 'react'
import type { AppCenterAppDescriptor, AppCenterAppId } from '../../../core/app-center-contract'
import type { IconName } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import type { HostActionResult, MaybePromise } from '../shared/host-action'
import type { LoadState } from '../shared/load-state'

export type AppCenterItem = Pick<AppCenterAppDescriptor, 'appId' | 'displayName' | 'availability' | 'inMyApps'>

/** 只报要客户处理的：等他确认、选择、回复的有几项，或者出了什么错。正常在跑的不报。 */
export type AppAttention =
  | { readonly kind: 'waiting'; readonly count: number }
  | { readonly kind: 'error'; readonly message: string }

export interface AppCenterWork {
  readonly id: string
  readonly title: string
  readonly inSidebar: boolean
  /** 作品自己的预览图。没有就只画一块底色。 */
  readonly previewUrl?: string
  /** 直接画进预览框的内容，按 556×700 排版，页面负责缩小。示例数据用。 */
  readonly previewContent?: ReactNode
}

/** “添加作品”里能选的最近作品，已经放进来的不要再传。 */
export interface AppCenterWorkOption {
  readonly id: string
  readonly title: string
  readonly icon: IconName
  /** 还没做完的列出来，但不能选。 */
  readonly finished: boolean
}

export interface AppCenterWorks {
  readonly added: ReadonlyArray<AppCenterWork>
  readonly recent: ReadonlyArray<AppCenterWorkOption>
}

export interface AppCenterPageProps {
  /** 跟接口里的同名字段一个意思。变了（换账号）就不再管之前没做完的动作。 */
  readonly sessionRevision: number
  readonly apps: LoadState<ReadonlyArray<AppCenterItem>>
  readonly attention?: Readonly<Partial<Record<AppCenterAppId, AppAttention>>>
  readonly works: LoadState<AppCenterWorks>
  onReloadApps(): void
  onReloadWorks(): void
  onOpenApp(appId: AppCenterAppId): void
  onOpenWork(workId: string): void
  onSetInMyApps(appId: AppCenterAppId, inMyApps: boolean): MaybePromise<HostActionResult>
  onSetWorkInSidebar(workId: string, inSidebar: boolean): MaybePromise<HostActionResult>
  onAddWork(workId: string): MaybePromise<HostActionResult>
  /** 只是从应用中心拿掉，不删作品本身。 */
  onRemoveWork(workId: string): MaybePromise<HostActionResult>
  onNotify(toast: ToastMessage): void
}
