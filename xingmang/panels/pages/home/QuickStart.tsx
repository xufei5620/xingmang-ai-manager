import { useRef } from 'react'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { useFitCount } from '../../ui/use-fit-count'
import type { QuickStartItem } from './types'

interface QuickStartProps {
  items: ReadonlyArray<QuickStartItem>
  /** 右下角几家 AI 的图标说的是多 AI 分工，没开放时画出来是假话。 */
  showHelpers: boolean
  onSelect(item: QuickStartItem): void
}

export function QuickStart({ items, showHelpers, onSelect }: QuickStartProps) {
  const grid = useRef<HTMLDivElement>(null)
  const count = useFitCount(grid, 200, 16, items.length, 5)
  return (
    <div className="home-quick-start" ref={grid} style={{ gridTemplateColumns: `repeat(${count}, 1fr)` }}>
      {items.slice(0, count).map((item) => (
        <button key={item.id} type="button" className="home-cover" style={{ backgroundImage: `url("${item.coverUrl}")` }} onClick={() => onSelect(item)}>
          <b>{item.title}</b>
          {showHelpers && (
            <span className="home-cover-helpers">
              {item.helpers.map((helper) => <i key={helper.name} title={helper.name}><ProviderLogo name={helper.logo} size={17} onLight /></i>)}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}
