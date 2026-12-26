export type PageStep = number | 'gap'

export function countPages(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize))
}

/** 头尾和当前页左右各一页，中间只差一页时直接写出来，不用省略号。 */
export function buildPageSteps(current: number, pageCount: number): ReadonlyArray<PageStep> {
  const shown = [...new Set([1, current - 1, current, current + 1, pageCount])].filter((page) => page >= 1 && page <= pageCount).sort((left, right) => left - right)
  const steps: PageStep[] = []
  let previous = 0
  for (const page of shown) {
    if (page - previous === 2) steps.push(page - 1)
    else if (page - previous > 2) steps.push('gap')
    steps.push(page)
    previous = page
  }
  return steps
}
