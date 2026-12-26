import type { InspirationCategory, InspirationItem } from './types'

export interface InspirationFilter {
  categoryId: string | null
  favoritesOnly: boolean
  query: string
}

/** 没有作品的分类不给按钮。 */
export function filledInspirationCategories(categories: ReadonlyArray<InspirationCategory>, items: ReadonlyArray<InspirationItem>): ReadonlyArray<InspirationCategory> {
  return categories.filter(({ id }) => items.some(({ categoryIds }) => categoryIds.includes(id)))
}

export function filterInspirations(items: ReadonlyArray<InspirationItem>, categories: ReadonlyArray<InspirationCategory>, filter: InspirationFilter): ReadonlyArray<InspirationItem> {
  const query = filter.query.trim().toLocaleLowerCase()
  return items.filter((item) => {
    if (filter.categoryId !== null && !item.categoryIds.includes(filter.categoryId)) return false
    if (filter.favoritesOnly && !item.favorite) return false
    if (!query) return true
    const labels = categories.filter(({ id }) => item.categoryIds.includes(id)).map(({ label }) => label)
    return [item.title, item.prompt.replace(/[[\]]/g, ''), ...labels].join(' ').toLocaleLowerCase().includes(query)
  })
}

/** 分类重得越多越靠前，一样多的照原来的先后。 */
export function relatedInspirations(items: ReadonlyArray<InspirationItem>, item: InspirationItem, count = 6): ReadonlyArray<InspirationItem> {
  const shared = (other: InspirationItem) => other.categoryIds.filter((id) => item.categoryIds.includes(id)).length
  return items.filter(({ id }) => id !== item.id).sort((left, right) => shared(right) - shared(left)).slice(0, count)
}

/** 上一个、下一个只在眼前这一批里走，到头就接回去。看的是“相关灵感”里的、不在这一批，就在全部里走。 */
export function neighbourInspiration(shown: ReadonlyArray<InspirationItem>, all: ReadonlyArray<InspirationItem>, id: string, step: 1 | -1): string {
  const list = shown.some((item) => item.id === id) ? shown : all
  const index = list.findIndex((item) => item.id === id)
  return list[(index + step + list.length) % list.length]?.id ?? id
}
