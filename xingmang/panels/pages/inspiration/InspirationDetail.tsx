import { useState, type CSSProperties, type KeyboardEvent } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ExtensionArtwork } from '../plugins/ExtensionArtwork'
import { fillPrompt, readPrompt, slotWidth } from './prompt'
import type { InspirationItem } from './types'

/** 大图最多 640 宽、676 高，竖着的图按高收。 */
function pictureWidth(ratio: number): number {
  return Math.min(640, Math.floor(676 / ratio))
}

export function FavoriteButton({ item, size, onToggle }: { item: InspirationItem; size: number; onToggle(favorite: boolean): void }) {
  return (
    <button type="button" className={classNames('inspiration-heart', item.favorite && 'on')} style={{ width: size, height: size }} title={item.favorite ? '取消收藏' : '收藏'} aria-label={`收藏 ${item.title}`} aria-pressed={item.favorite} onClick={() => onToggle(!item.favorite)}>
      <Icon name="heart" size={size * .5} />
    </button>
  )
}

interface InspirationDetailProps {
  item: InspirationItem
  related: ReadonlyArray<InspirationItem>
  onFavorite(favorite: boolean): void
  onUse(prompt: string): void
  onAddNeed?(needId: string): void
  onOpen(itemId: string): void
  onStep(step: 1 | -1): void
  onClose(): void
}

export function InspirationDetail({ item, related, onFavorite, onUse, onAddNeed, onOpen, onStep, onClose }: InspirationDetailProps) {
  const [values, setValues] = useState<Readonly<Record<number, string>>>({})
  const picture: CSSProperties = { width: pictureWidth(item.imageRatio), aspectRatio: `1 / ${item.imageRatio}` }

  function stepWithArrows(event: KeyboardEvent<HTMLDivElement>) {
    // 在格子里改字时，方向键是移光标。
    if (event.target instanceof HTMLInputElement || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    onStep(event.key === 'ArrowLeft' ? -1 : 1)
  }

  return (
    <Dialog label={item.title} width={1200} className="inspiration-detail" closeOnScrim onClose={onClose}>
      {/* 一打开焦点就在这里，方向键直接能用 */}
      <div className="inspiration-detail-body" tabIndex={-1} data-autofocus onKeyDown={stepWithArrows}>
        <div className="inspiration-stage">
          <button type="button" className="inspiration-arrow previous" title="上一个 ←" aria-label="上一个" onClick={() => onStep(-1)}><Icon name="chevron-left" size={22} /></button>
          <img src={item.imageUrl ?? item.coverUrl} alt={item.title} style={picture} />
          <button type="button" className="inspiration-arrow next" title="下一个 →" aria-label="下一个" onClick={() => onStep(1)}><Icon name="chevron-right" size={22} /></button>
        </div>
        <div className="inspiration-side">
          <button type="button" className="inspiration-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}><Icon name="x" size={19} /></button>
          <h1>{item.title}</h1>
          <span className="inspiration-label first">提示词</span>
          <div className="inspiration-prompt">
            {readPrompt(item.prompt).map((part) => {
              if (part.kind === 'text') return part.text
              const value = values[part.index] ?? part.value
              const slot = <input key={part.index} type="text" aria-label={`替换“${part.value}”`} autoComplete="off" value={value} style={{ width: slotWidth(value) }} onChange={(event) => setValues({ ...values, [part.index]: event.target.value })} />
              return part.before ? <span key={part.index} className="xm-nowrap">{part.before}{slot}{part.after}</span> : slot
            })}
          </div>
          {item.needs.length > 0 && (
            <>
              <span className="inspiration-label">所需能力</span>
              <div className="inspiration-needs">
                {item.needs.map((need) => <span key={need.id}><ExtensionArtwork art={need.art} size={26} />{need.name}{!need.added && onAddNeed && <button type="button" onClick={() => onAddNeed(need.id)}>添加</button>}</span>)}
              </div>
            </>
          )}
          <div className="inspiration-actions">
            <FavoriteButton item={item} size={48} onToggle={onFavorite} />
            <Button variant="primary" onClick={() => onUse(fillPrompt(item.prompt, values))}>做同款<Icon name="arrow-right" size={18} /></Button>
          </div>
          <span className="xm-spacer" />
          {related.length > 0 && (
            <>
              <span className="inspiration-label">相关灵感</span>
              <div className="inspiration-related">
                {related.map(({ id, title, coverUrl }) => <button key={id} type="button" title={title} aria-label={title} onClick={() => onOpen(id)}><img src={coverUrl} alt="" /></button>)}
              </div>
            </>
          )}
        </div>
      </div>
    </Dialog>
  )
}
