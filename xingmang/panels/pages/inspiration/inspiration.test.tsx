import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { sampleInspirationCategories, sampleInspirations } from '../../fixtures/inspiration'
import { filledInspirationCategories, filterInspirations, neighbourInspiration, relatedInspirations } from './inspiration-list'
import { InspirationPage } from './InspirationPage'
import { fillPrompt, readPrompt, slotWidth } from './prompt'
import type { InspirationState } from './types'

function doNothing() {}

function draw(state: InspirationState): string {
  return renderToStaticMarkup(<InspirationPage state={state} onReload={doNothing} onFavorite={doNothing} onUse={doNothing} />)
}

const everything = { categoryId: null, favoritesOnly: false, query: '' }

describe('inspiration prompt', () => {
  it('splits the sentence into words and slots and keeps quotes next to their slot', () => {
    expect(readPrompt('给[外婆]做贺卡，文字为“[新年吉祥]”，用红色。')).toEqual([
      { kind: 'text', text: '给' },
      { kind: 'slot', index: 0, value: '外婆', before: '', after: '' },
      { kind: 'text', text: '做贺卡，文字为' },
      { kind: 'slot', index: 1, value: '新年吉祥', before: '“', after: '”，' },
      { kind: 'text', text: '用红色。' },
    ])
  })

  it('does not lose a quote that only stands on one side', () => {
    for (const prompt of ['他说“[你好]就走', '[你好]”他说', '没有格子']) expect(fillPrompt(prompt, {})).toBe(prompt.replace(/[[\]]/g, ''))
  })

  it('uses the original word for a slot that was emptied', () => {
    expect(fillPrompt('给[外婆]和[爷爷]', { 0: '妈妈', 1: '  ' })).toBe('给妈妈和爷爷')
    expect(slotWidth('外婆')).toBeGreaterThan(slotWidth('ab'))
  })
})

describe('inspiration list', () => {
  it('narrows by category, favourites and words, and only offers filled categories', () => {
    const items = sampleInspirations.map((item) => ({ ...item, favorite: item.id === 'cat' }))
    expect(filterInspirations(items, sampleInspirationCategories, { ...everything, categoryId: 'travel' }).map(({ id }) => id)).toEqual(['hotel', 'road'])
    expect(filterInspirations(items, sampleInspirationCategories, { ...everything, favoritesOnly: true }).map(({ id }) => id)).toEqual(['cat'])
    expect(filterInspirations(items, sampleInspirationCategories, { ...everything, query: '外婆设计' }).map(({ id }) => id)).toEqual(['card'])
    expect(filledInspirationCategories(sampleInspirationCategories, items.slice(0, 1)).map(({ id }) => id)).toEqual(['year-end', 'content'])
  })

  it('puts the closest ones first and walks round at both ends', () => {
    const [card] = sampleInspirations
    expect(relatedInspirations(sampleInspirations, card).map(({ id }) => id)).toEqual(['cal', 'fire', 'xmas', 'head', 'vision', 'tune'])
    const shown = sampleInspirations.slice(0, 3)
    expect(neighbourInspiration(shown, sampleInspirations, 'card', -1)).toBe('head')
    expect(neighbourInspiration(shown, sampleInspirations, 'head', 1)).toBe('card')
    expect(neighbourInspiration(shown, sampleInspirations, 'cal', 1)).toBe('vision')
  })
})

describe('inspiration page', () => {
  it('shows the works with their names', () => {
    const markup = draw({ status: 'ready', categories: sampleInspirationCategories, items: sampleInspirations })
    expect(markup).toContain('新年贺卡')
    expect(markup).toContain('aria-label="照“新年贺卡”做同款"')
  })

  it('keeps loading, failing and having nothing apart', () => {
    expect(draw({ status: 'loading' })).not.toContain('未找到')
    expect(draw({ status: 'failed', message: '暂时读不到灵感' })).toContain('重新读取')
    expect(draw({ status: 'ready', categories: [], items: [] })).toContain('未找到相关结果')
  })
})
