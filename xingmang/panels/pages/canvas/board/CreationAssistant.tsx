import { useRef } from 'react'
import { Button, IconButton } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { ScrollArea } from '../../../ui/ScrollArea'
import { FavoriteButton, usePromptList, type PromptListProps } from '../prompt-list'
import type { PromptSample } from '../types'
import { acceptSubmit } from '../../../ui/use-submit-once'

export interface CreationAssistantProps extends PromptListProps {
  /** 只放到画布上，不生成、不扣费。 */
  onAdd(prompt: PromptSample): void
  /** 画布上选中了一格文字时才给：把它存进我的收藏。 */
  onSaveSelected?(): void
  onClose(): void
}

/** 现成的提示词：搜一搜，点一下放到画布上。要出图，客户得再去点「生成」。 */
export function CreationAssistant({ onAdd, onSaveSelected, onClose, ...list }: CreationAssistantProps) {
  const { options, category, setCategory, search, setSearch, shown, toggleFavorite, emptyText } = usePromptList(list)
  const last = useRef({ id: '', at: -Infinity })
  /** 双击同一条只放一份；接着点另一条照样收。 */
  function add(prompt: PromptSample) {
    const now = performance.now()
    const accepted = last.current.id !== prompt.id || acceptSubmit(last.current.at, now)
    last.current = { id: prompt.id, at: now }
    if (accepted) onAdd(prompt)
  }
  return (
    <aside className="canvas-assistant" aria-label="创作助手" data-board-control>
      <div className="canvas-assistant-title"><b>创作助手</b><IconButton icon="x" label="关闭创作助手" title="关闭" onClick={onClose} /></div>
      <label className="canvas-search canvas-assistant-search"><Icon name="search" size={17} /><input aria-label="搜索提示词" placeholder="搜索提示词" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <div className="canvas-assistant-categories" role="radiogroup" aria-label="分类">
        {options.map((name) => <button key={name} type="button" role="radio" aria-checked={name === category} onClick={() => setCategory(name)}>{name}</button>)}
      </div>
      <div className="canvas-assistant-list">
        <ScrollArea>
          {shown.length > 0
            ? shown.map((prompt) => (
              <div key={prompt.id} className="canvas-assistant-prompt">
                <button type="button" aria-label={`添加到画布，${prompt.title}`} title="添加到画布" onClick={() => add(prompt)}>
                  <b>{prompt.title}</b><small>{prompt.text}</small>
                </button>
                <FavoriteButton prompt={prompt} onToggle={toggleFavorite} />
              </div>
            ))
            : <div className="canvas-nothing-found" role="status">{emptyText}{list.status === 'failed' && <Button small onClick={list.onReload}>重试</Button>}</div>}
        </ScrollArea>
      </div>
      {onSaveSelected && <div className="canvas-assistant-save"><Button onClick={onSaveSelected}><Icon name="heart" size={16} />收藏选中的文字</Button></div>}
    </aside>
  )
}
