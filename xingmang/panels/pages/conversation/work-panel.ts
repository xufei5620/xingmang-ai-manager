import type { ChatFileChangeItem, ChatMessageRecord } from '../../../core/chat-contract'

export interface CollectedChanges {
  /** 最近改的在前。 */
  items: ReadonlyArray<ChatFileChangeItem>
  /** 有哪一轮的清单给不全。 */
  complete: boolean
}

/** 项目外的只有文件名，同名的可能是两个文件，不合并。 */
function fileKey({ changeId, relativePath, outsideProjectFolder }: ChatFileChangeItem): string {
  return outsideProjectFolder ? `outside:${changeId}` : `inside:${relativePath}`
}

/** 整段对话改过的文件。同一个文件改过几轮只留最近那一次，点开看到的也是那一次。 */
export function collectChanges(messages: ReadonlyArray<ChatMessageRecord>): CollectedChanges {
  const seen = new Set<string>()
  const items: ChatFileChangeItem[] = []
  let complete = true
  for (const { fileChanges } of [...messages].reverse()) {
    if (!fileChanges) continue
    if (!fileChanges.complete || fileChanges.totalCount > fileChanges.items.length) complete = false
    // 从最后一次往前找，改名也要遮住旧位置。旧位置若后来又建了文件，已经收进来了。
    const turn: ChatFileChangeItem[] = []
    for (const item of [...fileChanges.items].reverse()) {
      const key = fileKey(item)
      if (!seen.has(key)) turn.push(item)
      seen.add(key)
      if (!item.outsideProjectFolder && item.previousRelativePath) seen.add(`inside:${item.previousRelativePath}`)
    }
    items.push(...turn.reverse())
  }
  return { items, complete }
}
