import { createElement, type ComponentType, type ReactElement } from 'react'
import type { FeatureId, OpenFeatures, SidebarAppId, SidebarPageId } from '../../app/features'
import { sidebarApps, sidebarEntries } from '../../app/navigation'
import type { DesktopPlatform, SidebarEntry } from '../../app/types'
import type { BackTarget } from '../../ui/BackButton'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApis } from '../bridge'
import type { WorksView } from '../works/use-works'
import type { ChatSession, ChatSessionState } from '../chat/chat-session'
import type { TeamworkEntrance } from './teamwork/TeamworkStart'

export type UiDomainId = Extract<keyof UiDomainApis, string>

export interface HostPageProps<TDomain extends UiDomainId = UiDomainId> {
  /**
   * 绑在这一次登录上的领域接口。换了账号，旧的这份再发请求一律回 `ACCOUNT_SWITCHED`。
   * 同一个人续期时会换成新的一份：读数据、订阅的 effect 把它写进依赖。
   */
  readonly domains: Pick<UiDomainApis, TDomain>
  /**
   * 认人用的。同一个人一直是同一个，续上登录也不变；换了人、退出过，就是新的一个。
   * 换一页再回来要还在的（写到一半的字），用它当 WeakMap 的键存着，换人时自己就没了。
   */
  readonly accountScope: object
  readonly signedIn: boolean
  readonly dark: boolean
  readonly platform: DesktopPlatform
  readonly openFeatures: OpenFeatures
  /** 从别处点开某一条时是它的编号，例如历史对话里的一组分工。没有就是 null。 */
  readonly openedId: string | null
  readonly back: BackTarget
  showToast(message: ToastMessage): void
  navigate(id: SidebarAppId): void
  /** 把一段话放进首页输入框并回到首页，由客户自己看过再发。写了一半的话还在，接在后面。 */
  fillComposer(text: string): void
  /** 装完要重启电脑才能用的那颗按钮。有事没做完时由主进程先问。没接通时没有，按钮就不显示。 */
  restartComputer?(): void
  /** 打开某一条对话。对话页接上以前没有，页面先带客户去历史对话。 */
  openConversation?(conversationId: string): void
  /** 首页和对话页用的那一份对话。要在自己页面里摆对话的（智能编程）用它，不另建一份。 */
  readonly chat?: ChatSession | null
  readonly chatState?: ChatSessionState
  /** 客户自己的作品，跟左侧栏用同一份。这一块没接通时是 null。 */
  readonly works?: WorksView | null
  /** 开一组新的分工、打开做过的。分工没接通时没有。 */
  readonly teamworkEntrance?: TeamworkEntrance
}

export interface HostPageDefinition<TDomain extends UiDomainId = UiDomainId> {
  readonly id: FeatureId
  /** 要用到的领域。有一个没接通，入口就不显示。 */
  readonly requires: readonly TDomain[]
  /** 左侧栏里的名字和图标。入口在别处（充值、消息、AI 智能体）的不写。 */
  readonly entry?: Pick<SidebarEntry, 'label' | 'icon'>
  /** 进到应用里面、左侧栏收成图标的页面写 true。 */
  readonly insideApp?: boolean
  /** 顶上铺着大图的页面写 true，窗口按钮换成浅色。 */
  readonly overHero?: boolean
  /** 跟账号没关系、没登录也用得了的写 true：登录还没恢复时照样打得开。用到的方法在主进程那边都要是 `login: 'optional'`。 */
  readonly worksSignedOut?: boolean
  readonly Page: ComponentType<HostPageProps<TDomain>>
}

/** 登记以后的样子：公用部分只管把当前登录的领域接口交进来，页面用哪几个领域已经核对过了。 */
export interface HostPage extends Pick<HostPageDefinition, 'id' | 'entry' | 'insideApp' | 'overHero' | 'worksSignedOut'> {
  readonly requires: readonly string[]
  render(props: HostPageProps): ReactElement
}

export function defineHostPage<TDomain extends UiDomainId>(definition: HostPageDefinition<TDomain>): HostPage {
  return {
    ...definition,
    render: (props) => createElement(definition.Page, props),
  }
}

// `import *` 按导出名的字母排，跟登记的先后无关，所以左侧栏的先后照界面自己那张表。
const pageOrder: readonly string[] = [...sidebarEntries, ...sidebarApps].map(({ id }) => id)

function orderOf({ id }: HostPage): number {
  const index = pageOrder.indexOf(id)
  return index < 0 ? pageOrder.length : index
}

/** 页面登记了、要用的领域也都接通了，才算开放。先后跟左侧栏设计的一样。 */
export function readyHostPages(pages: Iterable<HostPage>, readyDomains: readonly string[]): HostPage[] {
  return [...pages]
    .filter(({ requires }) => requires.every((id) => readyDomains.includes(id)))
    .sort((left, right) => orderOf(left) - orderOf(right))
}
