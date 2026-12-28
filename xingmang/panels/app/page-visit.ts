export interface PageVisit<Id extends string = string> {
  pageId: Id
  /** 每换一页或重新加载一次加一，拿它当外面那一层的 key，坏掉的那一页才会整个重来。 */
  visit: number
  failed: boolean
}

export function firstVisit<Id extends string>(pageId: Id): PageVisit<Id> {
  return { pageId, visit: 0, failed: false }
}

/** 已经在这一页就不动，免得滚动位置和打开的菜单没了；这一页坏了，再点一次入口等于重新加载。 */
export function goToPage<Id extends string>(current: PageVisit<Id>, pageId: Id): PageVisit<Id> {
  // 接续后这一页显示的可能是副本。搜索再选原记录时，要按所选编号重新打开，草稿仍由对话服务保管。
  if (current.pageId === pageId && !current.failed && !pageId.startsWith('conversation:')) return current
  return { pageId, visit: current.visit + 1, failed: false }
}

/** 报错来晚了，客户已经去了别的页面，就不能把那一页也当成坏的。 */
export function markPageFailed<Id extends string>(current: PageVisit<Id>, visit: number): PageVisit<Id> {
  if (current.visit !== visit || current.failed) return current
  return { ...current, failed: true }
}
