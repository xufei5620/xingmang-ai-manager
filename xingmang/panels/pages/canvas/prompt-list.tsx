import { useState } from 'react'
import { IconButton } from '../../ui/controls'
import { useSubmitOnce } from '../../ui/use-submit-once'
import type { PromptSample } from './types'

const favorites = '我的收藏'
const everything = '全部'
/** 分类按这个先后排；没有内容的不列。 */
const categories = ['商品图', '海报', '场景', '食物', '人像', '插画']

/** 几个词用空格隔开时，每个词都要有，不管先后。 */
export function matchesPrompt({ title, text, category }: PromptSample, search: string): boolean {
  const searched = `${title}\n${text}\n${category}`.toLocaleLowerCase()
  return search.toLocaleLowerCase().split(/\s+/).every((word) => searched.includes(word))
}

export function listCategories(prompts: ReadonlyArray<PromptSample>): string[] {
  return [everything, ...categories.filter((name) => prompts.some(({ category }) => category === name)), favorites]
}

export interface PromptListProps {
  prompts: ReadonlyArray<PromptSample>
  /** 还没读回来，或者没读出来。 */
  status?: 'loading' | 'failed'
  onReload?(): void
  onFavorite(prompt: PromptSample, favorite: boolean): void
  onDeletePrompt(prompt: PromptSample): void
}

/** 搜索、分类、收藏，左栏那一页和画布右边的创作助手用的是同一套。 */
export function usePromptList({ prompts, status, onFavorite, onDeletePrompt }: PromptListProps) {
  const [chosen, setChosen] = useState(everything)
  const [search, setSearch] = useState('')
  // 删完下一条会占住原来的位置，整列共用一次连点保护。
  const deleteOnce = useSubmitOnce()
  /** 正看着收藏时取消的那几条先留在原处：马上收走的话，下一条顶上来，连点的第二下就把它也取消了。 */
  const [justRemoved, setJustRemoved] = useState<ReadonlySet<string>>(new Set())
  const options = listCategories(prompts)
  const category = options.includes(chosen) ? chosen : everything
  const shown = prompts.filter((prompt) => (
    category === everything || (category === favorites ? prompt.favorite || justRemoved.has(prompt.id) : prompt.category === category)
  ) && matchesPrompt(prompt, search))
  const wanted = search.trim()
  function toggleFavorite(prompt: PromptSample) {
    if (prompt.favorite) setJustRemoved(new Set([...justRemoved, prompt.id]))
    onFavorite(prompt, !prompt.favorite)
  }
  return {
    options, category, search, setSearch, shown,
    setCategory(next: string) {
      setChosen(next)
      setJustRemoved(new Set())
    },
    actionFor(prompt: PromptSample) {
      if (prompt.origin === 'mine') {
        return <IconButton icon="trash-2" iconSize={16} className="prompt-delete" label="删除提示词" onClick={() => deleteOnce(() => onDeletePrompt(prompt))} />
      }
      return <IconButton icon="heart" iconSize={16} className="favorite" label={prompt.favorite ? '取消收藏' : '收藏'} aria-pressed={Boolean(prompt.favorite)} onClick={() => toggleFavorite(prompt)} />
    },
    emptyText: status === 'loading' ? '正在读取'
      : status === 'failed' ? '提示词没有读出来'
        : category === favorites && !wanted ? '还没有收藏的提示词，点提示词上的爱心就会放到这里'
          : `没有找到“${wanted}”，换个词试试`,
  }
}
