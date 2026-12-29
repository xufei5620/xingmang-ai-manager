import { useRef, useState, type KeyboardEvent } from 'react'
import emptyBird from '../assets/illustrations/empty-bird.png'
import { classNames } from '../ui/class-names'
import { Dialog } from '../ui/Dialog'
import { Icon, type IconName } from '../ui/Icon'
import { isPageOpen, type OpenFeatures, type SidebarPageId } from './features'

export interface SearchEntry {
  id: string
  label: string
  icon: IconName
  /** 选中以后打开哪一页，那一页没开放就搜不到。对话写 history。 */
  page: SidebarPageId
  /** 名字里没有、但客户可能会搜的词。 */
  keywords?: string
}

const maximumResults = 7

export function matchSearchEntries(allEntries: ReadonlyArray<SearchEntry>, openFeatures: OpenFeatures, query: string): ReadonlyArray<SearchEntry> {
  const entries = allEntries.filter(({ page }) => isPageOpen(page, openFeatures))
  const wanted = query.trim().toLowerCase()
  if (!wanted) return entries.slice(0, maximumResults)
  return entries.filter(({ label, keywords }) => label.toLowerCase().includes(wanted) || keywords?.toLowerCase().includes(wanted)).slice(0, maximumResults)
}

export function describeSearch(openFeatures: OpenFeatures): string {
  const parts = ['页面', ...(openFeatures.has('settings') ? ['设置'] : []), ...(openFeatures.has('history') ? ['对话'] : [])]
  return `搜索${parts.length > 2 ? `${parts[0]}、${parts.slice(1).join('和')}` : parts.join('和')}`
}

interface SearchDialogProps {
  entries: ReadonlyArray<SearchEntry>
  openFeatures: OpenFeatures
  onOpen(id: string): void
  onClose(): void
}

export function SearchDialog({ entries, openFeatures, onOpen, onClose }: SearchDialogProps) {
  const [query, setQuery] = useState('')
  const [highlighted, setHighlighted] = useState(0)
  const destination = useRef<HTMLElement>(null)
  const matches = matchSearchEntries(entries, openFeatures, query)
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
    onOpen(entry.id)
  }

  function chooseByKeyboard(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || matches.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlighted((current + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
    } else if (event.key === 'Enter') {
      const chosen = matches[current]
      if (!chosen) return
      // 打开结果时焦点可能立刻移到对话输入框，别让同一次回车再往草稿里插一行。
      event.preventDefault()
      choose(chosen, event.currentTarget)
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
          </button>
        ))}
        {matches.length === 0 && <div className="xm-search-empty"><img src={emptyBird} alt="" /><b>没有与“<span>{query.trim()}</span>”相关的结果</b></div>}
      </div>
    </Dialog>
  )
}
