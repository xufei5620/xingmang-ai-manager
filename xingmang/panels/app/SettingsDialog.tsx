import { useState, type KeyboardEvent, type ReactNode } from 'react'
import emptyBird from '../assets/illustrations/empty-bird.png'
import { Avatar } from '../ui/Avatar'
import { IconButton } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'
import { ScrollArea } from '../ui/ScrollArea'
import type { OpenFeatures } from './features'
import { isSettingsSectionOpen, matchSettings, settingsSections, type SettingsSectionId } from './settings'

interface SettingsDialogProps {
  section: SettingsSectionId
  openFeatures: OpenFeatures
  /** 只列这几页。不写就是开放了的都列。 */
  onlySections?: ReadonlySet<SettingsSectionId>
  account: { name: string, avatarUrl?: string }
  onOpen(section: SettingsSectionId): void
  onInvite(): void
  onClose(): void
  /** 右边那一页，最外层是 `SettingsPage`。 */
  children: ReactNode
}

const fullWidth = 1140
const navigationWidth = 236

/** 换页时外框不重画，只换右边，所以每一页只画自己的内容。 */
export function SettingsDialog({ section, openFeatures, onlySections, account, onOpen, onInvite, onClose, children }: SettingsDialogProps) {
  const [query, setQuery] = useState('')
  const everything = matchSettings(openFeatures, '', onlySections)
  const matches = matchSettings(openFeatures, query, onlySections)
  const profileOpen = isSettingsSectionOpen('profile', openFeatures) && (onlySections?.has('profile') ?? true)
  // 只开放了一页时，左边一列就剩一个点了没变化的按钮，不如不画。
  const navigable = profileOpen || everything.groups.flatMap(({ ids }) => ids).length > 1

  /** 搜索框里有字时，第一次 Esc 清掉字，第二次才关设置。 */
  function clearSearch(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || query === '') return
    event.stopPropagation()
    setQuery('')
  }

  return (
    <Dialog label="设置" width={navigable ? fullWidth : fullWidth - navigationWidth} className="xm-settings" closeOnScrim onClose={onClose}>
      {navigable && (
        <nav className="xm-settings-nav" aria-label="设置">
          <ScrollArea>
            {profileOpen && (
              <button type="button" className="xm-settings-account" aria-current={section === 'profile' ? 'page' : undefined} onClick={() => onOpen('profile')}>
                <Avatar name={account.name} size={40} imageUrl={account.avatarUrl} />
                <span><b>{account.name}</b><small>{settingsSections.profile.label}</small></span>
                <Icon name="chevron-right" size={16} />
              </button>
            )}
            <label className="xm-settings-search">
              <Icon name="search" size={17} />
              <input placeholder="搜索设置" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={clearSearch} />
            </label>
            {matches.invite && (
              <button type="button" className="xm-nav-item" onClick={onInvite}>
                <Icon name="gift" size={18} /><span className="xm-spacer">邀请好友</span><Icon name="arrow-up-right" size={15} />
              </button>
            )}
            {matches.groups.map(({ title, ids }) => (
              <div key={title} role="group" aria-label={title}>
                <div className="xm-settings-group">{title}</div>
                {ids.map((id) => (
                  <button key={id} type="button" className="xm-nav-item" aria-current={id === section ? 'page' : undefined} onClick={() => onOpen(id)}>
                    <Icon name={settingsSections[id].icon} size={18} />{settingsSections[id].label}
                  </button>
                ))}
              </div>
            ))}
            {matches.groups.length === 0 && !matches.invite && <div className="xm-settings-empty"><img src={emptyBird} alt="" /><span>没有相关设置</span></div>}
          </ScrollArea>
        </nav>
      )}
      <IconButton className="xm-settings-close" icon="x" label="关闭" title="关闭 Esc" iconSize={19} onClick={onClose} />
      {/* 换页时回到最上面。 */}
      <div key={section} className="xm-settings-content"><ScrollArea>{children}</ScrollArea></div>
    </Dialog>
  )
}

interface SettingsPageProps {
  section: SettingsSectionId
  /** 标题右边的按钮或切换。 */
  actions?: ReactNode
  children: ReactNode
}

export function SettingsPage({ section, actions, children }: SettingsPageProps) {
  return (
    <>
      <header className="xm-settings-header"><h1>{settingsSections[section].label}</h1>{actions}</header>
      <div className="xm-settings-body">{children}</div>
    </>
  )
}
