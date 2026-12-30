import { createElement, type ComponentType, type ReactElement } from 'react'
import type { AccountDomainService, BillingDomainService } from '../../../core/index'
import type { FeatureId } from '../../app/features'
import { settingsSectionIds, settingsSections, type SettingsSectionId } from '../../app/settings'
import type { UiDomainApis } from '../bridge'
import { hasFailedToStart, type HostPageProps, type UiDomainId } from '../pages/define'
import type { UnsavedWork } from '../unsaved-work'
import type { LocalAccountWork } from './running-tasks'

/** 从一页带到另一页的东西。只在那一页打开时用一次。 */
export type SettingsIntent =
  /** 上一单不能接着付了，把金额和方式先选好，让客户看过再付。 */
  | { readonly kind: 'prefill-topup'; readonly amount: number; readonly methodId: string }
  | { readonly kind: 'show-order'; readonly tradeNo: string }
  | { readonly kind: 'invoice-order'; readonly tradeNo: string }
  | { readonly kind: 'show-invoices' }
  | { readonly kind: 'show-disabled-keys' }
  /** 从首次说明点进来，开关能操作了才记作看过。 */
  | { readonly kind: 'reporting-notice' }

export interface HostSettingsProps<TDomain extends UiDomainId = UiDomainId> extends Pick<HostPageProps, 'dark' | 'platform' | 'openFeatures' | 'showToast' | 'navigate'> {
  /** 绑在这一次登录上的领域接口，规矩同 `HostPageProps.domains`。 */
  readonly domains: Pick<UiDomainApis, TDomain>
  /** 充值、订阅、订单还在最早的那份账单接口里。 */
  readonly billing: BillingDomainService
  /** 登录、资料、设备也在最早的那份账号接口里。 */
  readonly account: AccountDomainService
  /** 这次打开接好了的领域。`requires` 以外、有就用没有就算的，用之前先看这里。 */
  readonly readyDomains: readonly string[]
  /** 正在答的对话有几段。退出登录、重启更新会把它们停掉，要先说。 */
  readonly runningTaskCount: number
  readLocalWork?(): LocalAccountWork
  /** 还没存上的画布，退出登录就没了，要先存一次、再说。 */
  readonly unsaved: Pick<UnsavedWork, 'count' | 'save'>
  readonly intent: SettingsIntent | null
  openPrivacyPolicy?(): void
  openSupport?(): void
  openSection(section: SettingsSectionId, intent?: SettingsIntent): void
}

export interface HostSettingsDefinition<TDomain extends UiDomainId = UiDomainId> {
  readonly section: SettingsSectionId
  /** 要用到的领域。有一个没接通，左边就没有这一项；出错没起来的，这一项留着，右边说明怎么办。 */
  readonly requires: readonly TDomain[]
  /** 只管这台电脑、跟账号没关系的，没登录、没有网络时也打得开。用到的方法在主进程那边都要是 `login: 'optional'`。 */
  readonly worksSignedOut?: boolean
  readonly Page: ComponentType<HostSettingsProps<TDomain>>
}

export interface HostSettingsPage {
  readonly section: SettingsSectionId
  readonly unavailableSettings?: readonly string[]
  readonly failed?: boolean
  readonly requires: readonly string[]
  readonly worksSignedOut: boolean
  render(props: HostSettingsProps): ReactElement
}

export function defineSettingsPage<TDomain extends UiDomainId>(definition: HostSettingsDefinition<TDomain>): HostSettingsPage {
  const { section, requires, worksSignedOut = false, Page } = definition
  return { section, requires, worksSignedOut, render: (props) => createElement(Page, props) }
}

export function readySettingsPages(pages: Iterable<HostSettingsPage>, readyDomains: readonly string[]): HostSettingsPage[] {
  return [...pages].filter(({ requires }) => requires.every((id) => readyDomains.includes(id))).map((page) => {
    // 订单和隐私即使没有这些子功能也能打开。搜索不能把客户带到未开放的子页。
    if (page.section === 'privacy' && !readyDomains.includes('deviceData')) return { ...page, unavailableSettings: ['deviceData', 'storage'] }
    const optional = page.section === 'orders' ? 'invoice' : page.section === 'privacy' ? 'storage' : null
    return optional && !readyDomains.includes(optional) ? { ...page, unavailableSettings: [optional] } : page
  })
}

export function failedSettingsPages(pages: Iterable<HostSettingsPage>, readyDomains: readonly string[], failedDomains: readonly string[], explain: (section: SettingsSectionId) => ReactElement): HostSettingsPage[] {
  return [...pages]
    .filter(({ requires }) => hasFailedToStart(requires, readyDomains, failedDomains))
    .map((page) => ({ ...page, failed: true, render: () => explain(page.section) }))
}

/** 登录好之前能打开的那几页。 */
export function availableSettingsPages(pages: readonly HostSettingsPage[], authenticated: boolean): readonly HostSettingsPage[] {
  return authenticated ? pages : pages.filter(({ worksSignedOut }) => worksSignedOut)
}

export function settingsFeatures(pages: readonly HostSettingsPage[]): FeatureId[] {
  return pages.map(({ section }) => settingsSections[section].feature)
}

/** 只说“打开设置”时到哪一页：左边列在最前面的那一页，不看登记的先后。 */
export function firstSettingsPage(pages: readonly HostSettingsPage[]): HostSettingsPage | undefined {
  return settingsSectionIds.flatMap((id) => findSettingsPage(pages, id) ?? [])[0]
}

/** 点的是设置里的哪一页。别处的入口（左侧栏的充值）和设置里的名字对得上才算。 */
export function findSettingsPage(pages: readonly HostSettingsPage[], id: string): HostSettingsPage | undefined {
  return pages.find(({ section }) => section === id)
}
