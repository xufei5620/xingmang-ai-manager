import type { ReactNode } from 'react'
import type { AppCenterAppDescriptor, AppCenterAppId } from '../../../core/app-center-contract'
import type { WorkHistoryItem, WorkHistoryPage, WorkHistorySection } from '../../../core/works-contract'
import type { IconName } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import type { HostActionFailure, HostActionResult, MaybePromise } from '../shared/host-action'
import type { LoadState } from '../shared/load-state'

export type AppCenterItem = Pick<AppCenterAppDescriptor, 'appId' | 'displayName' | 'availability' | 'inMyApps'>

/** 只报要客户处理的：等他确认、选择、回复的有几项，或者出了什么错。正常在跑的不报。 */
export type AppAttention =
  | { readonly kind: 'waiting'; readonly count: number }
  | { readonly kind: 'error'; readonly message: string }

export interface AppCenterWork {
  readonly id: string
  readonly title: string
  /** 网页里填的内容跟着作品走，移除就没了；图片、视频只是从这里拿掉。 */
  readonly kind: 'web' | 'image' | 'video'
  readonly inSidebar: boolean
  readonly icon: IconName
  readonly background: string
  /** 作品自己的预览图。没有就画底色和图标。 */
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
  /** 最近作品没读出来，跟“一个都没有”分开写。 */
  readonly recentUnavailable?: boolean
  readonly metadataUnavailable?: true
  /** 只有确定记录损坏时才有，只能用在这次读到的作品上。 */
  readonly metadataRecoveryId?: string
}

export interface WorkHistoryProps {
  readonly page: WorkHistoryPage
  /** 从找回提示进来时，把这一段移到眼前。平时搜索和翻页保留客户原来的焦点。 */
  readonly revealMedia?: boolean
  readonly query: string
  readonly busy: boolean
  readonly error?: string
  readonly detail?: { readonly item: WorkHistoryItem; readonly text?: string; readonly failed?: boolean }
  onList(section: WorkHistorySection, query: string, offset: number): void
  onOpen(item: WorkHistoryItem): void
  onClose(): void
  onCopy(text: string): void
  onContinue(text: string): void
}

export interface AppCenterPageProps {
  /** 跟接口里的同名字段一个意思。变了（换账号）就不再管之前没做完的动作。 */
  readonly sessionRevision: number
  readonly apps: LoadState<ReadonlyArray<AppCenterItem>>
  readonly attention?: Readonly<Partial<Record<AppCenterAppId, AppAttention>>>
  /** 作品那一块没接通时不给，整段都不显示。 */
  readonly works?: LoadState<AppCenterWorks>
  readonly history?: WorkHistoryProps
  onReloadApps(): void
  /** 不给就没有「重新读取」：这一块没起来，重读也没用。 */
  onReloadWorks?(): void
  /** 客户已经确认过可能重新看到删掉的作品。 */
  onRecoverMetadata?(recoveryId: string): MaybePromise<HostActionResult>
  onOpenApp(appId: AppCenterAppId): void
  /** 打开多 AI 分工。没接通时不给，就没有那张卡片。 */
  onOpenTeamwork?(): void
  onOpenWork(workId: string): void
  onSetInMyApps(appId: AppCenterAppId, inMyApps: boolean): MaybePromise<HostActionResult>
  onSetWorkInSidebar(workId: string, inSidebar: boolean): MaybePromise<HostActionResult>
  onAddWork(workId: string): MaybePromise<HostActionResult>
  /** 客户在系统窗口里挑一个网页文件或文件夹，抄一份放进来。没选就回 canceled。没有这个功能时不给。 */
  onImportPage?(from: 'file' | 'folder'): MaybePromise<{ readonly ok: true; readonly workId: string } | HostActionFailure>
  /** 页面已经问过客户了。 */
  onRemoveWork(workId: string): MaybePromise<HostActionResult>
  onNotify(toast: ToastMessage): void
}
