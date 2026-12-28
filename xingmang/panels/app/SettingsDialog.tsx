import { useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import emptyBird from '../assets/illustrations/empty-bird.png'
import { Avatar } from '../ui/Avatar'
import { IconButton } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'
import { ScrollArea } from '../ui/ScrollArea'
import type { OpenFeatures } from './features'
import { isSettingsSectionOpen, matchSettings, settingsSections, type SettingsSectionId } from './settings'
import { matchSettingTargets, type SettingMatch } from './settings-search'
import { settingsSearch, settingTarget } from './settings-search-context'

interface SettingsDialogProps {
  section: SettingsSectionId
  openFeatures: OpenFeatures
  /** 只列这几页。不写就是开放了的都列。 */
  onlySections?: ReadonlySet<SettingsSectionId>
  initialTarget?: SettingMatch
  account: { name: string, avatarUrl?: string }
  onOpen(section: SettingsSectionId, target?: SettingMatch): void
  onInvite(): void
  onClose(): void
  /** 右边那一页，最外层是 `SettingsPage`。 */
  children: ReactNode
}

const fullWidth = 1140
const navigationWidth = 236

/** 换页时外框不重画，只换右边，所以每一页只画自己的内容。 */
export function SettingsDialog({ section, openFeatures, onlySections, initialTarget, account, onOpen, onInvite, onClose, children }: SettingsDialogProps) {
  const [query, setQuery] = useState('')
  const search = useContext(settingsSearch)
  const [target, setTarget] = useState(initialTarget ?? search.requested)
  useEffect(() => {
    if (search.requested) search.request(null)
  }, [search])
  useEffect(() => {
    if (target && target.section !== section) setTarget(null)
  }, [section, target])
  const results = matchSettingTargets(openFeatures, query, search.unavailable, onlySections)
  const everything = matchSettings(openFeatures, '', onlySections)
  const { invite } = matchSettings(openFeatures, query, onlySections)
  const profileOpen = isSettingsSectionOpen('profile', openFeatures) && (onlySections?.has('profile') ?? true)
  // 只开放了一页时，左边一列就剩一个点了没变化的按钮，不如不画。
  const navigable = profileOpen || everything.groups.flatMap(({ ids }) => ids).length > 1

  function select(id: SettingsSectionId, match?: SettingMatch) {
    setQuery('')
    setTarget(match ?? null)
    onOpen(id, match)
  }

  /** 搜索框里有字时，第一次 Esc 清掉字，第二次才关设置。 */
  function searchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !query) return
    if (event.key === 'Enter' && !event.repeat) {
      event.preventDefault()
      if (results[0]) return select(results[0].section, results[0])
      if (invite) onInvite()
      return
    }
    if (event.key !== 'Escape') return
    event.stopPropagation()
    setQuery('')
  }

  return (
    <Dialog label="设置" width={navigable ? fullWidth : fullWidth - navigationWidth} className="xm-settings" closeOnScrim onClose={onClose}>
      {navigable && (
        <nav className="xm-settings-nav" aria-label="设置">
          <ScrollArea>
            {profileOpen && (
              <button type="button" className="xm-settings-account" aria-current={section === 'profile' ? 'page' : undefined} onClick={() => select('profile')}>
                <Avatar name={account.name} size={40} imageUrl={account.avatarUrl} />
                <span><b>{account.name}</b><small>{settingsSections.profile.label}</small></span>
                <Icon name="chevron-right" size={16} />
              </button>
            )}
            <label className="xm-settings-search">
              <Icon name="search" size={17} />
              <input placeholder="搜索设置" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={searchKey} />
            </label>
            {invite && (
              <button type="button" className="xm-nav-item" onClick={onInvite}>
                <Icon name="gift" size={18} /><span className="xm-spacer">邀请好友</span><Icon name="arrow-up-right" size={15} />
              </button>
            )}
            {results.map((match) => (
              <button key={`${match.section}:${match.label}`} type="button" className="xm-nav-item xm-setting-result" onClick={() => select(match.section, match)}>
                <Icon name={settingsSections[match.section].icon} size={18} /><span>{match.label}</span>
              </button>
            ))}
            {!query.trim() && everything.groups.map(({ title, ids }) => (
              <div key={title} role="group" aria-label={title}>
                <div className="xm-settings-group">{title}</div>
                {ids.map((id) => (
                  <button key={id} type="button" className="xm-nav-item" aria-current={id === section ? 'page' : undefined} onClick={() => select(id)}>
                    <Icon name={settingsSections[id].icon} size={18} />{settingsSections[id].label}
                  </button>
                ))}
              </div>
            ))}
            {query.trim() && !results.length && !invite && <div className="xm-settings-empty"><img src={emptyBird} alt="" /><span>没有相关设置</span></div>}
          </ScrollArea>
        </nav>
      )}
      <IconButton className="xm-settings-close" icon="x" label="关闭" title="关闭 Esc" iconSize={19} onClick={onClose} />
      {/* 换页时回到最上面。 */}
      <SettingsContent key={section} target={target?.section === section ? target : null}>{children}</SettingsContent>
    </Dialog>
  )
}

function findSetting(root: HTMLElement, match: SettingMatch): HTMLElement | null {
  if (match.selector) return root.querySelector(match.selector)
  const titles = root.querySelectorAll<HTMLElement>('.settings-row-text > span, .settings-heading > h2, .settings-theme-name, .rec-setting > span, .rec-heading')
  const title = [...titles].find((element) => element.textContent === match.label)
  return title?.closest<HTMLElement>('.settings-row, .settings-heading, [role="radio"], .rec-setting') ?? title ?? null
}

function SettingsContent({ target, children }: { target: SettingMatch | null; children: ReactNode }) {
  const view = useRef<HTMLDivElement>(null)
  const [missing, setMissing] = useState<SettingMatch | null>(null)
  useEffect(() => {
    const root = view.current
    if (!root || !target) return
    // 主程序的设置页会先画“正在读取”。只观察本页，拿到那一项就停；切页、关窗时一起取消。
    let hit: HTMLElement | null = null
    let timer: number | undefined
    const observer = new MutationObserver(locate)
    function locate() {
      if (!root || !target) return
      // 读完才知道有没有订阅、可开票的类型等。不要为了补齐搜索结果预先查账单。
      if (root.querySelector('.settings-page > .settings-card:only-child .settings-row-text [role="status"], .rec-skeleton')) return
      hit = findSetting(root, target)
      if (!hit) {
        // 页签后来由客户手动切换时，不让一次旧的搜索又把页面滚回去。
        observer.disconnect()
        if (!root.querySelector('[role="alert"]')) setMissing(target)
        return
      }
      setMissing(null)
      observer.disconnect()
      hit.scrollIntoView({ block: 'center', inline: 'nearest' })
      hit.classList.add('xm-setting-hit')
      timer = window.setTimeout(() => hit?.classList.remove('xm-setting-hit'), 2000)
    }
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    locate()
    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
      hit?.classList.remove('xm-setting-hit')
    }
  }, [target])
  return (
    <div className="xm-settings-content">
      <ScrollArea viewRef={view}>
        {target && missing === target && <p className="xm-setting-missing" role="status">本页当前没有显示“{target.label}”。</p>}
        <settingTarget.Provider value={target}>{children}</settingTarget.Provider>
      </ScrollArea>
    </div>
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
