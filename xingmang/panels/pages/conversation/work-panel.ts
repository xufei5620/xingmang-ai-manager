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

/** 旧轮正文仍能查看当时的改动，侧栏不能把它当成后一次的结果。 */
function panelItem(item: ChatFileChangeItem): ChatFileChangeItem {
  if (!item.hasLaterUnconfirmedEdit) return item
  const { linesAdded, linesRemoved, ...rest } = item
  return { ...rest, diffAvailable: false }
}

/** 整段对话改过的文件。同一个文件改过几轮只留最近那一次，点开看到的也是那一次。 */
export function collectChanges(messages: ReadonlyArray<ChatMessageRecord>): CollectedChanges {
  const seen = new Set<string>()
  const items: ChatFileChangeItem[] = []
  let complete = true
  for (const { fileChanges } of [...messages].reverse()) {
    if (!fileChanges) continue
    if (!fileChanges.complete || fileChanges.totalCount > fileChanges.items.length) complete = false
    // 每轮给的是最终位置，旧名可能已经被新文件或互换名字的另一份文件占用。
    const turn: ChatFileChangeItem[] = []
    for (const item of [...fileChanges.items].reverse()) {
      const key = fileKey(item)
      if (!seen.has(key)) turn.push(panelItem(item))
      seen.add(key)
    }
    // 旧名只遮住更早的轮次，包括这一轮里后来又删掉的改名记录。
    for (const item of fileChanges.items) {
      if (!item.outsideProjectFolder && item.previousRelativePath) seen.add(`inside:${item.previousRelativePath}`)
    }
    items.push(...turn.reverse())
  }
  return { items, complete }
}
