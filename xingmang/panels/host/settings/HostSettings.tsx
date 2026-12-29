import { Fragment } from 'react'
import { SettingsDialog } from '../../app/SettingsDialog'
import { settingsSections, type SettingsSectionId } from '../../app/settings'
import { SettingsDrafts } from './local/settings-drafts'
import { availableSettingsPages, findSettingsPage, settingsFeatures, type HostSettingsPage, type HostSettingsProps, type SettingsIntent } from './define'

const sectionFeatures = new Set(Object.values(settingsSections).map(({ feature }) => feature))

export interface OpenSettings {
  readonly section: SettingsSectionId
  readonly intent: SettingsIntent | null
  /** 每次打开都不一样，同一页带着新的东西再打开时重新来过。 */
  readonly key: number
}

interface HostSettingsDialogProps extends Omit<HostSettingsProps, 'intent'> {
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
  const sections = new Set([...props.openFeatures].filter((feature) => inSettings.has(feature) || !sectionFeatures.has(feature)))
  return (
    <SettingsDrafts key={accountKey} onEditingChange={onEditingChange} onResumeInstructions={open.section === 'conversation' ? undefined : () => props.openSection('conversation')}><SettingsDialog
      section={open.section}
      openFeatures={sections}
      onlySections={authenticated ? undefined : new Set(pages.map(({ section }) => section))}
      account={{ name: accountName, avatarUrl: accountAvatarUrl }}
      onOpen={(section) => props.openSection(section)}
      onInvite={() => props.navigate('invite')}
      onClose={onClose}
    >
      <Fragment key={`${accountKey}:${open.key}`}>{page.render({ ...props, intent: open.intent })}</Fragment>
    </SettingsDialog></SettingsDrafts>
  )
}
