import { Fragment } from 'react'
import { SettingsDialog } from '../../app/SettingsDialog'
import type { SettingsSectionId } from '../../app/settings'
import { SettingsDrafts } from './local/settings-drafts'
import { findSettingsPage, type HostSettingsPage, type HostSettingsProps, type SettingsIntent } from './define'

export interface OpenSettings {
  readonly section: SettingsSectionId
  readonly intent: SettingsIntent | null
  /** 每次打开都不一样，同一页带着新的东西再打开时重新来过。 */
  readonly key: number
}

interface HostSettingsDialogProps extends Omit<HostSettingsProps, 'intent'> {
  readonly pages: readonly HostSettingsPage[]
  readonly open: OpenSettings
  readonly accountName: string
  readonly accountAvatarUrl?: string
  /** 换了人整页重来，上一个人的内容不留在屏幕上。 */
  readonly accountKey: string
  onClose(): void
}

export function HostSettingsDialog({ pages, open, accountName, accountAvatarUrl, accountKey, onClose, ...props }: HostSettingsDialogProps) {
  const page = findSettingsPage(pages, open.section)
  if (!page) return null
  return (
    <SettingsDrafts key={accountKey}><SettingsDialog
      section={open.section}
      openFeatures={props.openFeatures}
      account={{ name: accountName, avatarUrl: accountAvatarUrl }}
      onOpen={(section) => props.openSection(section)}
      onInvite={() => props.navigate('invite')}
      onClose={onClose}
    >
      <Fragment key={`${accountKey}:${open.key}`}>{page.render({ ...props, intent: open.intent })}</Fragment>
    </SettingsDialog></SettingsDrafts>
  )
}
