import { Fragment, useEffect, useState, type ReactNode } from 'react'
import type { AccountCapabilities, AccountDomainService, AccountSessionSnapshot } from '../../../core/account-contract'
import { SettingsDialog } from '../../app/SettingsDialog'
import type { SettingMatch } from '../../app/settings-search'
import { settingsSearch } from '../../app/settings-search-context'
import { settingsSections, type SettingsSectionId } from '../../app/settings'
import { settingsRequest } from '../page-request'
import type { UnsavedWork } from '../unsaved-work'
import { settle } from './use-loaded'
import { SettingsDrafts } from './local/settings-drafts'
import { availableSettingsPages, findSettingsPage, settingsFeatures, type HostSettingsPage, type HostSettingsProps, type SettingsIntent } from './define'

const sectionFeatures = new Set(Object.values(settingsSections).map(({ feature }) => feature))

const profileOptions = ['supportsChangePassword', 'supportsRememberLogin', 'supportsDisplayNameUpdate', 'supportsLoginDevices'] as const

/** 只传设置的可见性和这次要定位的条目。读取本机登录快照，不查账号资料、设备列表或账单。 */
export function HostSettingsSearch({ account, children }: { account?: AccountDomainService; children: ReactNode }) {
  const [requested, setRequested] = useState<SettingMatch | null>(null)
  const [hidden, setHiddenPreferences] = useState<readonly string[]>([])
  const [usageConversations, setUsageConversations] = useState(false)
  const [capabilities, setCapabilities] = useState<AccountCapabilities | null>(null)
  const [authenticated, setAuthenticated] = useState(false)
  useEffect(() => {
    if (!account) return
    let current = true
    function applySession(session: AccountSessionSnapshot | null) {
      setCapabilities(session?.capabilities ?? null)
      setAuthenticated(session?.authenticated ?? false)
    }
    const unsubscribe = account.subscribe((event) => {
      if (event.type !== 'session-changed' && event.type !== 'session-expired' && event.type !== 'account-scope-reset') return
      setUsageConversations(false)
      if (event.type === 'account-scope-reset' && event.lease !== null) return
      current = false
      applySession(event.type === 'session-changed' ? event.session : null)
      setRequested(null)
    })
    void settle(() => account.getSession()).then((result) => {
      if (current && result.ok) applySession(result.data)
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [account])
  const unavailable = new Set([...hidden, ...profileOptions.filter((key) => !capabilities?.[key])])
  // 断网恢复登录时账号能力仍在，全局搜索也没有设置页的范围限制。
  if (!authenticated) unavailable.add('terms')
  // 只有打开过用量页、确认这次登录能按对话查看，才列出切换项。搜索本身不请求用量。
  if (!usageConversations) unavailable.add('supportsConversations')
  if (!capabilities?.supportsChangePassword && !capabilities?.supportsRememberLogin) unavailable.add('security')
  function request(match: SettingMatch | null) {
    if (match) settingsRequest.ask(match.section)
    setRequested(match)
  }
  return <settingsSearch.Provider value={{ requested, request, unavailable, setHiddenPreferences, setUsageConversations }}>{children}</settingsSearch.Provider>
}

export interface OpenSettings {
  readonly section: SettingsSectionId
  readonly intent: SettingsIntent | null
  /** 每次打开都不一样，同一页带着新的东西再打开时重新来过。 */
  readonly key: number
}

interface HostSettingsDialogProps extends Omit<HostSettingsProps, 'intent'> {
  readonly unsaved: UnsavedWork
  readonly pages: readonly HostSettingsPage[]
  readonly open: OpenSettings
  readonly authenticated: boolean
  readonly accountName: string
  readonly accountAvatarUrl?: string
  /** 换了人整页重来，上一个人的内容不留在屏幕上。 */
  readonly accountKey: string
  onEditingChange(editing: boolean): void
  onClose(): void
}

export function HostSettingsDialog({ pages: readyPages, open, authenticated, accountName, accountAvatarUrl, accountKey, onEditingChange, onClose, ...props }: HostSettingsDialogProps) {
  const pages = availableSettingsPages(readyPages, authenticated)
  const page = findSettingsPage(pages, open.section)
  if (!page) return null
  // 充值可能只开了页面、设置里还没有那一页：左边不列点了没反应的。
  const inSettings = new Set(settingsFeatures(pages))
  const sections = Object.assign(new Set([...props.openFeatures].filter((feature) => inSettings.has(feature) || !sectionFeatures.has(feature))), {
    settingsSections: new Set(pages.map(({ section }) => section)),
    unavailableSettings: props.openFeatures.unavailableSettings,
  })
  return (
    <SettingsDrafts
      key={accountKey}
      onEditingChange={onEditingChange}
      trackSettingsDraft={props.unsaved.trackSettingsDraft}
      onResumeNickname={() => props.openSection('profile')}
      onResumeInstructions={open.section === 'conversation' ? undefined : () => props.openSection('conversation')}
      inProfile={open.section === 'profile'}
    ><SettingsDialog
      section={open.section}
      openFeatures={sections}
      onlySections={authenticated ? undefined : new Set(pages.map(({ section }) => section))}
      account={{ name: accountName, avatarUrl: accountAvatarUrl }}
      onOpen={(section, target) => {
        // 同页搜索只需移动高亮。重新打开充值页会丢掉已选档位、自填金额和支付方式。
        if (target && section === 'recharge' && open.section === section) return
        props.openSection(section)
      }}
      onInvite={() => props.navigate('invite')}
      onClose={onClose}
    >
      <Fragment key={`${accountKey}:${open.key}`}>{page.render({ ...props, intent: open.intent })}</Fragment>
    </SettingsDialog></SettingsDrafts>
  )
}
