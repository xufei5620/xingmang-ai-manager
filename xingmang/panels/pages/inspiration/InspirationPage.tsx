import { useState } from 'react'
import { PageHeader } from '../../app/PageHeader'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { filledInspirationCategories, filterInspirations, neighbourInspiration, relatedInspirations } from './inspiration-list'
import { FavoriteButton, InspirationDetail } from './InspirationDetail'
import { fillPrompt } from './prompt'
import type { InspirationState } from './types'
import './inspiration.css'

export interface InspirationPageProps {
  /** 一件作品都没有时，左侧栏连入口都不放，不会走到这一页。 */
  state: InspirationState
  initialItemId?: string
  onReload(): void
  onFavorite(itemId: string, favorite: boolean): void
  /** 把填好的一句话放进输入框，由客户自己点发送。 */
  onUse(itemId: string, prompt: string): void
  onAddNeed?(needId: string): void
}

export function InspirationPage({ state, initialItemId, onReload, onFavorite, onUse, onAddNeed }: InspirationPageProps) {
  const items = state.status === 'ready' ? state.items : []
  const categories = state.status === 'ready' ? filledInspirationCategories(state.categories, items) : []
  const [chosenCategory, setChosenCategory] = useState<string | null>(null)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [openItemId, setOpenItemId] = useState<string | null>(initialItemId ?? null)
  const categoryId = categories.some(({ id }) => id === chosenCategory) ? chosenCategory : null
  const shown = filterInspirations(items, categories, { categoryId, favoritesOnly, query })
  const openItem = items.find(({ id }) => id === openItemId)
  const nothingSaved = favoritesOnly && !query.trim()

  return (
    <div className="inspiration-page">
      <PageHeader title="灵感广场">
        <label className="inspiration-search"><Icon name="search" size={17} /><input type="text" placeholder="搜索灵感" aria-label="搜索灵感" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <Button className={classNames('inspiration-saved', favoritesOnly && 'on')} aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(!favoritesOnly)}><Icon name="heart" size={17} />收藏</Button>
      </PageHeader>
      <div className="inspiration-categories" role="group" aria-label="分类">
        <button type="button" aria-pressed={categoryId === null} onClick={() => setChosenCategory(null)}>全部</button>
        {categories.map(({ id, label }) => <button key={id} type="button" aria-pressed={categoryId === id} onClick={() => setChosenCategory(id)}>{label}</button>)}
      </div>
      <div className="inspiration-body">
        {/* 换一类就从头看起 */}
        <ScrollArea key={`${categoryId ?? ''}${favoritesOnly}`}>
          <div className="inspiration-content">
            {shown.length > 0 && (
              <div className="inspiration-grid">
                {shown.map((item) => (
                  <div key={item.id} className="inspiration-card">
                    <button type="button" className="inspiration-open" aria-label={item.title} onClick={() => setOpenItemId(item.id)} />
                    <div>
                      <img src={item.coverUrl} alt="" loading="lazy" />
                      <FavoriteButton item={item} size={36} onToggle={(favorite) => onFavorite(item.id, favorite)} />
                      <button type="button" className="inspiration-use" aria-label={`照“${item.title}”做同款`} onClick={() => onUse(item.id, fillPrompt(item.prompt, {}))}><Icon name="wand-sparkles" size={15} />做同款</button>
                    </div>
                    <b>{item.title}</b>
                  </div>
                ))}
              </div>
            )}
            {state.status === 'loading' && <div className="inspiration-message" role="status"><span className="inspiration-busy"><Icon name="loader-circle" size={22} /></span><span>正在读取</span></div>}
            {state.status === 'failed' && <div className="inspiration-message" role="alert"><img src={emptyBird} height={150} alt="" /><b>{state.message}</b><Button onClick={onReload}><Icon name="refresh-cw" size={16} />重新读取</Button></div>}
            {state.status === 'ready' && shown.length === 0 && <div className="inspiration-message"><img src={emptyBird} height={150} alt="" /><b>{nothingSaved ? '暂无收藏' : '未找到相关结果'}</b>{!nothingSaved && <span>请尝试其他关键词</span>}</div>}
          </div>
        </ScrollArea>
      </div>
      {openItem && (
        <InspirationDetail
          // 换一件就把上一件改过的词清掉
          key={openItem.id}
          item={openItem}
          related={relatedInspirations(items, openItem)}
          onFavorite={(favorite) => onFavorite(openItem.id, favorite)}
          onUse={(prompt) => onUse(openItem.id, prompt)}
          onAddNeed={onAddNeed}
          onOpen={setOpenItemId}
          onStep={(step) => setOpenItemId(neighbourInspiration(shown, items, openItem.id, step))}
          onClose={() => setOpenItemId(null)}
        />
      )}
    </div>
  )
}
