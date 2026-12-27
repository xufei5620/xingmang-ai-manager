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
