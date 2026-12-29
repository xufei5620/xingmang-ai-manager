import { useContext, useRef, useState, type KeyboardEvent } from 'react'
import emptyBird from '../assets/illustrations/empty-bird.png'
import { classNames } from '../ui/class-names'
import { Dialog } from '../ui/Dialog'
import { Icon, type IconName } from '../ui/Icon'
import { isPageOpen, type OpenFeatures, type SidebarPageId } from './features'
import { settingsEntry } from './navigation'
import { settingsSections } from './settings'
import { matchSettingTargets, type SettingMatch } from './settings-search'
import { settingsSearch } from './settings-search-context'

export interface SearchEntry {
  id: string
  label: string
  icon: IconName
  /** 选中以后打开哪一页，那一页没开放就搜不到。对话写 history。 */
  page: SidebarPageId
  /** 名字里没有、但客户可能会搜的词。 */
  keywords?: string
  setting?: SettingMatch
}

const maximumResults = 7

function canSearchSettings(features: OpenFeatures): boolean {
  return features.settingsSections ? features.settingsSections.size > 0 : features.has('settings')
}

export function matchSearchEntries(allEntries: ReadonlyArray<SearchEntry>, openFeatures: OpenFeatures, query: string, unavailable: ReadonlySet<string> = new Set()): ReadonlyArray<SearchEntry> {
  const entries = allEntries.filter(({ page }) => page === 'settings' ? canSearchSettings(openFeatures) : isPageOpen(page, openFeatures))
  const wanted = query.trim().toLowerCase()
  if (!wanted) return entries.slice(0, maximumResults)
  const pages = entries.filter(({ label, keywords }) => label.toLowerCase().includes(wanted) || keywords?.toLowerCase().includes(wanted))
  // 保留明确的页面别名，例如搜“安装”仍然只到智能体。
  if (!canSearchSettings(openFeatures) || pages.some(({ keywords }) => keywords?.toLowerCase().split(' ').includes(wanted))) return pages.slice(0, maximumResults)
  // 主窗口传进来的是普通页面和对话，设置的入口单独挂在账号菜单里。
  if (wanted === settingsEntry.label && !pages.some(({ id }) => id === settingsEntry.id)) pages.unshift(settingsEntry)
  const settings: SearchEntry[] = matchSettingTargets(openFeatures, wanted, unavailable).map((setting) => ({
    id: `setting:${setting.section}:${setting.label.replaceAll(' ', '')}`,
    label: setting.label, page: 'settings', icon: settingsSections[setting.section].icon, setting,
  }))
  // 页面全名优先，但同名的历史对话再多也不能把设置淹没。
  const exact = pages.filter(({ id, label }) => !id.startsWith('conversation:') && label.toLowerCase() === wanted)
  return [...exact, ...settings, ...pages.filter((entry) => !exact.includes(entry))].slice(0, maximumResults)
}

export function describeSearch(openFeatures: OpenFeatures): string {
  const parts = ['页面', ...(canSearchSettings(openFeatures) ? ['设置'] : []), ...(openFeatures.has('history') ? ['对话'] : [])]
  return `搜索${parts.length > 2 ? `${parts[0]}、${parts.slice(1).join('和')}` : parts.join('和')}`
}

interface SearchDialogProps {
  entries: ReadonlyArray<SearchEntry>
  openFeatures: OpenFeatures
  onOpen(id: string, setting?: SettingMatch): void
  onClose(): void
}

export function SearchDialog({ entries, openFeatures, onOpen, onClose }: SearchDialogProps) {
  const [query, setQuery] = useState('')
  const [highlighted, setHighlighted] = useState(0)
  const search = useContext(settingsSearch)
  const destination = useRef<HTMLElement>(null)
  const matches = matchSearchEntries(entries, openFeatures, query, search.unavailable)
  const current = Math.min(highlighted, matches.length - 1)

  function choose(entry: SearchEntry, trigger: HTMLElement) {
    // 设置自己接管焦点，关掉后仍应回到叫出搜索的位置。
    const main = trigger.closest('.xm-app')?.querySelector('main')
    if (entry.page !== 'settings' && main) {
      // 只在换页时接一次焦点，不在正常 Tab 顺序里多停一次。
      main.tabIndex = -1
      main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true })
      destination.current = main
    }
    if (entry.setting) search.request(entry.setting)
    onOpen(entry.setting ? 'settings' : entry.id, entry.setting)
  }

  function chooseByKeyboard(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || matches.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlighted((current + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
    } else if (event.key === 'Enter') {
      const chosen = matches[current]
      if (!chosen) return
      // 打开结果时焦点可能立刻移到对话输入框，别让同一次回车再往草稿里插一行。
      event.preventDefault()
      if (!event.repeat) choose(chosen, event.currentTarget)
    }
  }

  return (
    <Dialog label="搜索" width={580} topPercent={13.34} className="xm-search" closeOnScrim returnFocus={destination} onClose={onClose}>
      <label className="xm-search-input">
        <Icon name="search" size={19} />
        <input
          data-autofocus
          role="combobox"
          aria-expanded
          aria-controls="xm-search-results"
          aria-activedescendant={matches[current] && `xm-search-${matches[current].id}`}
          placeholder={describeSearch(openFeatures)}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setHighlighted(0)
          }}
          onKeyDown={chooseByKeyboard}
        />
      </label>
      <div className="xm-search-results" id="xm-search-results" role="listbox" aria-label="搜索结果">
        {matches.map((entry, index) => (
          <button
            key={entry.id}
            id={`xm-search-${entry.id}`}
            type="button"
            role="option"
            aria-selected={index === current}
            tabIndex={-1}
            className={classNames('xm-menu-row', index === current && 'highlighted')}
            onMouseMove={() => setHighlighted(index)}
            onClick={(event) => choose(entry, event.currentTarget)}
          >
            <Icon name={entry.icon} size={18} />{entry.label}
            {entry.setting && <small className="xm-setting-path">{entry.label === settingsSections[entry.setting.section].label ? '设置' : settingsSections[entry.setting.section].label}</small>}
          </button>
        ))}
        {matches.length === 0 && <div className="xm-search-empty"><img src={emptyBird} alt="" /><b>没有与“<span>{query.trim()}</span>”相关的结果</b></div>}
      </div>
    </Dialog>
  )
}
