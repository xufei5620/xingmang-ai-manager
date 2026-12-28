import type { ReactNode, RefObject } from 'react'
import type { OpenFeatures } from '../app/features'
import type { MessageItem } from '../app/MessagesPanel'
import type { DesktopPlatform, SidebarAccount, SidebarNotice, SidebarProps } from '../app/types'
import type { WindowActions } from '../app/WindowControls'
import type { ComposerProps } from '../pages/home/Composer'
import type { ComposerAttachment, HeroScene, VoiceInputState } from '../pages/home/types'
import type { BackTarget } from '../ui/BackButton'
import type { ToastMessage, useToast } from '../ui/Toast'

/** 外壳这一层的样子，每一页的画面都能用。 */
export interface ShellLook {
  theme?: 'light' | 'dark'
  account?: SidebarAccount
  /** 刚注册的客户，铃铛上没有红点。首页也没有作品的，写在 `useHome` 里。 */
  newCustomer?: boolean
  /** 左侧栏各入口的待处理件数，界面稿里有数字的那几张才写，数字在 `fixtures/shell.ts` 的 `sampleCounts`。 */
  counts?: SidebarProps['counts']
  /** 铃铛里的消息，不写就是平时那几条。 */
  messages?: ReadonlyArray<MessageItem>
  notice?: SidebarNotice
  /** 窗口顶上那一行公告，不写就空着。 */
  news?: string
  /** 下好的新版本，不写就没有“重启更新”。 */
  updateVersion?: string
  /** 不写就是全部开放。 */
  openFeatures?: OpenFeatures
  /** 打开画面以后依次点哪些按钮，按它们的读屏名字或字找。 */
  open?: string | ReadonlyArray<string>
  /** 软件一打开就在的弹窗，不是点出来的。 */
  dialog?: 'announcement' | 'search' | 'new-conversation' | 'relogin'
  /** 一打开就在的面板：账号在左下角，消息在右上角。 */
  panel?: 'account' | 'messages'
  pageFailed?: boolean
  toast?: ToastMessage
}

/** 首页和它的输入框。输入框也用在“新建对话”弹窗里，所以由外壳那一层画，不放在首页自己的文件里。 */
export interface HomeLook {
  scene?: Partial<HeroScene>
  text?: string
  attachments?: ReadonlyArray<ComposerAttachment>
  folderId?: string
  voice?: VoiceInputState
  desktopControl?: ComposerProps['desktopControl']
  providerId?: string
  /** 首页在某种状态下多出来的东西，例如安装进度、升级提示。当 hook 调用，状态放在自己的文件里。 */
  useHome?(context: { platform: DesktopPlatform; agentsRef: RefObject<HTMLButtonElement | null>; goTo(pageId: string): void }): HomeExtras
}

export interface HomeExtras {
  account?: SidebarAccount
  /** 刚注册的客户，还没有作品和消息。 */
  newCustomer?: boolean
  composerPerch?: ReactNode
  composerFooter?: ReactNode
  sample?: { label: string; onRemove(): void }
  /** 离开首页以后左侧栏“AI 智能体”上的记号。 */
  agentsMark?: ReactNode
  /** 指着“AI 智能体”的提示，有它时那一行高亮。 */
  agentsNotice?: ReactNode
}

/** 画一页时能用到的东西。页面自己的示例数据和状态放在自己的文件里，不往这里加。 */
export interface PreviewContext {
  platform: DesktopPlatform
  theme: 'light' | 'dark'
  openFeatures: OpenFeatures
  windowActions: WindowActions
  toast: ReturnType<typeof useToast>['toast']
  onToastDismiss(): void
  notify(message: ToastMessage): void
  /** 还没做的动作都接这个。 */
  notYet(): void
  /** 去别的页面，用那一页的 `id`；还没做就提示一句。 */
  goTo(pageId: string): void
  /** 左侧栏里有哪几个应用。应用中心的“添加到侧边栏”改它。 */
  pinnedAppIds: ReadonlyArray<string>
  onPinnedAppsChange(ids: ReadonlyArray<string>): void
  /** 交给 `PageHeader` 或 `AppLayout`，写着回到哪里。 */
  back: BackTarget
  /** 设置和盖在上面的页面用它关掉自己。 */
  close(): void
  /** 整个换到另一张画面，例如登录成功后进首页；空字符串就是首页。 */
  restart(scenario: string, toast?: ToastMessage): void
}

/**
 * main：换掉主面板，左侧栏还在。
 * settings：设置弹窗里的一页，只画右边的内容，外框和左边一列由预览给；`id` 用 `app/settings.ts` 里的编号。
 * over：盖在当前页面上，例如一个大弹窗。
 * settings 和 over 底下垫的是首页，画面要写 `scene` 钉住大图。
 * window：占住整个窗口，窗口按钮和提示条由它自己放，例如登录。
 */
export type PreviewPlace = 'main' | 'settings' | 'over' | 'window'

export interface PreviewScenario extends ShellLook, HomeLook {
  /** 下面三项不写就是首页。 */
  pageId?: string
  place?: PreviewPlace
  draw?(context: PreviewContext): ReactNode
}

/** `pages/` 里每个文件默认导出的东西，用 `definePreviewPage` 拼。 */
export interface PreviewPage {
  id?: string
  place?: PreviewPlace
  /** 停在这一页时左边亮哪一项，不写就是 `id`。例如一段对话亮的是历史对话，开发票亮的是设置里的订单发票。 */
  highlightId?: string
  /** 左侧栏收成图标的页面，例如打开的作品。左侧栏里本来就有的应用不用写。 */
  insideApp?: boolean
  /** 从别处点进来时画什么。 */
  enter?(context: PreviewContext): ReactNode
  scenarios: Readonly<Record<string, PreviewScenario>>
}

interface PreviewPageParts<Data> {
  /** 左侧栏和搜索里有这一页的，用同一个编号，点过去就是它。 */
  id: string
  place: PreviewPlace
  highlightId?: string
  insideApp?: boolean
  /** 从别处点进来时用的示例数据；画面没写自己的 `data` 时也用它。 */
  data: Data
  /** 键是界面稿里的画面名。 */
  scenarios: Readonly<Record<string, ShellLook & HomeLook & { data?: Data }>>
  /** 要记状态就在自己的文件里写成一个组件，在这里返回它。 */
  draw(data: Data, context: PreviewContext): ReactNode
}

export function definePreviewPage<Data>({ id, place, highlightId, insideApp, data: usual, scenarios, draw }: PreviewPageParts<Data>): PreviewPage {
  return {
    id,
    place,
    insideApp,
    highlightId,
    enter: (context) => draw(usual, context),
    scenarios: Object.fromEntries(Object.entries(scenarios).map(([name, { data = usual, ...look }]) => (
      [name, { ...look, pageId: id, place, draw: (context: PreviewContext) => draw(data, context) }]
    ))),
  }
}
