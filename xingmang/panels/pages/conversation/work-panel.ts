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
  const latest = new Map<string, ChatFileChangeItem>()
  let complete = true
  for (const { fileChanges } of messages) {
    if (!fileChanges) continue
    if (!fileChanges.complete || fileChanges.totalCount > fileChanges.items.length) complete = false
    // 先删再放，次序才跟着最近那一次走。
    for (const item of [...fileChanges.items].reverse()) {
      latest.delete(fileKey(item))
      latest.set(fileKey(item), item)
    }
  }
  return { items: [...latest.values()].reverse(), complete }
}
