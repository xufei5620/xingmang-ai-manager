import { useRef, useState } from 'react'
import { Icon } from '../../../ui/Icon'
import { Popover, PopoverCard } from '../../../ui/Popover'
import { ChoiceMenu } from './FilterMenu'
import { buildPageSteps, countPages } from './pagination'

const pageSizes = [20, 50, 100] as const

interface PagerProps {
  total: number
  page: number
  pageSize: number
  onChange(page: number, pageSize: number): void
}

export function Pager({ total, page, pageSize, onChange }: PagerProps) {
  const [choosing, setChoosing] = useState(false)
  const sizeButton = useRef<HTMLButtonElement>(null)
  if (total <= pageSizes[0]) return null
  const pageCount = countPages(total, pageSize)
  const current = Math.min(page, pageCount)
  const go = (next: number) => onChange(next, pageSize)
  return (
    <div className="rec-pager">
      <button ref={sizeButton} type="button" className="rec-page-size" aria-haspopup="menu" aria-expanded={choosing} onClick={() => setChoosing(true)}>
        每页 {pageSize} 条<Icon name="chevron-down" size={14} />
      </button>
      {choosing && (
        <Popover compact anchor={sizeButton} width={150} label="每页几条" onClose={() => setChoosing(false)}>
          <PopoverCard>
            <ChoiceMenu options={pageSizes.map((size) => ({ value: size, label: `每页 ${size} 条` }))} value={pageSize} onChoose={(size) => { setChoosing(false); onChange(1, size) }} />
          </PopoverCard>
        </Popover>
      )}
      <span className="xm-spacer" />
      {pageCount > 1 && (
        <>
          <button type="button" title="上一页" aria-label="上一页" disabled={current === 1} onClick={() => go(current - 1)}><Icon name="chevron-left" size={16} /></button>
          {buildPageSteps(current, pageCount).map((step, index) => step === 'gap'
            ? <i key={`gap-${index}`}>…</i>
            : <button key={step} type="button" aria-label={`第 ${step} 页`} aria-current={step === current ? 'page' : undefined} onClick={() => go(step)}>{step}</button>)}
          <button type="button" title="下一页" aria-label="下一页" disabled={current === pageCount} onClick={() => go(current + 1)}><Icon name="chevron-right" size={16} /></button>
        </>
      )}
    </div>
  )
}
