// 不要改这里。这一份抄自 xingmang/core/works-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** web 是能点能填的网页小工具，另外两种是生成出来的图片和视频。 */
export type WorkKind = 'web' | 'image' | 'video'

export type WorkHistorySection = 'conversation' | 'media' | 'canvas' | 'studio'

export interface WorkHistoryItem {
  /** 只对这次登录、这次读到的名单有效。图片和视频可凭它走 openWork，不加入侧栏。 */
  readonly id: string
  /** phrases、prompts 是 0.2.27 里自己存的「常用的话」和画布提示词，各只有一条，只能看和复制。 */
  readonly kind: 'conversation' | 'phrases' | 'image' | 'video' | 'canvas' | 'prompts' | 'studio'
  readonly title: string
  readonly preview: string
  /** offline 是素材文件夹那块硬盘没有接上，原件在不在说不准。 */
  readonly state: 'ready' | 'missing' | 'damaged' | 'offline'
}

export interface WorkHistoryQuery {
  /** 初次进页不指定，打开第一类有内容的记录。 */
  readonly section?: WorkHistorySection
  readonly query: string
  readonly offset: number
}

export interface WorkHistoryPage {
  readonly section: WorkHistorySection
  readonly counts: Readonly<Record<WorkHistorySection, number>>
  readonly items: readonly WorkHistoryItem[]
  readonly total: number
  readonly offset: number
  readonly limit: number
}

export interface AddedWork {
  /** 只在界面和主程序之间用的编号，不是本地路径。 */
  readonly id: string
  readonly title: string
  readonly kind: WorkKind
  readonly inSidebar: boolean
  /** 小预览图的地址。没有就画一块底色。 */
  readonly previewUrl?: string
}

export interface RecentWork {
  readonly id: string
  readonly title: string
  readonly kind: WorkKind
}

export interface WorksOverview {
  readonly added: readonly AddedWork[]
  /** 最近生成、还没放进应用中心的，新的在前。 */
  readonly recent: readonly RecentWork[]
  /** 最近生成的没读出来：放进来的照常能用，只是暂时没有可添加的。 */
  readonly recentUnavailable: boolean
  /** 部分作品的名字、标签或回收站记录读不到，暂时只列能确认的作品。 */
  readonly metadataUnavailable?: true
  /** 仅确认记录损坏时提供。只对这次登录和这一份记录有效。 */
  readonly metadataRecoveryId?: string
}

/** 作品那一层摆在主窗口里的位置，跟网页里量到的一样，单位是 CSS 像素。 */
export interface WorkViewBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type WorksErrorCode = 'NOT_FOUND' | 'BUSY' | 'TOO_MANY' | 'NOT_A_PAGE' | 'FAILED'

/** 光标在作品里时也管用的几个星芒快捷键，别的按键归作品自己；help、back 只有图片、视频作品才发。只说按了哪一个，网页里的东西一概不带。 */
export type WorkShortcut = 'settings' | 'search' | 'help' | 'back'

export type WorksDomainEvent = { readonly sessionRevision: number } & (
  | { readonly type: 'changed' }
  /** wantsInternet：网页里引用了网上的内容，在这里显示不出来，要告诉客户。 */
  | { readonly type: 'view'; readonly workId: string; readonly state: 'open'; readonly wantsInternet?: true }
  | { readonly type: 'view'; readonly workId: string; readonly state: 'failed'; readonly message: string }
  | { readonly type: 'shortcut'; readonly workId: string; readonly shortcut: WorkShortcut }
)

export interface WorksDomainService {
  getWorks(): Promise<UiResult<WorksOverview, WorksErrorCode>>
  /** 客户确认「照样显示」后保留坏记录，另起一份。原来在回收站的作品也可能重新出现。 */
  recoverMetadata(input: { readonly recoveryId: string }): Promise<UiResult<{ readonly recovered: true }, WorksErrorCode>>
  listHistory(input: WorkHistoryQuery): Promise<UiResult<WorkHistoryPage, WorksErrorCode>>
  /** 对话、画布、剪辑只读正文。原记录、素材和本地位置留在主程序。 */
  readHistory(input: { readonly id: string }): Promise<UiResult<{ readonly text: string }, WorksErrorCode>>
  /** 仅当前正在预览的旧图片、视频。系统选择另存的位置，取消时 saved 为 false。 */
  saveHistory(input: { readonly id: string }): Promise<UiResult<{ readonly saved: boolean }, WorksErrorCode>>
  addWork(input: { readonly workId: string }): Promise<UiResult<{ readonly workId: string }, WorksErrorCode>>
  /** 客户在系统的选择框里挑一个网页文件或网页文件夹，抄一份放进来。workId 为 null 表示没选。 */
  importPage(input: { readonly from: 'file' | 'folder' }): Promise<UiResult<{ readonly workId: string | null }, WorksErrorCode>>
  /** 从应用中心拿掉，在网页作品里填的内容一起删掉、找不回来，点之前要告诉客户。原来的图片、视频、网页文件都不动。 */
  removeWork(input: { readonly workId: string }): Promise<UiResult<{ readonly removed: true }, WorksErrorCode>>
  setInSidebar(input: { readonly workId: string; readonly inSidebar: boolean }): Promise<UiResult<{ readonly inSidebar: boolean }, WorksErrorCode>>
  /** 在隔离、断网的一层里打开。登记好就回，打开了没有走 view 事件。同一时间只开一个。 */
  openWork(input: { readonly workId: string; readonly bounds: WorkViewBounds; readonly visible: boolean }): Promise<UiResult<{ readonly opening: true }, WorksErrorCode>>
  /** 窗口大小变了、弹窗出来了：挪位置，或者先藏起来。placed 是 false 说明没有开着的作品了，要重新打开。 */
  placeWork(input: { readonly bounds: WorkViewBounds; readonly visible: boolean }): Promise<UiResult<{ readonly placed: boolean }, WorksErrorCode>>
  /** 弹窗要出来、作品要让开之前，截一张它这会儿的画面垫在原处。只在内存里，不落盘、不进日志；截不到、正在换账号时是 null。 */
  captureWork(): Promise<UiResult<{ readonly picture: string | null }, WorksErrorCode>>
  closeWork(): Promise<UiResult<{ readonly closed: true }, WorksErrorCode>>
  subscribe(listener: (event: WorksDomainEvent) => void): UiUnsubscribe
}
