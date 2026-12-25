import { useRef } from 'react'
import { useFitCount } from '../../ui/use-fit-count'
import type { RecentWork } from './types'
import { WorkPreview } from './WorkPreview'

const designWidth = 269

export function RecentWorks({ works, onOpen }: { works: ReadonlyArray<RecentWork>; onOpen(id: string): void }) {
  const grid = useRef<HTMLDivElement>(null)
  const count = useFitCount(grid, 240, 24, works.length, 4)
  return (
    <div className="home-works" ref={grid} style={{ gridTemplateColumns: `repeat(${Math.max(count, 3)}, 1fr)` }}>
      {works.slice(0, count).map((work) => (
        <button key={work.id} type="button" className="home-work" onClick={() => onOpen(work.id)}>
          <span className="home-work-frame" style={{ background: work.background }}>
            <span className="home-work-scale" style={{ width: designWidth }}><WorkPreview kind={work.preview} /></span>
          </span>
          <span className="home-work-caption"><b>{work.title}</b><small>{work.updatedLabel}</small></span>
        </button>
      ))}
    </div>
  )
}
