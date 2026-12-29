import type { MarkStatus } from '../../ui/marks'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

export interface ColumnTool {
  id: string
  name: string
  logo: ProviderLogoName
  /** 这个工具里最急的一件，换工具的菜单里看得到。 */
  status?: MarkStatus
  /** 里面有新回答，还没点开看过。 */
  unread?: boolean
}

/** 行尾的记号照这个先后只亮一个。说不准的不给，不猜。 */
export interface TalkMarks {
  status?: MarkStatus
  /** 正在原版里开着。 */
  openInNativeApp?: boolean
  /** 有新回答，还没点开看过。 */
  unread?: boolean
}

export interface ToolConversation extends TalkMarks {
  id: string
  title: string
  updatedAt: string
  /** 在哪个文件夹里。没选文件夹的不给。 */
  projectName?: string
}

export interface ToolProject {
  id: string
  name: string
  /** 上一层文件夹。有同名的项目才给，写在名称后面。 */
  parentName?: string
  /** 完整位置，停在这一行上时写出来。 */
  path?: string
  /** 没选文件夹的那些对话，不是真的文件夹，没有菜单。 */
  loose?: boolean
  /** 归组没读到，不知道是哪个项目，什么都改不了，也没有菜单。 */
  unsorted?: boolean
  /** 文件夹现在用不了：移走了、改名了，或者认不出还是不是原来那个。 */
  missing?: boolean
  pinned?: boolean
  /** 最近用过的在前，可能还没读全。 */
  conversations: ReadonlyArray<ToolConversation>
  total: number
  /** 正在读没读下来的那些。读不到就放下，界面上还能再点。 */
  loadingRest?: boolean
  /** 没读下来的那些里最急的一件。都读下来了就不用给。 */
  status?: MarkStatus
}

export type ConversationOrder = 'project' | 'time'

export type ToolConversations =
  | { status: 'loading' }
  | { status: 'failed'; problem?: string }
  | {
      status: 'ready'
      /** 后来再读没读成，列着的还是上一次的。没说原因时是空的。 */
      problem?: string
      /** 置顶的只在最上面列一次，下面不再重复。 */
      pinned: ReadonlyArray<ToolConversation>
      projects: ReadonlyArray<ToolProject>
      /** 按时间排的，不分文件夹。 */
      recent: ReadonlyArray<ToolConversation>
      hasMoreRecent?: boolean
    }

/** 没给的那几样不显示，不留着点了没反应。 */
export interface ToolColumnActions {
  onSwitchTool(id: string): void
  onStart(): void
  onOpen(conversationId: string): void
  onShowAll(): void
  onReload(): void
  onOrderChange(order: ConversationOrder): void
  /** 每改一个字叫一次，空的就是不找了。结果从 `found` 传回来。 */
  onSearch(text: string): void
  onLoadMoreRecent?(): void
  onOpenNativeApp?(): void
  onRename?(id: string, title: string): void
  onPin?(id: string, pinned: boolean): void
  onOpenInNativeApp?(id: string): void
  onExport?(id: string): void
  /** 确认框由这一栏给，点了确认才叫。 */
  onRemove?(id: string): void
  /** 文件夹里还有没读下来的，点开“其余”时叫。 */
  onLoadProject?(projectId: string): void
  /** 展开了、点开菜单了，客户正要用到它。 */
  onLookAtProject?(projectId: string): void
  onStartInProject?(projectId: string): void
  onOpenFolder?(projectId: string): void
  /** 文件夹不在了，重新指一个。 */
  onChooseFolder?(projectId: string): void
  /** 只改显示的名字，不改电脑上的文件夹。null 是用回文件夹自己的名字。 */
  onRenameProject?(projectId: string, name: string | null): void
  onPinProject?(projectId: string, pinned: boolean): void
  onRemoveProject?(projectId: string): void
}
