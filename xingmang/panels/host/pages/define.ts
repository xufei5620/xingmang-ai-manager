import { createElement, type ComponentType, type ReactElement } from 'react'
import type { FeatureId, OpenFeatures, SidebarPageId } from '../../app/features'
import type { DesktopPlatform, SidebarEntry } from '../../app/types'
import type { BackTarget } from '../../ui/BackButton'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApis } from '../bridge'
import type { ChatSession, ChatSessionState } from '../chat/chat-session'

export type UiDomainId = Extract<keyof UiDomainApis, string>

export interface HostPageProps<TDomain extends UiDomainId = UiDomainId> {
  /**
   * 绑在这一次登录上的领域接口。换了账号，旧的这份再发请求一律回 `ACCOUNT_SWITCHED`。
   * 同一个人续期时会换成新的一份：读数据、订阅的 effect 把它写进依赖。
   */
  readonly domains: Pick<UiDomainApis, TDomain>
  readonly signedIn: boolean
  readonly dark: boolean
  readonly platform: DesktopPlatform
  readonly openFeatures: OpenFeatures
  showToast(message: ToastMessage): void
  navigate(id: SidebarPageId): void
  /** 首页和对话页用的那一份对话。要在自己页面里摆对话的（智能编程）用它，不另建一份。 */
  readonly chat?: ChatSession | null
  readonly chatState?: ChatSessionState
  /** 上一页是哪里。左侧栏收成图标的页面，左上角的返回用它。 */
  readonly back?: BackTarget
}

export interface HostPageDefinition<TDomain extends UiDomainId = UiDomainId> {
  readonly id: FeatureId
  /** 要用到的领域。有一个没接通，入口就不显示。 */
  readonly requires: readonly TDomain[]
  /** 左侧栏里的名字和图标。入口在别处（充值、消息、AI 智能体）的不写。 */
  readonly entry?: Pick<SidebarEntry, 'label' | 'icon'>
  /** 进到应用里面、左侧栏收成图标的页面写 true。 */
  readonly insideApp?: boolean
  readonly Page: ComponentType<HostPageProps<TDomain>>
}

/** 登记以后的样子：公用部分只管把当前登录的领域接口交进来，页面用哪几个领域已经核对过了。 */
export interface HostPage extends Pick<HostPageDefinition, 'id' | 'entry' | 'insideApp'> {
  readonly requires: readonly string[]
  render(props: HostPageProps): ReactElement
}

export function defineHostPage<TDomain extends UiDomainId>(definition: HostPageDefinition<TDomain>): HostPage {
  return {
    ...definition,
    render: (props) => createElement(definition.Page, props),
  }
}

/** 页面登记了、要用的领域也都接通了，才算开放。 */
export function readyHostPages(pages: Iterable<HostPage>, readyDomains: readonly string[]): HostPage[] {
  return [...pages].filter(({ requires }) => requires.every((id) => readyDomains.includes(id)))
}
