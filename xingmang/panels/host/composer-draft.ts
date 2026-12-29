/** 跟主程序存草稿的上限（`service-drafts.ts` 的 `maximumTextLength`）是同一个数，超过就存不下。 */
export const maximumDraftLength = 200_000

/**
 * 别的页面（灵感的“做同款”、插件的“示例”）往首页输入框里放一段话。
 * 客户写了一半的话不盖掉，接在后面；同一段连着点两次只放一次。
 */
export function addToDraft(draft: string, offered: string): string {
  const addition = offered.trim()
  const written = draft.trimEnd()
  if (!written) return addition
  if (!addition || written === addition || written.endsWith(`\n\n${addition}`)) return draft
  return `${written}\n\n${addition}`
}

/** 接上以后还存得下才给，存不下是 null：硬放进去，这台电脑上原来存着的那几句也跟着没了。 */
export function fitToDraft(draft: string, offered: string): string | null {
  const words = addToDraft(draft, offered)
  return words !== draft && words.length > maximumDraftLength ? null : words
}
