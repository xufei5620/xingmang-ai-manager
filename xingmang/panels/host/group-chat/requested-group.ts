let requested: string | null = null
const listeners = new Set<() => void>()

/** 从别的页面点进来，要看的是哪一个群聊。群聊那一页自己来取。 */
export function requestGroup(groupId: string): void {
  requested = groupId
  for (const listener of [...listeners]) listener()
}

/** 取一次就没了，下次自己打开这一页照旧停在上次看的那个。 */
export function takeRequestedGroup(): string | null {
  const groupId = requested
  requested = null
  return groupId
}

export function watchRequestedGroup(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
