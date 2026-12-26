/** 从后往前找。编译目标的标准库里还没有 `findLast`。 */
export function findLastIndex<TItem>(items: ReadonlyArray<TItem>, matches: (item: TItem) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && matches(item)) return index
  }
  return -1
}

export function findLast<TItem>(items: ReadonlyArray<TItem>, matches: (item: TItem) => boolean): TItem | undefined {
  return items[findLastIndex(items, matches)]
}
